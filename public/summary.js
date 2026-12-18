/* 我的轨迹 — 年度总结页（独立页面，不依赖 app.js） */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TOKEN_KEY = 'tt_token'; // 与 app.js 里登录 token 的键名一致
  const params = new URLSearchParams(location.search);
  const tokenParam = params.get('token') || '';
  const yearParam = parseInt(params.get('year'), 10);
  const year = yearParam || new Date().getFullYear();

  function showError(msg) {
    $('summary-loading').classList.add('hidden');
    $('summary-content').classList.add('hidden');
    const el = $('summary-error');
    el.textContent = msg;
    el.classList.remove('hidden');
  }
  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  // 分钟 → “X 天 Y 小时” / “X 小时 Y 分钟” / “Y 分钟”
  function fmtMinutes(m) {
    m = Math.round(m || 0);
    const d = Math.floor(m / 1440);
    const h = Math.floor((m % 1440) / 60);
    const mm = m % 60;
    if (d > 0) return `${d} 天 ${h} 小时`;
    if (h > 0) return `${h} 小时 ${mm} 分钟`;
    return `${mm} 分钟`;
  }
  function fmtDateShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return iso;
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  }
  // 日期 + 具体时间：“2026年2月8日 08:30”
  function fmtDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return iso;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function fmtTrip(t) {
    if (!t) return '';
    const icon = t.type === 'flight' ? '✈️' : '🚄';
    const num = t.number ? ` ${t.number}` : '';
    const air = t.airline ? ` · ${t.airline}` : '';
    return `${icon} ${t.dep} → ${t.arr}${num}${air}`;
  }

  function render(s) {
    $('summary-loading').classList.add('hidden');
    $('summary-error').classList.add('hidden');
    $('summary-content').classList.remove('hidden');
    document.title = `${s.year} 年度总结 — 我的轨迹`;

    $('sum-year').textContent = s.year + ' 年';
    $('sum-name').textContent = s.name ? s.name + ' 的旅行年报' : '我的旅行年报';
    $('sum-total').textContent = s.total;
    $('sum-flights').textContent = s.flights;
    $('sum-trains').textContent = s.trains;
    $('sum-km').textContent = Number(s.totalKm || 0).toLocaleString('zh-CN');
    $('sum-flight-km').textContent = Number(s.flightKm || 0).toLocaleString('zh-CN');
    $('sum-train-km').textContent = Number(s.trainKm || 0).toLocaleString('zh-CN');
    $('sum-cities-note').textContent = '共 ' + (s.citiesVisited || 0) + ' 个';
    // 去过的城市 Top 5
    const topCitiesEl = $('sum-top-cities');
    topCitiesEl.innerHTML = '';
    if (s.topCities && s.topCities.length) {
      s.topCities.forEach((p, i) => {
        const li = document.createElement('li');
        li.innerHTML = `<span class="sum-rank-name">${i + 1}. ${escapeHtml(p.name)}</span><span class="sum-rank-count">${p.count} 次</span>`;
        topCitiesEl.appendChild(li);
      });
    } else {
      topCitiesEl.innerHTML = '<li class="sum-empty">这一年还没有去过的城市</li>';
    }
    $('sum-time').textContent = fmtMinutes(s.totalMinutes);
    $('sum-flight-time').textContent = fmtMinutes(s.flightMinutes);
    $('sum-train-time').textContent = fmtMinutes(s.trainMinutes);

    // 去过的车站 Top 5
    $('sum-stations-note').textContent = '共 ' + (s.stationsVisited || 0) + ' 个';
    const stations = $('sum-stations');
    stations.innerHTML = '';
    if (s.topStations && s.topStations.length) {
      s.topStations.forEach((p, i) => {
        const li = document.createElement('li');
        li.innerHTML = `<span class="sum-rank-name">${i + 1}. ${escapeHtml(p.name)}</span><span class="sum-rank-count">${p.count} 次</span>`;
        stations.appendChild(li);
      });
    } else {
      stations.innerHTML = '<li class="sum-empty">这一年还没有去过的车站</li>';
    }
    // 去过的机场 Top 5
    $('sum-airports-note').textContent = '共 ' + (s.airportsVisited || 0) + ' 个';
    const airports = $('sum-airports');
    airports.innerHTML = '';
    if (s.topAirports && s.topAirports.length) {
      s.topAirports.forEach((p, i) => {
        const li = document.createElement('li');
        li.innerHTML = `<span class="sum-rank-name">${i + 1}. ${escapeHtml(p.name)}</span><span class="sum-rank-count">${p.count} 次</span>`;
        airports.appendChild(li);
      });
    } else {
      airports.innerHTML = '<li class="sum-empty">这一年还没有去过的机场</li>';
    }
    // 最长航程
    if (s.longestFlight) {
      $('sum-longest').textContent = s.longestFlight.label + ' · ' + Number(s.longestFlight.km || 0).toLocaleString('zh-CN') + ' km';
      $('sum-longest-note').textContent = '这一年飞得最远的一程';
    } else {
      $('sum-longest').textContent = '—';
      $('sum-longest-note').textContent = '这一年没有航班';
    }
    // 最早 / 最晚出发（按出发钟点）
    $('sum-earliest').innerHTML = s.earliestDepTrip
      ? `<span class="sum-fl-label">最早出发 · ${escapeHtml(fmtDateTime(s.earliestDepTrip.depTime))}</span><span class="sum-fl-route">${escapeHtml(fmtTrip(s.earliestDepTrip))}</span>`
      : '<span class="sum-fl-label">最早出发</span><span class="sum-fl-route">暂无行程</span>';
    $('sum-latest').innerHTML = s.latestDepTrip
      ? `<span class="sum-fl-label">最晚出发 · ${escapeHtml(fmtDateTime(s.latestDepTrip.depTime))}</span><span class="sum-fl-route">${escapeHtml(fmtTrip(s.latestDepTrip))}</span>`
      : '<span class="sum-fl-label">最晚出发</span><span class="sum-fl-route">暂无行程</span>';
    // 最忙月份
    if (s.busiestMonth) {
      $('sum-month').textContent = `${s.busiestMonth.month} 月`;
      $('sum-month-note').textContent = `这个月走了 ${s.busiestMonth.count} 趟，是全年最忙的一个月`;
    } else {
      $('sum-month').textContent = '—';
      $('sum-month-note').textContent = '这一年还没有行程';
    }
    // 按月分布
    const monthly = $('sum-monthly');
    const months = Array.isArray(s.monthly) ? s.monthly : [];
    if (months.length === 12) {
      const maxM = Math.max(1, ...months);
      monthly.innerHTML = months
        .map(
          (n, i) =>
            `<div class="sum-month-bar"><i style="height:${Math.max(n > 0 ? 6 : 2, Math.round((n / maxM) * 72))}px"></i><span>${i + 1}月</span><b>${n}</b></div>`
        )
        .join('');
    } else {
      monthly.innerHTML = '<span class="sum-empty">暂无按月数据</span>';
    }
    // 最常坐航司
    if (s.topAirline) {
      $('sum-airline').textContent = s.topAirline.airline;
      $('sum-airline-note').textContent = `这一年坐了 ${s.topAirline.count} 次`;
    } else {
      $('sum-airline').textContent = '—';
      $('sum-airline-note').textContent = '这一年没有航班';
    }
    // 年度标签
    $('sum-persona').textContent = s.persona || '轻装行者';
    $('sum-footer').textContent = `我的轨迹 · 数据截至 ${s.year} 年 12 月 31 日`;
  }

  async function loadSummary() {
    // 1) 邮件签名链接优先，不用登录
    if (tokenParam) {
      try {
        const r = await fetch('/api/summary-public?token=' + encodeURIComponent(tokenParam));
        const d = await r.json();
        if (d.ok) { render(d.summary); return; }
        // token 无效/过期：没登录态就直接报错，有登录态就继续往下用登录态查
        if (!localStorage.getItem(TOKEN_KEY)) { showError(d.error || '链接已过期或无效，请重新获取。'); return; }
      } catch (e) { /* 网络问题，继续尝试登录态 */ }
    }
    // 2) 登录态：用本地 token 查指定年份
    const t = localStorage.getItem(TOKEN_KEY) || '';
    if (!t) { showError('请先登录，或使用邮件里的链接打开。'); return; }
    try {
      const r = await fetch('/api/summary/' + year, { headers: { Authorization: 'Bearer ' + t } });
      const d = await r.json();
      if (!d.ok) { showError(d.error || '加载失败，请重新登录后再试。'); return; }
      render(d.summary);
    } catch (e) {
      showError('网络异常，请稍后重试。');
    }
  }

  loadSummary();
})();
