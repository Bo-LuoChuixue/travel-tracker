require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const path = require('path');
const fs = require('fs');
const db = require('./db');

const app = express();
// 信任本机 Nginx 反向代理传来的 X-Forwarded-For，这样 req.ip 才是真实客户端 IP（用于登录限流）
app.set('trust proxy', 'loopback');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '1mb'}));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = parseInt(process.env.PORT || '3000', 10);
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('[错误] 未设置 JWT_SECRET 环境变量，服务拒绝启动。请在 .env 中设置一个随机长字符串。');
  process.exit(1);
}
const CODE_TTL_MS = 15 * 60 * 1000; // 验证码 15 分钟有效
const JWT_EXPIRES = '7d';

// ---------- 邮件 ----------
// 发件配置优先读数据库（管理员在设置页里填），再读 .env；都没配则打印到控制台。
function getSetting(key) {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : '';
  } catch (e) {
    return '';
  }
}
function getMailConfig() {
  return {
    host: getSetting('smtp_host') || process.env.SMTP_HOST || 'smtp.gmail.com',
    port: parseInt(getSetting('smtp_port') || process.env.SMTP_PORT || '587', 10),
    user: getSetting('smtp_user') || process.env.SMTP_USER || '',
    pass: getSetting('smtp_pass') || process.env.SMTP_PASS || '',
    from: getSetting('smtp_from') || process.env.SMTP_FROM || '',
  };
}
function getTransporter() {
  const c = getMailConfig();
  if (!c.user || !c.pass) return null;
  return nodemailer.createTransport({
    host: c.host,
    port: c.port,
    secure: c.port === 465,
    auth: { user: c.user, pass: c.pass },
  });
}
function mailConfigured() {
  const c = getMailConfig();
  return Boolean(c.user && c.pass);
}

// ---------- 航班查询 ----------
// 数据源：飞常准 CMCP（cmcp.variflight.com）的 getFlightStatus 工具。
// API Key 优先读数据库（管理员在设置页里填），再读 .env 的 VARIFLIGHT_KEY。
function getFlightApiKey() {
  return getSetting('flight_api_key') || process.env.VARIFLIGHT_KEY || '';
}

// ---------- 飞常准 CMCP MCP 调用 ----------
// 飞常准 CMCP 平台（cmcp.variflight.com）的 MCP 服务：c-gw.variflight.com/chat_message/mcp/api。
// 认证：Authorization: Bearer <Key>；会话：initialize 后取响应头 Mcp-Session-Id，后续调用带上。
// 查航班用 getFlightStatus 工具（fnum 航班号、date 日期），返回 structuredContent.items 全部
// （同一航班号一日内可能有多段，例如早上一段、晚上一段，都要返回给前端让用户选）。
async function variflightGetFlightStatus(key, flight, date) {
  const base = 'https://c-gw.variflight.com/chat_message/mcp/api';
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: 'Bearer ' + key,
  };
  // 1) initialize，取会话 ID
  const init = await fetch(base, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'travel-tracker', version: '1.0' },
      },
    }),
    signal: AbortSignal.timeout(15000),
  });
  const sessionId = init.headers.get('mcp-session-id');
  if (!sessionId) throw new Error('飞常准未返回会话 ID');
  // 2) tools/call getFlightStatus
  const call = await fetch(base, {
    method: 'POST',
    headers: { ...headers, 'Mcp-Session-Id': sessionId },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'getFlightStatus', arguments: { fnum: flight, date } },
    }),
    signal: AbortSignal.timeout(20000),
  });
  const text = await call.text();
  // 响应可能是 SSE（data:{...}）或纯 JSON
  let body = text.trim();
  const m = body.match(/data:(.*)/s);
  if (m) body = m[1].trim();
  const data = JSON.parse(body);
  if (data.error) throw new Error('飞常准接口错误：' + (data.error.message || data.error.code || '未知错误'));
  const result = data.result || {};
  if (result.isError) {
    const msg = (result.content && result.content[0] && result.content[0].text) || '查询失败';
    throw new Error('飞常准查询失败：' + msg);
  }
  const items = (result.structuredContent && result.structuredContent.items) || [];
  if (!items.length) throw new Error('未找到航班');
  return items;
}
function flightCacheGet(flightIata, flightDate) {
  try {
    const row = db.prepare('SELECT data, created_at FROM flight_cache WHERE flight_iata = ? AND flight_date = ?').get(flightIata, flightDate);
    if (!row) return null;
    // 缓存 30 天有效（航班计划一般提前公布，过期后重新查）
    if (Date.now() - new Date(row.created_at).getTime() > 30 * 24 * 60 * 60 * 1000) return null;
    return JSON.parse(row.data);
  } catch (e) {
    return null;
  }
}
function flightCacheSet(flightIata, flightDate, data) {
  try {
    db.prepare(
      'INSERT INTO flight_cache (flight_iata, flight_date, data, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(flight_iata, flight_date) DO UPDATE SET data = excluded.data, created_at = excluded.created_at'
    ).run(flightIata, flightDate, JSON.stringify(data), new Date().toISOString());
  } catch (e) {
    console.error('[航班缓存] 写入失败：', e.message);
  }
}

// ---------- 地名解析（高德地理编码） ----------
// 用途：用户输入的机场/车站名不在内置库里时，调用高德地理编码 API 查真实坐标，
// 这样就不用依赖预设库。API Key 优先读数据库（管理员在设置页里填），再读 .env 的 AMAP_KEY。
// 高德免费额度：个人开发者地理编码每天 30 万次，足够用。返回坐标系为 GCJ-02，与地图一致。
function getAmapKey() {
  return getSetting('amap_api_key') || process.env.AMAP_KEY || '';
}
function placeCacheGet(name) {
  try {
    const row = db.prepare('SELECT lat, lon, created_at FROM place_cache WHERE name = ?').get(name);
    if (!row) return null;
    // 缓存 180 天有效（地名坐标基本不变）
    if (Date.now() - new Date(row.created_at).getTime() > 180 * 24 * 60 * 60 * 1000) return null;
    return { lat: row.lat, lon: row.lon };
  } catch (e) {
    return null;
  }
}
function placeCacheSet(name, lat, lon) {
  try {
    db.prepare(
      'INSERT INTO place_cache (name, lat, lon, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET lat = excluded.lat, lon = excluded.lon, created_at = excluded.created_at'
    ).run(name, lat, lon, new Date().toISOString());
  } catch (e) {
    console.error('[地名缓存] 写入失败：', e.message);
  }
}

async function sendCodeEmail(email, code) {
  const subject = '邮箱验证码';
  const text = `您好！\n\n您的邮箱验证码是：${code}\n\n该验证码 15 分钟内有效，请勿泄露给他人。\n\n—— 我的轨迹`;
  const html = `<p>您好！</p><p>您的邮箱验证码是：<strong style="font-size:24px;letter-spacing:4px;">${code}</strong></p><p>该验证码 15 分钟内有效，请勿泄露给他人。</p><p>—— 我的轨迹</p>`;
  const transporter = getTransporter();
  if (transporter) {
    const c = getMailConfig();
    await transporter.sendMail({
      from: c.from || c.user,
      to: email,
      subject,
      text,
      html,
    });
  } else {
    console.log(`[验证码] ${email} 的验证码是 ${code}（15 分钟内有效）`);
  }
}

// ---------- 验证码请求限流（内存） ----------
const codeRequests = new Map(); // email -> [timestamps]
function checkCodeRateLimit(email) {
const now = Date.now();
const list = (codeRequests.get(email) || []).filter((t) => now - t < 60 * 60 * 1000);
if (list.length >= 5) return false;
list.push(now);
codeRequests.set(email, list);
return true;
}

// ---------- 登录限流（内存） ----------
// 同一 IP + 邮箱：10 分钟内连续失败 10 次后锁定 10 分钟，登录成功清零。
// 键里同时带 IP 和邮箱，避免一个邮箱被恶意锁定后波及他人，也避免单 IP 的误伤面过大。
const loginAttempts = new Map(); // key(ip|email) -> { count, firstAt, lockedUntil }
const LOGIN_MAX_FAILS = 10;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LOCK_MS = 10 * 60 * 1000;
function loginRateKey(req, email) {
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || '';
  return ip + '|' + String(email || '').toLowerCase();
}
function checkLoginRateLimit(req, email) {
  const now = Date.now();
  const rec = loginAttempts.get(loginRateKey(req, email));
  if (!rec) return true;
  if (rec.lockedUntil && now < rec.lockedUntil) return false;
  if (now - rec.firstAt > LOGIN_WINDOW_MS) {
    loginAttempts.delete(loginRateKey(req, email));
    return true;
  }
  return true;
}
function recordLoginFail(req, email) {
  const key = loginRateKey(req, email);
  const now = Date.now();
  const rec = loginAttempts.get(key);
  if (!rec || now - rec.firstAt > LOGIN_WINDOW_MS) {
    loginAttempts.set(key, { count: 1, firstAt: now, lockedUntil: 0 });
    return;
  }
  rec.count += 1;
  if (rec.count >= LOGIN_MAX_FAILS) rec.lockedUntil = now + LOGIN_LOCK_MS;
}
function clearLoginAttempts(req, email) {
  loginAttempts.delete(loginRateKey(req, email));
}

// ---------- 工具 ----------
function isValidEmail(email) {
return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}
// 密码：8-20 位，必须同时包含英文字母和数字
function isValidPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8 || pw.length > 20) return false;
  return /[A-Za-z]/.test(pw) && /[0-9]/.test(pw);
}
// 昵称长度：一个汉字算 2 个字符，最多 12 个字符（6 个汉字或 12 个字母数字）
function nameDisplayLength(name) {
  let len = 0;
  for (const ch of String(name)) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf)) len += 2;
    else len += 1;
  }
  return len;
}
function genCode() {
return String(Math.floor(100000 + Math.random() * 900000));
}
function nowIso() {
return new Date().toISOString();
}
function issueCode(email, purpose) {
const code = genCode();
const expiresAt = Date.now() + CODE_TTL_MS;
db.prepare(
'INSERT INTO verification_codes (email, code, purpose, expires_at, used, created_at) VALUES (?,?,?,?, 0,?)'
).run(email, code, purpose, expiresAt, nowIso());
return code;
}
function verifyCode(email, code, purpose) {
const row = db
.prepare(
'SELECT * FROM verification_codes WHERE email =? AND code =? AND purpose =? AND used = 0 ORDER BY id DESC LIMIT 1'
)
.get(email, code, purpose);
if (!row) return { ok: false, error: '验证码不正确'};
if (Date.now() > row.expires_at) return { ok: false, error: '验证码已过期，请重新获取'};
db.prepare('UPDATE verification_codes SET used = 1 WHERE id =?').run(row.id);
return { ok: true};
}

// ---------- 验证码定时清理 ----------
// 删掉已使用或已过期的验证码，防止 verification_codes 表无限增长。
// 启动时清一次，之后每小时清一次。
function cleanupVerificationCodes() {
  try {
    const info = db.prepare('DELETE FROM verification_codes WHERE used = 1 OR expires_at < ?').run(Date.now());
    if (info.changes > 0) console.log(`[验证码清理] 已删除 ${info.changes} 条过期/已用验证码`);
  } catch (e) {
    console.error('[验证码清理] 失败：', e.message);
  }
}
cleanupVerificationCodes();
setInterval(cleanupVerificationCodes, 60 * 60 * 1000);

// ---------- JWT 鉴权中间件 ----------
function authMiddleware(req, res, next) {
const h = req.headers.authorization || '';
const m = h.match(/^Bearer\s+(.+)$/);
if (!m) return res.status(401).json({ ok: false, error: '请先登录'});
try {
const payload = jwt.verify(m[1], JWT_SECRET);
req.user = payload;
next();
} catch (e) {
return res.status(401).json({ ok: false, error: '登录已过期，请重新登录'});
}
}

// ---------- 认证 API ----------
app.post('/api/auth/register', async (req, res) => {
try {
const { email, password, name} = req.body || {};
if (!isValidEmail(email)) return res.status(400).json({ ok: false, error: '邮箱格式不正确'});
if (!isValidPassword(password))
return res.status(400).json({ ok: false, error: '密码需要 8-20 位，且同时包含英文字母和数字'});
const nickname = String(name || '').trim();
if (nickname) {
  if (nameDisplayLength(nickname) > 12)
    return res.status(400).json({ ok: false, error: '昵称最多 12 个字符（一个汉字算 2 个字符）'});
  if (!/^[A-Za-z\u4e00-\u9fff\u3400-\u4dbf]+$/.test(nickname))
    return res.status(400).json({ ok: false, error: '昵称只能使用英文字母和汉字'});
}
const existing = db.prepare('SELECT * FROM users WHERE email =?').get(email);
if (existing && existing.email_verified === 1)
return res.status(400).json({ ok: false, error: '该邮箱已注册，请直接登录'});
// 第一个用户即站长：无需邮箱验证码，直接验证通过并设为管理员，
// 之后由管理员在设置页里配好发件邮箱，其他用户再走正常的邮箱验证流程。
const adminCount = db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1').get().n;
if (adminCount === 0) {
const hash = await bcrypt.hash(password, 10);
if (existing) {
db.prepare('UPDATE users SET password_hash =?, name =?, email_verified = 1, is_admin = 1 WHERE email =?').run(
hash,
name || existing.name || '',
email
);
} else {
db.prepare('INSERT INTO users (email, password_hash, name, email_verified, is_admin, created_at) VALUES (?,?,?, 1, 1,?)').run(
email,
hash,
name || '',
nowIso()
);
}
return res.json({ ok: true, firstUser: true, message: '注册成功，您是本站的第一个用户，已设为管理员，可直接登录' });
}
if (!checkCodeRateLimit(email))
return res.status(429).json({ ok: false, error: '验证码请求过于频繁，请一小时后再试'});
const hash = await bcrypt.hash(password, 10);
if (existing) {
db.prepare('UPDATE users SET password_hash =?, name =? WHERE email =?').run(
hash,
name || existing.name || '',
email
);
} else {
db.prepare('INSERT INTO users (email, password_hash, name, email_verified, created_at) VALUES (?,?,?, 0,?)').run(
email,
hash,
name || '',
nowIso()
);
}
const code = issueCode(email, 'register');
try {
await sendCodeEmail(email, code);
} catch (e) {
console.error('[邮件] 发送验证码失败：', e.message);
return res.status(500).json({ ok: false, error: '验证码发送失败，请稍后重试'});
}
return res.json({ ok: true, message: '验证码已发送到您的邮箱，15 分钟内有效'});
} catch (e) {
console.error(e);
return res.status(500).json({ ok: false, error: '服务器错误，请稍后重试'});
}
});

app.post('/api/auth/verify', (req, res) => {
const { email, code} = req.body || {};
if (!isValidEmail(email) || typeof code!== 'string' ||!code)
return res.status(400).json({ ok: false, error: '请填写邮箱和验证码'});
const r = verifyCode(email, code, 'register');
if (!r.ok) return res.status(400).json({ ok: false, error: r.error});
db.prepare('UPDATE users SET email_verified = 1 WHERE email =?').run(email);
return res.json({ ok: true, message: '邮箱验证成功，请登录'});
});

app.post('/api/auth/login', async (req, res) => {
const { email, password} = req.body || {};
if (!isValidEmail(email) || typeof password!== 'string')
return res.status(400).json({ ok: false, error: '请填写邮箱和密码'});
if (!checkLoginRateLimit(req, email))
return res.status(429).json({ ok: false, error: '登录失败次数过多，请 10 分钟后再试'});
const user = db.prepare('SELECT * FROM users WHERE email =?').get(email);
if (!user) {
  recordLoginFail(req, email);
  return res.status(400).json({ ok: false, error: '邮箱或密码不正确'});
}
if (user.email_verified!== 1)
return res.status(403).json({ ok: false, error: '邮箱尚未验证，请先完成验证'});
const match = await bcrypt.compare(password, user.password_hash);
if (!match) {
  recordLoginFail(req, email);
  return res.status(400).json({ ok: false, error: '邮箱或密码不正确'});
}
clearLoginAttempts(req, email);
const token = jwt.sign({ id: user.id, email: user.email, is_admin: user.is_admin === 1}, JWT_SECRET, { expiresIn: JWT_EXPIRES});
return res.json({ ok: true, token, user: { id: user.id, email: user.email, name: user.name, is_admin: user.is_admin === 1}});
});

app.post('/api/auth/forgot', async (req, res) => {
const { email} = req.body || {};
if (!isValidEmail(email)) return res.status(400).json({ ok: false, error: '邮箱格式不正确'});
const user = db.prepare('SELECT * FROM users WHERE email =?').get(email);
if (!user) return res.json({ ok: true, message: '如果该邮箱已注册，验证码已发送'});
if (!checkCodeRateLimit(email))
return res.status(429).json({ ok: false, error: '验证码请求过于频繁，请一小时后再试'});
const code = issueCode(email, 'reset');
try {
await sendCodeEmail(email, code);
} catch (e) {
console.error('[邮件] 发送验证码失败：', e.message);
return res.status(500).json({ ok: false, error: '验证码发送失败，请稍后重试'});
}
return res.json({ ok: true, message: '验证码已发送到您的邮箱，15 分钟内有效'});
});

app.post('/api/auth/reset', async (req, res) => {
const { email, code, newPassword} = req.body || {};
if (!isValidEmail(email) || typeof code!== 'string' ||!code)
return res.status(400).json({ ok: false, error: '请填写邮箱和验证码'});
if (!isValidPassword(newPassword))
return res.status(400).json({ ok: false, error: '新密码需要 8-20 位，且同时包含英文字母和数字'});
const r = verifyCode(email, code, 'reset');
if (!r.ok) return res.status(400).json({ ok: false, error: r.error});
const hash = await bcrypt.hash(newPassword, 10);
db.prepare('UPDATE users SET password_hash =? WHERE email =?').run(hash, email);
return res.json({ ok: true, message: '密码已重置，请使用新密码登录'});
});

app.get('/api/auth/me', authMiddleware, (req, res) => {
const user = db.prepare('SELECT id, email, name, is_admin FROM users WHERE id =?').get(req.user.id);
if (!user) return res.status(401).json({ ok: false, error: '用户不存在'});
return res.json({ ok: true, user: { id: user.id, email: user.email, name: user.name, is_admin: user.is_admin === 1}});
});

// ---------- 管理员 API（邮件设置） ----------
function requireAdmin(req, res, next) {
  const user = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(req.user.id);
  if (!user || user.is_admin !== 1)
    return res.status(403).json({ ok: false, error: '需要管理员权限' });
  next();
}

app.get('/api/admin/settings', authMiddleware, requireAdmin, (req, res) => {
  return res.json({
    ok: true,
    settings: {
      smtp_host: getSetting('smtp_host'),
      smtp_port: getSetting('smtp_port'),
      smtp_user: getSetting('smtp_user'),
      smtp_from: getSetting('smtp_from'),
      has_password: Boolean(getSetting('smtp_pass')),
      has_flight_api_key: Boolean(getFlightApiKey()),
      has_amap_api_key: Boolean(getAmapKey()),
    },
    mail_configured: mailConfigured(),
  });
});

app.post('/api/admin/settings', authMiddleware, requireAdmin, (req, res) => {
  const { smtp_host, smtp_port, smtp_user, smtp_pass, smtp_from, flight_api_key, amap_api_key } = req.body || {};
  const set = (k, v) =>
    db
      .prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
      .run(k, v);
  if (smtp_host !== undefined) set('smtp_host', String(smtp_host || '').trim());
  if (smtp_port !== undefined) set('smtp_port', String(smtp_port || '').trim());
  if (smtp_user !== undefined) set('smtp_user', String(smtp_user || '').trim());
  if (smtp_from !== undefined) set('smtp_from', String(smtp_from || '').trim());
  // 授权码留空表示不修改已保存的值
  if (smtp_pass) set('smtp_pass', String(smtp_pass));
  // 航班查询 API Key 留空表示不修改已保存的值
  if (flight_api_key) set('flight_api_key', String(flight_api_key).trim());
  // 高德 API Key 留空表示不修改已保存的值
  if (amap_api_key) set('amap_api_key', String(amap_api_key).trim());
  return res.json({ ok: true, message: '设置已保存', mail_configured: mailConfigured() });
});

app.post('/api/admin/test-email', authMiddleware, requireAdmin, async (req, res) => {
  const transporter = getTransporter();
  if (!transporter)
    return res.status(400).json({ ok: false, error: '请先填写并保存发件邮箱和授权码' });
  const c = getMailConfig();
  try {
    await transporter.sendMail({
      from: c.from || c.user,
      to: req.user.email,
      subject: '我的轨迹 — 测试邮件',
      text: '这是一封测试邮件，说明发件邮箱配置正确，验证码可以正常发送。',
      html: '<p>这是一封测试邮件，说明发件邮箱配置正确，验证码可以正常发送。</p>',
    });
    return res.json({ ok: true, message: '测试邮件已发送到 ' + req.user.email + '，请查收' });
  } catch (e) {
    console.error('[邮件] 测试发送失败：', e.message);
    return res.status(500).json({ ok: false, error: '发送失败：' + e.message });
  }
});

// ---------- 航班查询 API ----------
// GET /api/flights/lookup?flight=CA1831&date=2026-11-15
// 只按航班号 + 日期查询（不带时间）。返回该航班当日的全部航段 options（同一航班号一日内可能有多段），
// 每段含起降机场（IATA 代码、机场名）与三组时间：实际、计划、预计；为兼容单段用法，顶层同时带第一段的字段。
// 先查本地缓存（30 天），没有再调飞常准 CMCP 的 getFlightStatus 工具。
function normalizeFlightCache(cached) {
  if (!cached) return null;
  if (Array.isArray(cached.options) && cached.options.length) {
    // 旧版缓存没有 actual（实际时间）字段，视为过期，重新查接口拿实际时间
    if (!cached.options[0].departure || !('actual' in cached.options[0].departure)) return null;
    // 旧版缓存没有 aircraft（机型）字段，视为过期，重新查接口拿机型
    if (!('aircraft' in cached.options[0])) return null;
    return cached;
  }
  // 旧版缓存：单条结果，没有 actual 字段，重新查接口
  return null;
}
// 机型英文转中文：Boeing→波音、Airbus→空客等；只有 ICAO 代码时按常见机型映射
const AIRCRAFT_MAKERS = [
  [/^Boeing\b/i, '波音'],
  [/^Airbus\b/i, '空客'],
  [/^Embraer\b/i, '巴航工业'],
  [/^Bombardier\b/i, '庞巴迪'],
  [/^COMAC\b/i, '中国商飞'],
  [/^McDonnell Douglas\b/i, '麦道'],
  [/^Sukhoi\b/i, '苏霍伊'],
  [/^Tupolev\b/i, '图波列夫'],
  [/^Ilyushin\b/i, '伊尔'],
  [/^Antonov\b/i, '安东诺夫'],
];
const AIRCRAFT_CODES = {
  B737: '波音 737-700', B738: '波音 737-800', B739: '波音 737-900',
  B752: '波音 757-200', B763: '波音 767-300',
  B772: '波音 777-200', B773: '波音 777-300', B77W: '波音 777-300ER',
  B788: '波音 787-8', B789: '波音 787-9', B78X: '波音 787-10',
  B744: '波音 747-400', B748: '波音 747-8',
  A318: '空客 A318', A319: '空客 A319', A320: '空客 A320', A321: '空客 A321',
  A332: '空客 A330-200', A333: '空客 A330-300',
  A359: '空客 A350-900', A35K: '空客 A350-1000', A388: '空客 A380-800',
  E170: '巴航工业 E170', E190: '巴航工业 E190', E195: '巴航工业 E195',
  C919: '中国商飞 C919', ARJ21: '中国商飞 ARJ21', MA60: '新舟 60',
};
function translateAircraft(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  for (const [re, zh] of AIRCRAFT_MAKERS) {
    if (re.test(s)) return s.replace(re, zh);
  }
  const code = s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (AIRCRAFT_CODES[code]) return AIRCRAFT_CODES[code];
  return s;
}
app.get('/api/flights/lookup', authMiddleware, async (req, res) => {
  const flight = String(req.query.flight || '').trim().toUpperCase();
  const date = String(req.query.date || '').trim();
  if (!/^[A-Z0-9]{2}[0-9]{1,4}[A-Z]?$/.test(flight))
    return res.status(400).json({ ok: false, error: '航班号格式不正确，例如 CA1831' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
    return res.status(400).json({ ok: false, error: '日期格式不正确，例如 2026-11-15' });

  const cached = normalizeFlightCache(flightCacheGet(flight, date));
  if (cached) return res.json({ ok: true, cached: true, ...cached.options[0], ...cached });

  const key = getFlightApiKey();
  if (!key)
    return res.status(400).json({
      ok: false,
      error: '未配置航班查询 API Key，请管理员在设置里填写飞常准 CMCP 的 API Key',
    });

  try {
    const items = await variflightGetFlightStatus(key, flight, date);
    // 飞常准时间格式 "2026-11-15 06:45:00" → ISO "2026-11-15T06:45:00"，前端按 ISO 截取填入时间框
    const toIso = (s) => (s ? String(s).replace(' ', 'T') : '');
    const options = items
      .map((f) => ({
        flight: flight,
        flight_date: date,
        airline: f.FlightCompany || '',
        // 机型：飞常准航班状态接口的 generic（全称，如 Boeing 737-85N）或 ftype（代码，如 B738），英文厂商名自动转中文
        aircraft: translateAircraft(f.generic || f.ftype || ''),
        departure: {
          airport: f.FlightDepAirport || f.FlightDep || '',
          iata: f.FlightDepcode || '',
          icao: '',
          scheduled: toIso(f.FlightDeptimePlanDate),
          estimated: toIso(f.FlightDeptimeEstDate),
          actual: toIso(f.FlightDeptimeDate),
        },
        arrival: {
          airport: f.FlightArrAirport || f.FlightArr || '',
          iata: f.FlightArrcode || '',
          icao: '',
          scheduled: toIso(f.FlightArrtimePlanDate),
          estimated: toIso(f.FlightArrtimeEstDate),
          actual: toIso(f.FlightArrtimeDate),
        },
      }))
      .filter((o) => o.departure.iata && o.arrival.iata);
    if (!options.length)
      return res.status(404).json({ ok: false, error: `未找到 ${flight} 在 ${date} 的航班` });
    const result = { flight, flight_date: date, options };
    flightCacheSet(flight, date, result);
    return res.json({ ok: true, cached: false, ...options[0], ...result });
  } catch (e) {
    console.error('[航班查询] 请求失败：', e.message);
    // Key 无效时飞常准返回 401，提示用户检查 Key
    if (/401|Invalid API key|API key 无效/i.test(e.message))
      return res.status(502).json({ ok: false, error: '飞常准 API Key 无效，请检查设置里的 Key 是否正确（cmcp.variflight.com）' });
    if (/未找到航班/.test(e.message))
      return res.status(404).json({ ok: false, error: `未找到 ${flight} 在 ${date} 的航班` });
    return res.status(502).json({ ok: false, error: '查询航班失败：' + e.message });
  }
});

// ---------- 地名解析 API ----------
// GET /api/places/geocode?name=都江堰站
// 用户输入的地名不在内置库里时，调用高德地理编码 API 查真实坐标（GCJ-02，与地图一致）。
// 先查本地缓存（180 天），没有再调高德（免费额度每天 30 万次）。需要管理员在设置里填高德 Web 服务 API Key。
app.get('/api/places/geocode', authMiddleware, async (req, res) => {
  const name = String(req.query.name || '').trim();
  if (!name) return res.status(400).json({ ok: false, error: '请提供地名' });
  if (name.length > 50) return res.status(400).json({ ok: false, error: '地名过长' });

  const cached = placeCacheGet(name);
  if (cached) return res.json({ ok: true, cached: true, name, lat: cached.lat, lon: cached.lon });

  const key = getAmapKey();
  if (!key)
    return res.status(400).json({
      ok: false,
      error: '未配置高德 API Key，请管理员在设置里填写高德 Web 服务 API Key（lbs.amap.com 免费申请）',
    });

  try {
    const url = `https://restapi.amap.com/v3/geocode/geo?address=${encodeURIComponent(name)}&key=${encodeURIComponent(key)}&output=json`;
    const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const data = await r.json();
    if (data.status !== '1' || !data.geocodes || !data.geocodes.length)
      return res.status(404).json({ ok: false, error: `未找到「${name}」的位置` });
    // 取第一个结果；location 格式为 "经度,纬度"，坐标系 GCJ-02
    const loc = String(data.geocodes[0].location || '').split(',');
    const lon = parseFloat(loc[0]);
    const lat = parseFloat(loc[1]);
    if (!isFinite(lat) || !isFinite(lon))
      return res.status(502).json({ ok: false, error: '高德返回的坐标无效' });
    placeCacheSet(name, lat, lon);
    return res.json({ ok: true, cached: false, name, lat, lon });
  } catch (e) {
    console.error('[地名解析] 请求失败：', e.message);
    return res.status(502).json({ ok: false, error: '查询地名失败，请稍后重试' });
  }
});

// ---------- 行程 API ----------
function validateTrip(body) {
const t = body || {};
if (t.type!== 'flight' && t.type!== 'train') return '行程类型不正确';
if (!t.dep_name || typeof t.dep_name!== 'string') return '请填写出发地';
if (!t.arr_name || typeof t.arr_name!== 'string') return '请填写目的地';
if (!t.dep_time || typeof t.dep_time!== 'string') return '请填写出发时间';
if (t.arr_time && t.dep_time && t.arr_time < t.dep_time) return '到达时间不能早于出发时间';
return null;
}
function tripFields(body) {
const t = body || {};
const num = (v) => (v === '' || v === null || v === undefined? null: Number(v));
return {
type: t.type,
title: t.title || '',
flight_number: t.flight_number || '',
airline: t.airline || '',
aircraft: t.aircraft || '',
train_number: t.train_number || '',
dep_code: t.dep_code || '',
dep_name: t.dep_name,
dep_lat: num(t.dep_lat),
dep_lon: num(t.dep_lon),
arr_code: t.arr_code || '',
arr_name: t.arr_name,
arr_lat: num(t.arr_lat),
arr_lon: num(t.arr_lon),
dep_time: t.dep_time,
arr_time: t.arr_time || '',
seat: t.seat || '',
notes: t.notes || '',
};
}
// ---------- 行程去重 ----------
// 同一条行程的判定：同一用户、同一类型、同一起降地（地名去掉末尾的“站/机场”再比，
// 这样“青城山”和“青城山站”算同一地），并且：
// - 双方都有航班号/车次号：同一天 + 同一班次号；
// - 至少一方没有班次号：同一出发时刻。
// 编辑时排除自身。
function dupKey(t) {
const normName = (s) => String(s || '').trim().replace(/(站|机场)$/, '');
const num = t.type === 'flight'
? String(t.flight_number || '').trim().toUpperCase()
: String(t.train_number || '').trim().toUpperCase();
return {
type: t.type,
num,
date: String(t.dep_time || '').slice(0, 10),
dep: normName(t.dep_name),
arr: normName(t.arr_name),
depTime: String(t.dep_time || ''),
};
}
function isDuplicateTrip(a, b) {
if (a.type !== b.type || a.dep !== b.dep || a.arr !== b.arr) return false;
if (a.num && b.num) return a.num === b.num && a.date === b.date;
return a.depTime !== '' && a.depTime === b.depTime;
}
function findDuplicateTrip(userId, fields, excludeId) {
const rows = db.prepare('SELECT * FROM trips WHERE user_id = ?').all(userId);
const key = dupKey(fields);
return rows.find((r) => r.id !== excludeId && isDuplicateTrip(key, dupKey(r))) || null;
}
function dupLabel(t) {
const num = t.type === 'flight' ? t.flight_number : t.train_number;
const date = String(t.dep_time || '').slice(0, 10);
return `${num ? num + ' ' : ''}${t.dep_name} → ${t.arr_name}（${date}）`;
}
const TRIP_COLS = ['type', 'title', 'flight_number', 'airline', 'aircraft', 'train_number', 'dep_code', 'dep_name', 'dep_lat', 'dep_lon', 'arr_code', 'arr_name', 'arr_lat', 'arr_lon', 'dep_time', 'arr_time', 'seat', 'notes'];

app.get('/api/trips', authMiddleware, (req, res) => {
const rows = db
.prepare('SELECT * FROM trips WHERE user_id =? ORDER BY dep_time DESC, id DESC')
.all(req.user.id);
return res.json({ ok: true, trips: rows});
});

app.post('/api/trips', authMiddleware, (req, res) => {
const err = validateTrip(req.body);
if (err) return res.status(400).json({ ok: false, error: err});
const f = tripFields(req.body);
const dup = findDuplicateTrip(req.user.id, f);
if (dup) return res.status(409).json({ ok: false, error: `已有相同行程：${dupLabel(dup)}，请勿重复添加` });
const info = db
.prepare(
`INSERT INTO trips (user_id, ${TRIP_COLS.join(', ')}, created_at) VALUES (?, ${TRIP_COLS.map(() => '?').join(', ')},?)`
)
.run(req.user.id,...TRIP_COLS.map((c) => f[c]), nowIso());
const trip = db.prepare('SELECT * FROM trips WHERE id =?').get(info.lastInsertRowid);
return res.status(201).json({ ok: true, trip});
});

app.put('/api/trips/:id', authMiddleware, (req, res) => {
const id = parseInt(req.params.id, 10);
const existing = db.prepare('SELECT * FROM trips WHERE id =? AND user_id =?').get(id, req.user.id);
if (!existing) return res.status(404).json({ ok: false, error: '行程不存在'});
const merged = Object.assign({}, existing, req.body);
const err = validateTrip(merged);
if (err) return res.status(400).json({ ok: false, error: err});
const f = tripFields(merged);
const dup = findDuplicateTrip(req.user.id, f, id);
if (dup) return res.status(409).json({ ok: false, error: `已有相同行程：${dupLabel(dup)}，请勿重复添加` });
db.prepare(
`UPDATE trips SET ${TRIP_COLS.map((c) => `${c} =?`).join(', ')} WHERE id =? AND user_id =?`
).run(...TRIP_COLS.map((c) => f[c]), id, req.user.id);
const trip = db.prepare('SELECT * FROM trips WHERE id =?').get(id);
return res.json({ ok: true, trip});
});

app.delete('/api/trips/:id', authMiddleware, (req, res) => {
const id = parseInt(req.params.id, 10);
const info = db.prepare('DELETE FROM trips WHERE id =? AND user_id =?').run(id, req.user.id);
if (info.changes === 0) return res.status(404).json({ ok: false, error: '行程不存在'});
return res.json({ ok: true, message: '已删除'});
});

// ---------- 统计：机场/车站城市表 + 汇总 ----------
// 城市按机场代码 / 站名查城市表；查不到用名字本身。国家不单独统计：库里的机场车站都在中国（含港澳台），没有国家字段。
// haversineKm 在下面年度总结一节定义（函数声明会提升，运行时可用）。
let AIRPORTS = [];
let STATIONS = [];
try { AIRPORTS = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'airports.json'), 'utf8')); } catch (e) { AIRPORTS = []; }
try { STATIONS = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'stations.json'), 'utf8')); } catch (e) { STATIONS = []; }
const AIRPORT_CITY = {};
AIRPORTS.forEach((a) => { if (a && a.code) AIRPORT_CITY[String(a.code).toUpperCase()] = a.city || ''; });
const STATION_CITY = {};
STATIONS.forEach((s) => { if (s && s.name) STATION_CITY[s.name] = s.city || ''; });
// 去掉名字末尾的“ (CODE)”；火车站名库里本来就没有“站”字
function cleanPlaceName(name) {
return String(name || '').replace(/\s*\([A-Za-z0-9]{2,4}\)\s*$/, '').trim();
}
// 行程端点对应的城市：航班按机场代码查城市表，火车按站名查城市表，查不到用名字本身
// 城市按市（地级市）统计：县/县级市/区的站归到所属市；站库里没有的站也在这里补
const STATION_CITY_OVERRIDE = {
'都江堰': '成都',
'青城山': '成都',
'祁门南': '黄山',
'黄山北': '黄山',
'绩溪北': '宣城',
'景德镇北': '景德镇',
'无为': '芜湖',
};
function cityOf(t, isDep) {
const code = String(isDep ? t.dep_code || '' : t.arr_code || '').trim().toUpperCase();
const name = isDep ? t.dep_name : t.arr_name;
if (t.type === 'flight') return AIRPORT_CITY[code] || cleanPlaceName(name);
return STATION_CITY_OVERRIDE[name] || STATION_CITY[name] || cleanPlaceName(name);
}
// 路线按城市显示：成都 → 北京
function routeLabel(t) {
return cityOf(t, true) + ' → ' + cityOf(t, false);
}
function tripMinutes(t) {
if (!t.arr_time || !t.dep_time || !(t.arr_time > t.dep_time)) return 0;
const ms = new Date(t.arr_time).getTime() - new Date(t.dep_time).getTime();
return Number.isFinite(ms) && ms > 0 ? ms / 60000 : 0;
}
// 对一组行程算汇总：次数、时长、里程、去过城市、最长航程、最常走的路线、按月分布
function summarizeTrips(list) {
const s = { flights: 0, trains: 0, flightMinutes: 0, trainMinutes: 0, flightKm: 0, trainKm: 0, cities: new Set(), longestFlight: null, topFlightRoute: null, topTrainRoute: null, monthly: new Array(12).fill(0) };
const flightRoutes = {};
const trainRoutes = {};
for (const t of list) {
const min = tripMinutes(t);
// 缺坐标的行程不计里程：haversineKm 对 null/缺失坐标会返回 NaN，不能直接累加
const rawKm = haversineKm(t.dep_lat, t.dep_lon, t.arr_lat, t.arr_lon);
const km = Number.isFinite(rawKm) ? rawKm : 0;
const m = parseInt(String(t.dep_time || '').slice(5, 7), 10);
if (m >= 1 && m <= 12) s.monthly[m - 1]++;
const c1 = cityOf(t, true);
const c2 = cityOf(t, false);
if (c1) s.cities.add(c1);
if (c2) s.cities.add(c2);
const label = routeLabel(t);
if (t.type === 'flight') {
s.flights++;
s.flightMinutes += min;
s.flightKm += km;
if (km > 0 && (!s.longestFlight || km > s.longestFlight.km)) s.longestFlight = { label, km: Math.round(km) };
flightRoutes[label] = (flightRoutes[label] || 0) + 1;
} else if (t.type === 'train') {
s.trains++;
s.trainMinutes += min;
s.trainKm += km;
trainRoutes[label] = (trainRoutes[label] || 0) + 1;
}
}
const pickTop = (map) => {
let best = null;
for (const [label, n] of Object.entries(map)) {
if (!best || n > best.n || (n === best.n && label.localeCompare(best.label, 'zh-CN') < 0)) best = { label, n };
}
return best;
};
s.topFlightRoute = pickTop(flightRoutes);
s.topTrainRoute = pickTop(trainRoutes);
const topRoute = s.topFlightRoute && s.topTrainRoute
? (s.topFlightRoute.n >= s.topTrainRoute.n ? s.topFlightRoute : s.topTrainRoute)
: (s.topFlightRoute || s.topTrainRoute);
return {
flights: s.flights,
trains: s.trains,
total: s.flights + s.trains,
flightMinutes: Math.round(s.flightMinutes),
trainMinutes: Math.round(s.trainMinutes),
totalMinutes: Math.round(s.flightMinutes + s.trainMinutes),
flightKm: Math.round(s.flightKm),
trainKm: Math.round(s.trainKm),
totalKm: Math.round(s.flightKm + s.trainKm),
citiesVisited: s.cities.size,
longestFlight: s.longestFlight,
topFlightRoute: s.topFlightRoute,
topTrainRoute: s.topTrainRoute,
topRoute,
monthly: s.monthly,
};
}

app.get('/api/stats', authMiddleware, (req, res) => {
const trips = db.prepare('SELECT * FROM trips WHERE user_id = ?').all(req.user.id);
const all = summarizeTrips(trips);
const byYear = {};
for (const t of trips) {
const y = String(t.dep_time || '').slice(0, 4);
if (!/^\d{4}$/.test(y)) continue;
(byYear[y] = byYear[y] || []).push(t);
}
const years = {};
for (const [y, list] of Object.entries(byYear)) years[y] = summarizeTrips(list);
return res.json({ ok: true, ...all, years });
});

// ---------- 年度总结 ----------
// 统计口径：按 dep_time 的年份归属；里程是起降点直线距离（haversine 大圆距离）；
// 时长只计 arr_time 晚于 dep_time 的有效行程；缺坐标/缺时间的行程在对应项里跳过，不报错。
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371; // 地球平均半径（km）
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.asin(Math.sqrt(a));
}
function tripSummaryRow(t) {
  return {
    type: t.type,
    dep: t.dep_name,
    arr: t.arr_name,
    depTime: t.dep_time,
    arrTime: t.arr_time || '',
    number: t.type === 'flight' ? (t.flight_number || '') : (t.train_number || ''),
    airline: t.airline || '',
  };
}
function computeYearlySummary(db, userId, year) {
  const y = String(year);
  const rows = db
    .prepare('SELECT * FROM trips WHERE user_id = ? AND substr(dep_time, 1, 4) = ? ORDER BY dep_time ASC, id ASC')
    .all(userId, y);
  const user = db.prepare('SELECT name FROM users WHERE id = ?').get(userId);
  const flights = rows.filter((t) => t.type === 'flight');
  const trains = rows.filter((t) => t.type === 'train');
  // 里程：起降点都有有效坐标才计入
  let flightKm = 0;
  let trainKm = 0;
  for (const t of rows) {
    const la1 = Number(t.dep_lat);
    const lo1 = Number(t.dep_lon);
    const la2 = Number(t.arr_lat);
    const lo2 = Number(t.arr_lon);
    if (![la1, lo1, la2, lo2].every(Number.isFinite)) continue;
    const d = haversineKm(la1, lo1, la2, lo2);
    if (t.type === 'flight') flightKm += d;
    else if (t.type === 'train') trainKm += d;
  }
  // 时长：只计到达晚于出发的有效行程
  let flightMinutes = 0;
  let trainMinutes = 0;
  for (const t of rows) {
    if (!t.dep_time || !t.arr_time) continue;
    const ms = new Date(t.arr_time).getTime() - new Date(t.dep_time).getTime();
    if (!isFinite(ms) || ms <= 0) continue;
    const m = ms / 60000;
    if (t.type === 'flight') flightMinutes += m;
    else if (t.type === 'train') trainMinutes += m;
  }
  // 去过的地方总数（placeCount 用）：出发 + 到达合并计数
  // 去过的车站 / 机场：按行程类型分开，出发 + 到达合并计数
  const placeCounts = {};
  const stationCounts = {};
  const airportCounts = {};
  for (const t of rows) {
    const bucket = t.type === 'train' ? stationCounts : t.type === 'flight' ? airportCounts : null;
    for (const name of [t.dep_name, t.arr_name]) {
      const n = String(name || '').trim();
      if (!n) continue;
      placeCounts[n] = (placeCounts[n] || 0) + 1;
      if (bucket) bucket[n] = (bucket[n] || 0) + 1;
    }
  }
  const topOf = (counts) =>
    Object.entries(counts)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'))
      .slice(0, 5);
  const topStations = topOf(stationCounts);
  const topAirports = topOf(airportCounts);
  // 最忙的月份：按 dep_time 的月份计数
  const monthCounts = {};
  for (const t of rows) {
    const m = parseInt(String(t.dep_time || '').slice(5, 7), 10);
    if (!m || m < 1 || m > 12) continue;
    monthCounts[m] = (monthCounts[m] || 0) + 1;
  }
  let busiestMonth = null;
  for (const [m, c] of Object.entries(monthCounts)) {
    if (!busiestMonth || c > busiestMonth.count) busiestMonth = { month: Number(m), count: c };
  }
  // 去过城市（按城市去重，不是按机场/站名；同城多个机场/车站只算一个城市，次数合并）、最长航程、按月分布
  const cities = new Set();
  const cityCounts = {};
  let longestFlight = null;
  const monthly = new Array(12).fill(0);
  for (const t of rows) {
    const c1 = cityOf(t, true);
    const c2 = cityOf(t, false);
    if (c1) { cities.add(c1); cityCounts[c1] = (cityCounts[c1] || 0) + 1; }
    if (c2) { cities.add(c2); cityCounts[c2] = (cityCounts[c2] || 0) + 1; }
    const m = parseInt(String(t.dep_time || '').slice(5, 7), 10);
    if (m >= 1 && m <= 12) monthly[m - 1]++;
    if (t.type === 'flight') {
      const la1 = Number(t.dep_lat);
      const lo1 = Number(t.dep_lon);
      const la2 = Number(t.arr_lat);
      const lo2 = Number(t.arr_lon);
      if (![la1, lo1, la2, lo2].every(Number.isFinite)) continue;
      const d = haversineKm(la1, lo1, la2, lo2);
      if (d > 0 && (!longestFlight || d > longestFlight.km)) longestFlight = { label: routeLabel(t), km: Math.round(d) };
    }
  }
  // 最常坐的航司：只计有航司名的航班
  const airlineCounts = {};
  for (const t of flights) {
    const a = String(t.airline || '').trim();
    if (!a) continue;
    airlineCounts[a] = (airlineCounts[a] || 0) + 1;
  }
  let topAirline = null;
  for (const [a, c] of Object.entries(airlineCounts)) {
    if (!topAirline || c > topAirline.count) topAirline = { airline: a, count: c };
  }
  // 年度标签：按顺序取第一个满足的
  const total = rows.length;
  const f = flights.length;
  const tr = trains.length;
  let persona = '轻装行者';
  if (f >= tr * 2 && f >= 5) persona = '空中飞人';
  else if (tr > f && tr >= 5) persona = '铁道迷';
  else if (total >= 20) persona = '旅行达人';
  // 最早 / 最晚出发：按出发钟点（时:分:秒）比较，不看日期；没有钟点的行程不参与
  const depClock = (t) => {
    const m = String(t.dep_time || '').match(/[T ](\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!m) return null;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0);
  };
  let earliestDep = null;
  let latestDep = null;
  for (const t of rows) {
    const c = depClock(t);
    if (c === null) continue;
    if (!earliestDep || c < earliestDep.clock) earliestDep = { clock: c, trip: t };
    if (!latestDep || c > latestDep.clock) latestDep = { clock: c, trip: t };
  }
  return {
    year: Number(y),
    name: user ? (user.name || '') : '',
    total,
    flights: f,
    trains: tr,
    totalKm: Math.round(flightKm + trainKm),
    flightKm: Math.round(flightKm),
    trainKm: Math.round(trainKm),
    totalMinutes: Math.round(flightMinutes + trainMinutes),
    flightMinutes: Math.round(flightMinutes),
    trainMinutes: Math.round(trainMinutes),
    topStations,
    topAirports,
    stationsVisited: Object.keys(stationCounts).length,
    airportsVisited: Object.keys(airportCounts).length,
    earliestDepTrip: earliestDep ? tripSummaryRow(earliestDep.trip) : null,
    latestDepTrip: latestDep ? tripSummaryRow(latestDep.trip) : null,
    busiestMonth,
    topAirline,
    placeCount: Object.keys(placeCounts).length,
    citiesVisited: cities.size,
    topCities: topOf(cityCounts),
    longestFlight,
    monthly,
    persona,
  };
}

// ---------- 年度总结签名链接 ----------
// 邮件里的链接凭这个 token 打开总结页，不用登录；有效期 365 天；只能看对应用户对应年份的总结。
const SUMMARY_TOKEN_EXPIRES = '365d';
function makeSummaryToken(userId, year) {
  return jwt.sign({ userId, year: Number(year), purpose: 'yearly-summary' }, JWT_SECRET, { expiresIn: SUMMARY_TOKEN_EXPIRES });
}

// GET /api/summary/:year —— 登录后看自己的年度总结
app.get('/api/summary/:year', authMiddleware, (req, res) => {
  const year = parseInt(req.params.year, 10);
  if (!year || year < 2000 || year > 2100)
    return res.status(400).json({ ok: false, error: '年份不正确' });
  try {
    const summary = computeYearlySummary(db, req.user.id, year);
    return res.json({ ok: true, summary });
  } catch (e) {
    console.error('[年度总结] 查询失败：', e.message);
    return res.status(500).json({ ok: false, error: '查询年度总结失败' });
  }
});

// GET /api/summary-public?token=xxx —— 凭邮件里的签名链接打开，无需登录
app.get('/api/summary-public', (req, res) => {
  const token = String(req.query.token || '');
  if (!token) return res.status(401).json({ ok: false, error: '缺少访问链接，请使用邮件里的链接打开' });
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch (e) {
    return res.status(401).json({ ok: false, error: '链接已过期或无效，请重新获取' });
  }
  if (!payload || payload.purpose !== 'yearly-summary' || !payload.userId || !payload.year)
    return res.status(401).json({ ok: false, error: '链接无效' });
  try {
    const summary = computeYearlySummary(db, payload.userId, payload.year);
    return res.json({ ok: true, summary });
  } catch (e) {
    console.error('[年度总结] 公开查询失败：', e.message);
    return res.status(500).json({ ok: false, error: '查询年度总结失败' });
  }
});

// ---------- 年度总结邮件发送 ----------
// 拼一封某用户某年的年度总结邮件（主题 + 纯文本 + HTML），正式发送和测试发送共用。
function buildSummaryEmail(user, year) {
  const y = String(year);
  const summary = computeYearlySummary(db, user.id, year);
  const token = makeSummaryToken(user.id, year);
  const link = 'https://travel.52sxx99.cc.cd/summary.html?token=' + encodeURIComponent(token) + '&year=' + encodeURIComponent(y);
  const subject = `我的轨迹 · ${y} 年度总结`;
  const longestText = summary.longestFlight ? `${summary.longestFlight.label}，${summary.longestFlight.km} 公里` : '暂无';
  const text =
    `你好${user.name ? '，' + user.name : ''}！\n\n你的 ${y} 年旅行总结出炉了：全年共 ${summary.total} 趟行程（航班 ${summary.flights} 趟、铁路 ${summary.trains} 趟），总里程约 ${summary.totalKm} 公里，去过 ${summary.citiesVisited} 个城市，最长一程 ${longestText}。\n\n打开查看完整总结：${link}\n\n链接一年内有效，仅本人可看。\n\n—— 我的轨迹`;
  const html =
    `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#222;">` +
    `<h1 style="font-size:24px;margin:0 0 8px;">${y} 年，你走了多远？</h1>` +
    `<p style="color:#666;margin:0 0 20px;">你好${user.name ? '，' + user.name : ''}！你的 ${y} 年旅行总结出炉了。</p>` +
    `<div style="background:#f4f6fb;border-radius:16px;padding:20px;margin-bottom:20px;">` +
    `<p style="font-size:32px;font-weight:800;margin:0;">${summary.total} <span style="font-size:16px;font-weight:400;">趟行程</span></p>` +
    `<p style="margin:8px 0 0;color:#555;">✈️ 航班 ${summary.flights} 趟 · 🚄 铁路 ${summary.trains} 趟</p>` +
    `<p style="margin:4px 0 0;color:#555;">总里程约 ${summary.totalKm} 公里（直线距离）</p>` +
    `<p style="margin:4px 0 0;color:#555;">去过 ${summary.citiesVisited} 个城市 · 最长一程 ${longestText}</p>` +
    `</div>` +
    `<a href="${link}" style="display:inline-block;background:#6c5ce7;color:#fff;text-decoration:none;font-size:17px;font-weight:700;padding:14px 28px;border-radius:999px;">打开我的 ${y} 年度总结</a>` +
    `<p style="color:#999;font-size:12px;margin:20px 0 0;">链接一年内有效，仅本人可看。—— 我的轨迹</p>` +
    `</div>`;
  return { subject, text, html };
}
// 给指定年份有行程的每个用户发一封带专属链接的邮件，返回成功发送的邮箱数。
// 调用方在 sent > 0 时在 settings 里记 yearly_summary_sent_{year}，防重复发送。
async function sendYearlySummaryForYear(year) {
  const y = String(year);
  const transporter = getTransporter();
  if (!transporter) throw new Error('未配置发件邮箱');
  const userRows = db
    .prepare('SELECT DISTINCT user_id FROM trips WHERE substr(dep_time, 1, 4) = ?')
    .all(y);
  const c = getMailConfig();
  let sent = 0;
  for (const r of userRows) {
    const user = db.prepare('SELECT id, email, name FROM users WHERE id = ?').get(r.user_id);
    if (!user || !user.email) continue;
    const { subject, text, html } = buildSummaryEmail(user, year);
    try {
      await transporter.sendMail({ from: c.from || c.user, to: user.email, subject, text, html });
      sent += 1;
    } catch (e) {
      console.error(`[年度总结] 发送给 ${user.email} 失败：`, e.message);
    }
  }
  return { sent };
}
function markYearlySummarySent(year) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run('yearly_summary_sent_' + year, new Date().toISOString().slice(0, 10));
}

// POST /api/admin/send-yearly-summary —— 管理员手动发送指定年份的总结（不传 year 默认当年）
// body.test 为 true 时是测试发送：只把管理员自己的总结发到管理员邮箱预览，不发给其他用户，
// 也不记 yearly_summary_sent_{year}，不影响 12 月 31 日的自动发送。
app.post('/api/admin/send-yearly-summary', authMiddleware, requireAdmin, async (req, res) => {
  const body = req.body || {};
  let year = parseInt(body.year, 10);
  if (!year) year = new Date().getFullYear();
  if (year < 2000 || year > 2100)
    return res.status(400).json({ ok: false, error: '年份不正确' });
  if (!mailConfigured())
    return res.status(400).json({ ok: false, error: '未配置发件邮箱，请先在设置里填写 SMTP' });
  try {
    if (body.test === true) {
      const admin = db.prepare('SELECT id, email, name FROM users WHERE id = ?').get(req.user.id);
      if (!admin || !admin.email)
        return res.status(400).json({ ok: false, error: '管理员账号没有邮箱，无法发送测试邮件' });
      const transporter = getTransporter();
      const c = getMailConfig();
      const { subject, text, html } = buildSummaryEmail(admin, year);
      await transporter.sendMail({ from: c.from || c.user, to: admin.email, subject: '【测试】' + subject, text, html });
      return res.json({ ok: true, year, test: true, sent: 1, message: `测试年度报告已发送到 ${admin.email}，请查收（只发给你自己）` });
    }
    const result = await sendYearlySummaryForYear(year);
    if (result.sent > 0) markYearlySummarySent(year);
    return res.json({ ok: true, year, sent: result.sent, message: `已发送 ${result.sent} 封 ${year} 年年度总结邮件` });
  } catch (e) {
    console.error('[年度总结] 手动发送失败：', e.message);
    return res.status(500).json({ ok: false, error: '发送失败：' + e.message });
  }
});

// ---------- 年度总结自动发送 ----------
// 每小时检查一次（北京时间）：
// - 12 月 31 日 12:00 及之后，当年总结还没发过 → 发当年的总结；
// - 兜底：1 月 1 日检查时，上一年的总结还没发过 → 补发一次（settings 标记防重复）。
// 用 Intl.DateTimeFormat 按 Asia/Shanghai 时区算北京时间，不依赖服务器本地时区。
function beijingNow() {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour') };
}
async function maybeSendYearlySummary() {
  try {
    if (!mailConfigured()) return;
    const bj = beijingNow();
    let targetYear = null;
    if (bj.month === 12 && bj.day === 31 && bj.hour >= 12) {
      targetYear = bj.year; // 当年 12 月 31 日中午后，发当年的总结
    } else if (bj.month === 1 && bj.day === 1) {
      targetYear = bj.year - 1; // 1 月 1 日兜底：补发上一年的总结
    }
    if (targetYear === null) return;
    if (getSetting('yearly_summary_sent_' + targetYear)) return; // 已发过
    const result = await sendYearlySummaryForYear(targetYear);
    if (result.sent > 0) {
      markYearlySummarySent(targetYear);
      console.log(`[年度总结] 已自动发送 ${targetYear} 年总结给 ${result.sent} 位用户`);
    }
  } catch (e) {
    console.error('[年度总结] 自动发送失败：', e.message);
  }
}
maybeSendYearlySummary();
setInterval(maybeSendYearlySummary, 60 * 60 * 1000);

// ---------- 航司 logo 手动覆盖 ----------
// 自动匹配（Kiwi）为默认、优先；用户可为某个 IATA 代码指定自定义 logo 图片地址，覆盖自动匹配。
// 空地址 = 删除覆盖、恢复自动匹配。覆盖按用户隔离。
app.get('/api/airline-logos', authMiddleware, (req, res) => {
const rows = db.prepare('SELECT code, url FROM airline_logos WHERE user_id = ?').all(req.user.id);
const logos = {};
rows.forEach((r) => { logos[r.code] = r.url; });
return res.json({ ok: true, logos });
});
app.post('/api/airline-logos', authMiddleware, (req, res) => {
const code = String(req.body.code || '').trim().toUpperCase();
const url = String(req.body.url || '').trim();
if (!/^[A-Z0-9]{2}$/.test(code)) return res.status(400).json({ ok: false, error: '航司代码应为两位字母或数字，例如 8L' });
if (!url) {
db.prepare('DELETE FROM airline_logos WHERE user_id = ? AND code = ?').run(req.user.id, code);
return res.json({ ok: true, message: '已恢复自动匹配' });
}
// 接受两种地址：http(s) 图片链接（≤500 字符），或本地上传转成的 data:image/...;base64 数据（≤200KB）
const isDataUrl = /^data:image\/(png|jpeg|gif|webp|svg\+xml|bmp|x-icon);base64,[A-Za-z0-9+/=]+$/.test(url);
if (isDataUrl) {
if (url.length > 200000) return res.status(400).json({ ok: false, error: '图片太大，请换一张小一点的图片（200KB 以内）' });
} else if (!/^https?:\/\/.+/.test(url) || url.length > 500) {
return res.status(400).json({ ok: false, error: '请输入以 http:// 或 https:// 开头的图片地址' });
}
db.prepare('INSERT INTO airline_logos (user_id, code, url, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, code) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at').run(req.user.id, code, url, nowIso());
return res.json({ ok: true, message: '已保存' });
});
app.delete('/api/airline-logos/:code', authMiddleware, (req, res) => {
const code = String(req.params.code || '').trim().toUpperCase();
db.prepare('DELETE FROM airline_logos WHERE user_id = ? AND code = ?').run(req.user.id, code);
return res.json({ ok: true, message: '已恢复自动匹配' });
});

// ---------- 启动 ----------
app.listen(PORT, '0.0.0.0', () => {
console.log(`[我的轨迹] 服务已启动：http://0.0.0.0:${PORT}`);
});
