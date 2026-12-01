/* status-page.js: live refresh + tooltips for /status.
 * External on purpose: the site CSP has no 'unsafe-inline' in script-src (see
 * AVERROW_UI_STANDARD.md, "No inline scripts"). Served from public/js/ by the
 * Static Assets binding. Reads #status-labels (JSON data block). */
(function () {
  var BAR_COLOR = {
    operational: '#22c55e',
    degraded:    '#fbbf24',
    outage:      '#f87171'
  };
  var HEADLINE = {
    operational: 'All Systems Operational',
    degraded:    'Some Services Degraded',
    outage:      'Service Disruption'
  };
  var PILL = {
    operational: { bg: 'rgba(34,197,94,0.10)',  border: 'rgba(34,197,94,0.35)',  text: '#22c55e' },
    degraded:    { bg: 'rgba(251,191,36,0.10)', border: 'rgba(251,191,36,0.35)', text: '#fbbf24' },
    outage:      { bg: 'rgba(248,113,113,0.10)', border: 'rgba(248,113,113,0.35)', text: '#f87171' }
  };
  // Category labels ride in a JSON data block (rendered by status.ts), so this
  // file has no server-side interpolation.
  var LABELS = {};
  try { LABELS = JSON.parse(document.getElementById('status-labels').textContent || '{}'); } catch (e) {}

  function escapeHtml(s) { return String(s).replace(/[&<>"]/g, function (c) { return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]); }); }

  function pillFor(s) {
    return PILL[s] || { bg: 'rgba(255,255,255,0.04)', border: 'rgba(255,255,255,0.12)', text: 'var(--text-secondary)' };
  }

  function renderBanner(status) {
    var p = pillFor(status.overall);
    var sub = status.overall !== 'operational' && status.overall_note
      ? '<div class="status-banner-sub">' + escapeHtml(status.overall_note) + '</div>'
      : '';
    return '<div id="status-banner" class="status-banner" data-overall="' + status.overall +
      '" style="background:' + p.bg + ';border:1px solid ' + p.border + ';color:' + p.text + '">' +
      '<div class="status-banner-headline">' + (HEADLINE[status.overall] || 'Checking platform status…') + '</div>' +
      sub +
      '</div>';
  }

  function renderRow(rollup) {
    var bars = rollup.daily.map(function (d) {
      var tip = d.date + ' — ' + d.status + ' (' + d.uptime_pct + '% uptime' + (d.note ? ' · ' + d.note : '') + ')';
      return '<div class="status-bar" data-status="' + d.status + '" data-tooltip="' + escapeHtml(tip) + '" style="background:' + (BAR_COLOR[d.status] || '#9ca3af') + '"></div>';
    }).join('');
    var p = pillFor(rollup.realtime);
    var pillLabel = rollup.realtime === 'operational' ? 'Operational' : rollup.realtime === 'degraded' ? 'Degraded' : 'Outage';
    var oldest = rollup.daily.length > 0 ? rollup.daily[0].date : '';
    var newest = rollup.daily.length > 0 ? rollup.daily[rollup.daily.length - 1].date : '';
    return '<div class="status-row">' +
      '<div class="status-row-head">' +
        '<div class="status-row-title">' + (LABELS[rollup.category] || rollup.category) + '</div>' +
        '<div class="status-row-pill" style="background:' + p.bg + ';border:1px solid ' + p.border + ';color:' + p.text + '" title="' + escapeHtml(rollup.realtime_note || '') + '">' + pillLabel + '</div>' +
      '</div>' +
      '<div class="status-bars" data-category="' + rollup.category + '">' + bars + '</div>' +
      '<div class="status-row-foot">' +
        '<span>' + oldest + '</span>' +
        '<span class="status-row-uptime">' + rollup.uptime_30d_pct.toFixed(2) + '% uptime</span>' +
        '<span>' + newest + '</span>' +
      '</div>' +
    '</div>';
  }

  function applyStatus(status) {
    var bannerHost = document.getElementById('status-banner-host');
    var rows = document.getElementById('status-rows');
    var lastChecked = document.getElementById('status-last-checked');
    if (bannerHost) bannerHost.innerHTML = renderBanner(status);
    if (rows) rows.innerHTML = (status.categories || []).map(renderRow).join('');
    if (lastChecked) lastChecked.textContent = status.generated_at;
    bindTooltips();
  }

  // Tooltip — single floating element so we don't pay 90 separate
  // listeners. Re-bound after every re-render.
  var tip = document.getElementById('status-tooltip');
  function bindTooltips() {
    var bars = document.querySelectorAll('.status-bar');
    bars.forEach(function (el) {
      el.addEventListener('mouseenter', function () {
        if (!tip) return;
        tip.textContent = el.getAttribute('data-tooltip') || '';
        tip.classList.add('visible');
      });
      el.addEventListener('mousemove', function (ev) {
        if (!tip) return;
        var x = ev.clientX + 14;
        var y = ev.clientY - 8;
        tip.style.left = x + 'px';
        tip.style.top  = y + 'px';
      });
      el.addEventListener('mouseleave', function () {
        if (tip) tip.classList.remove('visible');
      });
    });
  }
  bindTooltips();

  // Keep the page accurate without a full reload. 60s mirrors the
  // KV cache TTL on the worker; the request short-circuits at the
  // edge most of the time.
  function refresh() {
    fetch('/api/v1/public/platform-status', { headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) { if (data && data.categories) applyStatus(data); })
      .catch(function () { /* swallow — next tick will retry */ });
  }
  setInterval(refresh, 60000);
})();
