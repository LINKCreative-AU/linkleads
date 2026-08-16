/* LINK Leads — app. Vanilla JS, no dependencies.
   All data flows through /api with a Bearer session token. */

(() => {
  const $ = (s, el) => (el || document).querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt$ = (cents) => '$' + ((cents || 0) / 100).toLocaleString('en-AU', { maximumFractionDigits: 0 });
  const timeAgo = (iso) => {
    const s = (Date.now() - new Date(iso)) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return new Date(iso).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) + ' · ' + new Date(iso).toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' });
  };

  const PIPELINE = ['new', 'contacted', 'qualified', 'won', 'lost'];
  const STATUS_CHIP = { new: 'new', contacted: 'in_progress', qualified: 'lodged', won: 'cleared', lost: 'dead' };
  const PALETTE = ['#1283eb', '#0D9488', '#D97706', '#DB2777', '#6D28D9', '#B91C1C', '#15803D', '#0369A1'];
  const siteColor = (site) => PALETTE[[...String(site)].reduce((a, c) => a + c.charCodeAt(0), 0) % PALETTE.length];

  const state = {
    token: localStorage.getItem('ll_token') || null,
    user: null, users: [],
    site: 'all', panel: 'leads',
    leads: [], filters: { status: '', q: '', assignee: '' },
    lastSeen: localStorage.getItem('ll_lastseen') || new Date().toISOString(),
    unread: 0, statsDays: 30, perfDays: 28,
  };

  // ---------------------------------------------------------------- api
  async function api(path, body) {
    const opts = body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + state.token }, body: JSON.stringify(body) }
      : { headers: { Authorization: 'Bearer ' + state.token } };
    const r = await fetch(path, opts);
    const data = await r.json().catch(() => ({}));
    if (r.status === 401 && state.user) { logout(); throw new Error('session expired'); }
    if (!r.ok) throw new Error(data.error || 'request failed');
    return data;
  }

  const toast = (html, ms) => {
    const el = document.createElement('div');
    el.className = 'toast'; el.innerHTML = html;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), ms || 5000);
  };

  // ---------------------------------------------------------------- auth
  async function login(email, password) {
    const r = await fetch('/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'login', email, password }) });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'login failed');
    state.token = data.token; localStorage.setItem('ll_token', data.token);
    state.user = data;
    enterApp(data.mustChange);
  }
  function logout() {
    localStorage.removeItem('ll_token');
    state.token = null; state.user = null;
    $('#app').hidden = true; $('#login').hidden = false;
  }

  async function enterApp(mustChange) {
    $('#login').hidden = true; $('#app').hidden = false;
    $('#user-chip').textContent = (state.user.name || state.user.email).toLowerCase() + ' · ' + state.user.role;
    api('/api/auth', { action: 'users' }).then((u) => { state.users = u; }).catch(() => {});
    renderPanelNav(); show('leads');
    if (mustChange) changePasswordModal(true);
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
    setInterval(pollNew, 45000);
    // deep link from Slack/email: leads.link.com.au/#lead=<id>
    const m = location.hash.match(/lead=([0-9a-f-]{16,})/i);
    if (m) openLead({ id: m[1] });
  }

  function changePasswordModal(forced) {
    openModal(`
      <h3>${forced ? 'set your own password' : 'change password'}</h3>
      <p class="muted" style="font-size:13px">${forced ? 'You’re on a temporary password - pick your own to continue.' : ''}</p>
      <label>current password<input type="password" id="cp-cur" autocomplete="current-password"></label>
      <label>new password (10+ characters)<input type="password" id="cp-new" autocomplete="new-password"></label>
      <p class="err" id="cp-err" hidden></p>
      <button class="btn primary" id="cp-go" style="width:100%">save password</button>
    `, !forced);
    $('#cp-go').onclick = async () => {
      try {
        await api('/api/auth', { action: 'change-password', current: $('#cp-cur').value, password: $('#cp-new').value });
        closeModal(); toast('password updated');
      } catch (e) { const el = $('#cp-err'); el.textContent = e.message; el.hidden = false; }
    };
  }

  // ---------------------------------------------------------------- shell
  function renderTabs() {
    const sites = ['all', ...new Set(state.leads.map((l) => l.site))];
    $('#site-tabs').innerHTML = sites.map((id) =>
      `<button data-site="${esc(id)}" class="${state.site === id ? 'on' : ''}">${id !== 'all' ? `<span class="site-dot" style="background:${siteColor(id)}"></span>` : ''}${esc(id === 'all' ? 'all sites' : id)}</button>`).join('');
    $('#site-tabs').querySelectorAll('button').forEach((b) => b.onclick = () => { state.site = b.dataset.site; renderTabs(); show(state.panel); });
  }
  function renderPanelNav() {
    const panels = [['leads', 'leads'], ['performance', 'performance'], ['stats', 'stats'], ['routing', 'routing'], ['team', 'team']];
    $('#panel-nav').innerHTML = panels.map(([id, label]) => `<button data-p="${id}" class="${state.panel === id ? 'on' : ''}">${label}</button>`).join('');
    $('#panel-nav').querySelectorAll('button').forEach((b) => b.onclick = () => show(b.dataset.p));
  }
  function show(panel) {
    state.panel = panel; renderPanelNav();
    if (panel === 'leads') return renderLeads();
    if (panel === 'performance') return renderPerformance();
    if (panel === 'stats') return renderStats();
    if (panel === 'routing') return renderRouting();
    return renderTeam();
  }


  // ---------------------------------------------------------------- performance
  // The performance desk. Deliberately shaped like the lead panel rather than
  // like a report: the issue queue is the centre of the page and everything
  // else is context for it, because a queue gets worked and a chart gets
  // glanced at once.

  const PERF_KIND = {
    form_break: 'broken form', ingest_silence: 'no leads', page_decay: 'decaying page',
    ctr_compression: 'clicks lost, rank held', cannibalisation: 'brands competing',
    striking_distance: 'opportunity', not_converting: 'not converting',
    rank_drop: 'rank slipped', page_defect: 'technical fault',
    lost_backlink: 'backlink lost',
  };

  // Hand-rolled because the house has no chart library and does not need one:
  // a sparkline is a polyline and a fill, and a desk wants tables anyway.
  function spark(series, color) {
    if (!series || series.length < 2) return '';
    const vs = series.map((p) => p.v);
    const max = Math.max(1, ...vs);
    const W = 100, H = 28;
    const pts = vs.map((v, i) => [(i / (vs.length - 1)) * W, H - (v / max) * (H - 2) - 1]);
    const line = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="trend">
      <polygon points="0,${H} ${line} ${W},${H}" fill="${color}" opacity=".12"></polygon>
      <polyline points="${line}" fill="none" stroke="${color}" stroke-width="1.5" vector-effect="non-scaling-stroke"></polyline>
    </svg>`;
  }

  const pctChange = (v) => v == null ? '' :
    `<span class="delta ${v >= 0 ? 'up' : 'down'}">${v >= 0 ? '▲' : '▼'} ${Math.abs(Math.round(v * 100))}%</span>`;

  async function renderPerformance() {
    $('#main').innerHTML = '<p class="empty">loading…</p>';
    let d;
    try { d = await api(`/api/perf?site=${encodeURIComponent(state.site)}&days=${state.perfDays}`); }
    catch (e) { $('#main').innerHTML = `<div class="card empty">${esc(e.message)}</div>`; return; }
    const t = d.tiles;
    const problems = (d.issues || []).filter((i) => i.kind !== 'striking_distance');
    const opps = (d.issues || []).filter((i) => i.kind === 'striking_distance');

    const issueRow = (i) => `
      <div class="issue ${i.status === 'acknowledged' ? 'ack' : ''}" data-id="${esc(i.id)}">
        <div class="issue-bar" style="background:${i.severity >= 70 ? 'var(--serious)' : i.severity >= 40 ? 'var(--warn)' : 'var(--line)'}"></div>
        <div class="issue-body">
          <div class="issue-meta">
            <span class="site-pill"><i style="background:${siteColor(i.site)}"></i>${esc(i.site)}</span>
            <span class="kind">${esc(PERF_KIND[i.kind] || i.kind)}</span>
            ${i.value_cents_at_risk ? `<span class="risk">${fmt$(i.value_cents_at_risk)}</span>` : ''}
            ${i.status === 'acknowledged' ? '<span class="kind">acknowledged</span>' : ''}
          </div>
          <p class="issue-head">${esc(i.headline)}</p>
        </div>
        <div class="issue-act">
          ${i.status === 'open' ? `<button class="btn ghost sm" data-act="acknowledge">ack</button>` : ''}
          <button class="btn ghost sm" data-act="resolve">resolve</button>
        </div>
      </div>`;

    const setup = !d.configured ? `
      <div class="card notice">
        <b>Search Console is not connected yet.</b> The funnel numbers below are live —
        they come from our own tracker and the leads table. Clicks, pages and keyword
        opportunities stay empty until a LINK service account is added as a restricted
        user on each property and <code>gsc_property</code> is set in <code>perf_sites</code>.
        See <code>PERFORMANCE.md</code>.
      </div>` : '';

    $('#main').innerHTML = `
      <div class="filters">
        <select id="p-days">${[7, 28, 90].map((n) => `<option value="${n}" ${state.perfDays === n ? 'selected' : ''}>last ${n} days</option>`).join('')}</select>
        ${t.week ? `<span class="hint">funnel week of ${esc(t.week)}</span>` : ''}
      </div>
      ${setup}
      <div class="tiles">
        <div class="tile">
          <div class="t-label">organic clicks</div>
          <div class="t-value">${(t.clicks || 0).toLocaleString()} ${pctChange(t.clicks_change)}</div>
          ${spark(d.series.clicks, '#1283eb')}
          <div class="t-sub">last ${d.days} days · Search Console</div>
        </div>
        <div class="tile">
          <div class="t-label">organic leads</div>
          <div class="t-value">${t.organic_leads || 0}<span class="t-of"> of ${t.leads || 0}</span></div>
          <div class="t-sub">last complete week</div>
        </div>
        <div class="tile">
          <div class="t-label">won value</div>
          <div class="t-value">${fmt$(t.won_value_cents)}</div>
          <div class="t-sub">rolling 90 days · ${t.value_coverage != null ? Math.round(t.value_coverage * 100) + '% of won leads valued' : 'no won leads yet'}</div>
        </div>
        <div class="tile ${t.open_issues ? 'alarm' : ''}">
          <div class="t-label">open issues</div>
          <div class="t-value">${t.open_issues || 0}</div>
          <div class="t-sub">${t.at_risk_cents ? fmt$(t.at_risk_cents) + ' at risk' : 'nothing flagged'}${t.opportunities ? ` · ${t.opportunities} opportunities` : ''}</div>
        </div>
      </div>

      <div class="section-title">what needs attention</div>
      ${problems.length ? `<div class="issues">${problems.map(issueRow).join('')}</div>`
        : '<div class="card empty">Nothing flagged. The detectors run Monday morning.</div>'}

      ${d.money_pages && d.money_pages.length ? `
      <div class="section-title">pages that earn</div>
      <div class="card scroll">
        <table class="grid">
          <thead><tr><th>page</th><th>clicks</th><th>change</th><th>position</th><th>won</th><th>per click</th></tr></thead>
          <tbody>${d.money_pages.slice(0, 20).map((p) => `
            <tr>
              <td>${state.site === 'all' ? `<span class="site-pill"><i style="background:${siteColor(p.site)}"></i></span>` : ''}${esc(p.path)}</td>
              <td class="num">${p.clicks.toLocaleString()}</td>
              <td class="num">${pctChange(p.change)}</td>
              <td class="num">${p.position != null ? p.position : '—'}</td>
              <td class="num">${p.won_cents ? fmt$(p.won_cents) : '—'}</td>
              <td class="num">${p.epc_cents ? fmt$(p.epc_cents) : '—'}</td>
            </tr>`).join('')}</tbody>
        </table>
      </div>` : ''}

      ${opps.length ? `
      <div class="section-title">worth doing next</div>
      <div class="issues">${opps.slice(0, 15).map(issueRow).join('')}</div>` : ''}`;

    $('#p-days').onchange = (e) => { state.perfDays = +e.target.value; renderPerformance(); };
    $('#main').querySelectorAll('.issue [data-act]').forEach((b) => {
      b.onclick = async () => {
        const id = b.closest('.issue').dataset.id;
        try {
          await api('/api/perf', { id, action: b.dataset.act });
          toast(b.dataset.act === 'resolve' ? 'Resolved.' : 'Acknowledged.');
          renderPerformance();
        } catch (e) { toast(esc(e.message)); }
      };
    });
  }

  // ---------------------------------------------------------------- leads
  async function loadLeads() {
    const p = new URLSearchParams();
    if (state.site !== 'all') p.set('site', state.site);
    if (state.filters.status) p.set('status', state.filters.status);
    const data = await api('/api/leads?' + p);
    state.leads = data.leads;
    state.lastSeen = data.serverTime; localStorage.setItem('ll_lastseen', data.serverTime);
    state.unread = 0; updateBadge();
    renderTabs();
  }

  const sourceOf = (l) => l.utm_source
    ? [l.utm_source, l.utm_medium].filter(Boolean).join(' / ')
    : (l.referrer ? l.referrer.replace(/^https?:\/\//, '').split('/')[0] : 'direct');

  async function renderLeads() {
    $('#main').innerHTML = `
      <div class="filters">
        <input type="search" id="f-q" placeholder="search name, email, phone, campaign…" value="${esc(state.filters.q)}">
        <select id="f-status">
          <option value="">every status</option>
          ${PIPELINE.map((s) => `<option value="${s}" ${state.filters.status === s ? 'selected' : ''}>${s}</option>`).join('')}
        </select>
        <select id="f-assignee">
          <option value="">anyone</option>
          <option value="__unassigned" ${state.filters.assignee === '__unassigned' ? 'selected' : ''}>unassigned (triage)</option>
          ${state.users.map((u) => `<option value="${esc(u.email)}" ${state.filters.assignee === u.email ? 'selected' : ''}>${esc((u.name || u.email).toLowerCase())}</option>`).join('')}
        </select>
        <span class="muted" id="lead-count" style="font-size:13px"></span>
        <span style="flex:1"></span>
        <button class="btn ghost sm-btn" id="refresh">refresh</button>
      </div>
      <div class="card" style="padding:6px 8px"><table class="grid" id="lead-table"><tbody><tr><td class="empty">loading…</td></tr></tbody></table></div>`;
    $('#f-q').oninput = debounce(() => { state.filters.q = $('#f-q').value; renderLeadRows(); }, 250);
    $('#f-status').onchange = () => { state.filters.status = $('#f-status').value; loadLeads().then(renderLeadRows).catch(() => {}); };
    $('#f-assignee').onchange = () => { state.filters.assignee = $('#f-assignee').value; renderLeadRows(); };
    $('#refresh').onclick = () => loadLeads().then(renderLeadRows).catch(() => {});
    try { await loadLeads(); renderLeadRows(); } catch (e) { const tb = $('#lead-table tbody'); if (tb) tb.innerHTML = `<tr><td class="empty">${esc(e.message)}</td></tr>`; }
  }

  function renderLeadRows() {
    if (state.panel !== 'leads' || !$('#lead-table')) return;
    const needle = state.filters.q.toLowerCase();
    let rows = state.leads.filter((l) => !needle || [l.name, l.email, l.phone, l.message, l.utm_campaign, l.service_line].some((v) => v && String(v).toLowerCase().includes(needle)));
    if (state.filters.assignee === '__unassigned') rows = rows.filter((l) => !l.assignee_email);
    else if (state.filters.assignee) rows = rows.filter((l) => l.assignee_email === state.filters.assignee);
    $('#lead-count').textContent = rows.length + ' lead' + (rows.length === 1 ? '' : 's');
    $('#lead-table').innerHTML = `
      <thead><tr><th>lead</th><th>site</th><th>service</th><th>source</th><th>status</th><th>owner</th><th>came in</th></tr></thead>
      <tbody>${rows.length ? rows.map((l, i) => `
        <tr class="rowlink" data-i="${i}">
          <td><div class="lead-name">${esc(l.name || l.email || '—')}</div><div class="lead-sub">${esc(l.email || '')}${l.phone ? ' · ' + esc(l.phone) : ''}</div></td>
          <td><span class="site-pill"><i style="background:${siteColor(l.site)}"></i>${esc(l.site)}</span></td>
          <td style="font-size:13px">${esc(l.service_line || '—')}${l.form ? `<div class="lead-sub">${esc(l.form)}</div>` : ''}</td>
          <td style="font-size:13px">${esc(sourceOf(l))}${l.utm_campaign ? `<div class="lead-sub">${esc(l.utm_campaign)}</div>` : ''}</td>
          <td><span class="chip ${STATUS_CHIP[l.status] || 'new'}">${esc(l.status)}</span></td>
          <td class="assignee ${l.assignee_email ? '' : 'none'}">${esc(l.assignee_name || l.assignee_email || 'triage')}</td>
          <td class="lead-sub" title="${esc(l.created_at)}">${timeAgo(l.created_at)}</td>
        </tr>`).join('') : '<tr><td colspan="7" class="empty">no leads match</td></tr>'}
      </tbody>`;
    $('#lead-table').querySelectorAll('tr.rowlink').forEach((tr) => tr.onclick = () => openLead(rows[+tr.dataset.i]));
  }

  // ---------------------------------------------------------------- lead drawer
  async function openLead(lead) {
    const drawer = $('#drawer'); const veil = $('#drawer-veil');
    drawer.hidden = false; veil.hidden = false;
    veil.onclick = closeDrawer;
    drawer.innerHTML = '<p class="empty">loading…</p>';
    let d;
    try { d = await api(`/api/leads?id=${encodeURIComponent(lead.id)}`); }
    catch (e) { drawer.innerHTML = `<p class="empty">${esc(e.message)}</p>`; return; }
    const l = d.lead;

    const attribution = [
      ['page', l.page_url], ['referrer', l.referrer],
      ['utm source', l.utm_source], ['utm medium', l.utm_medium], ['utm campaign', l.utm_campaign],
      ['utm term', l.utm_term], ['utm content', l.utm_content],
    ].filter(([, v]) => v);
    const details = Object.entries(l.details || {}).filter(([, v]) => v != null && v !== '');

    drawer.innerHTML = `
      <button class="d-close" id="d-close">✕</button>
      <h2>${esc(l.name || l.email || 'lead')}</h2>
      <div class="d-meta"><span class="site-pill"><i style="background:${siteColor(l.site)}"></i>${esc(l.site)}</span>
        ${l.service_line ? ` · ${esc(l.service_line)}` : ''} · came in ${timeAgo(l.created_at)}
        ${l.value_cents ? ` · <b>${fmt$(l.value_cents)}</b>` : ''}</div>

      <div class="d-actions">
        <button class="btn blue sm-btn" id="d-take">i’ll take it</button>
        <select id="d-assign" class="btn ghost sm-btn" style="appearance:auto">
          <option value="">assign to…</option>
          ${state.users.map((u) => `<option value="${esc(u.email)}" data-name="${esc(u.name)}">${esc((u.name || u.email).toLowerCase())}</option>`).join('')}
        </select>
        <button class="btn ghost sm-btn" id="d-value">set value</button>
        <span class="assignee" style="align-self:center">${l.assignee_name ? 'with ' + esc(l.assignee_name.toLowerCase()) : 'unassigned'}</span>
      </div>

      <div class="pipeline" id="d-pipeline">
        ${PIPELINE.map((s) => `<button data-s="${s}" class="${s === l.status ? 'on' : ''}">${s}</button>`).join('')}
      </div>

      <div class="section-title">submission</div>
      <dl class="kv">
        ${[['name', l.name], ['email', l.email], ['phone', l.phone], ['form', l.form], ['message', l.message]]
          .filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}
        ${details.map(([k, v]) => `<dt>${esc(k.replace(/_/g, ' '))}</dt><dd>${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</dd>`).join('')}
      </dl>

      ${attribution.length ? `<div class="section-title">where it came from</div>
      <dl class="kv">${attribution.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>` : ''}

      ${d.journey.length ? `<div class="section-title">visitor journey (${d.journey.length} events)</div>
      <ul class="timeline">${d.journey.slice(-40).map((e) => `
        <li>${esc(e.type)}${e.path ? ' · ' + esc(e.path) : ''}${e.detail ? ` <span class="muted" style="font-size:12px">${esc(JSON.stringify(e.detail))}</span>` : ''}
        <div class="tl-time">${timeAgo(e.created_at)}</div></li>`).join('')}</ul>` : ''}

      <div class="section-title">activity</div>
      <ul class="timeline" id="d-timeline">${timelineHtml(d.events)}</ul>
      <div class="notebox"><input id="d-note" placeholder="add a note for the team…"><button class="btn primary sm-btn" id="d-note-go">note</button></div>`;

    $('#d-close').onclick = closeDrawer;
    const act = async (body, msg) => {
      try { await api('/api/lead-action', { id: l.id, ...body }); toast(msg); openLead(l); if (state.panel === 'leads') loadLeads().then(renderLeadRows); }
      catch (e) { toast(esc(e.message)); }
    };
    $('#d-take').onclick = () => act({ action: 'take' }, 'it’s yours');
    $('#d-assign').onchange = (e) => { const o = e.target.selectedOptions[0]; if (o.value) act({ action: 'assign', assignee: o.value, name: o.dataset.name }, 'assigned to ' + o.dataset.name.toLowerCase()); };
    $('#d-value').onclick = () => {
      const v = prompt('estimated / actual value in dollars:', l.value_cents ? String(l.value_cents / 100) : '');
      if (v == null) return;
      const dollars = Number(String(v).replace(/[^0-9.]/g, ''));
      if (!Number.isFinite(dollars)) return toast('enter a number');
      act({ action: 'value', value_cents: Math.round(dollars * 100) }, 'value saved');
    };
    $('#d-pipeline').querySelectorAll('button').forEach((b) => b.onclick = () => act({ action: 'status', status: b.dataset.s }, 'moved to ' + b.dataset.s));
    $('#d-note-go').onclick = () => { const n = $('#d-note').value.trim(); if (n) act({ action: 'note', note: n }, 'noted'); };
  }
  const timelineHtml = (events) => (events && events.length
    ? events.map((e) => `<li>${esc(e.detail || e.event)}<div class="tl-time">${esc(e.actor_name || e.actor_email)} · ${timeAgo(e.created_at)}</div></li>`).join('')
    : '<li>no activity yet<div class="tl-time">actions and notes land here</div></li>');
  function closeDrawer() { $('#drawer').hidden = true; $('#drawer-veil').hidden = true; history.replaceState(null, '', location.pathname); }

  // ---------------------------------------------------------------- notifications
  async function pollNew() {
    if (!state.token) return;
    try {
      const data = await api('/api/leads?since=' + encodeURIComponent(state.lastSeen));
      if (data.count > 0) {
        state.unread += data.count; updateBadge();
        const first = data.latest[0];
        toast(`<b>new lead</b> - ${esc(first.name || 'someone')} · ${esc(first.site)}${data.count > 1 ? ` (+${data.count - 1} more)` : ''}`, 8000);
        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification('new lead - ' + (first.site || ''), { body: `${first.name || ''} · ${first.service_line || ''}` });
        }
        state.lastSeen = new Date().toISOString(); localStorage.setItem('ll_lastseen', state.lastSeen);
        if (state.panel === 'leads') loadLeads().then(renderLeadRows).catch(() => {});
      }
    } catch { /* transient */ }
  }
  function updateBadge() {
    const b = $('#bell-badge');
    b.hidden = !state.unread; b.textContent = state.unread > 9 ? '9+' : state.unread;
  }

  // ---------------------------------------------------------------- stats
  async function renderStats() {
    $('#main').innerHTML = '<p class="empty">loading…</p>';
    let data;
    try { data = await api('/api/stats?days=' + state.statsDays); }
    catch (e) { $('#main').innerHTML = `<div class="card empty">${esc(e.message)}</div>`; return; }
    const s = data.stats;
    const list = (pairs, labelFn) => pairs.length
      ? `<table class="grid"><tbody>${pairs.slice(0, 8).map(([k, n]) => `<tr><td>${labelFn ? labelFn(k) : esc(k)}</td><td style="text-align:right"><b>${n}</b></td></tr>`).join('')}</tbody></table>`
      : '<p class="empty">nothing yet</p>';

    $('#main').innerHTML = `
      <div class="filters">
        <select id="s-days">${[7, 30, 90, 365].map((d) => `<option value="${d}" ${state.statsDays === d ? 'selected' : ''}>last ${d} days</option>`).join('')}</select>
      </div>
      <div class="tiles">
        <div class="tile"><div class="t-label">leads in</div><div class="t-value">${s.total}</div><div class="t-sub">last ${s.days} days</div></div>
        <div class="tile"><div class="t-label">in triage</div><div class="t-value">${s.unassigned}</div><div class="t-sub">unassigned &amp; open</div></div>
        <div class="tile"><div class="t-label">won</div><div class="t-value">${s.wonCount}</div><div class="t-sub">${s.lostCount} lost${s.conversion != null ? ' · ' + s.conversion + '% conversion' : ''}</div></div>
        <div class="tile"><div class="t-label">won value</div><div class="t-value">${fmt$(s.wonValueCents)}</div><div class="t-sub">where a value was set</div></div>
      </div>
      <div class="tiles" style="grid-template-columns:repeat(auto-fit,minmax(260px,1fr))">
        <div class="card"><div class="section-title" style="margin-top:0">by site</div>${list(s.bySite, (k) => `<span class="site-pill"><i style="background:${siteColor(k)}"></i>${esc(k)}</span>`)}</div>
        <div class="card"><div class="section-title" style="margin-top:0">by service line</div>${list(s.byService)}</div>
        <div class="card"><div class="section-title" style="margin-top:0">by source</div>${list(s.bySource)}</div>
        <div class="card"><div class="section-title" style="margin-top:0">by campaign</div>${list(s.byCampaign)}</div>
        <div class="card"><div class="section-title" style="margin-top:0">by owner</div>${list(s.byOwner)}</div>
        <div class="card"><div class="section-title" style="margin-top:0">by status</div>${list(s.byStatus, (k) => `<span class="chip ${STATUS_CHIP[k] || 'new'}">${esc(k)}</span>`)}</div>
      </div>
      ${data.os ? `<div class="section-title">online services (read-only)</div>
      <div class="card" style="font-size:13px"><pre style="margin:0;white-space:pre-wrap;font:12px/1.5 ui-monospace,monospace">${esc(JSON.stringify(data.os, null, 2)).slice(0, 3000)}</pre></div>` : ''}`;
    $('#s-days').onchange = (e) => { state.statsDays = +e.target.value; renderStats(); };
  }

  // ---------------------------------------------------------------- routing
  async function renderRouting() {
    $('#main').innerHTML = '<p class="empty">loading…</p>';
    let rules;
    try { rules = (await api('/api/routing')).rules; }
    catch (e) { $('#main').innerHTML = `<div class="card empty">${esc(e.message)}</div>`; return; }
    const admin = state.user.role === 'admin';

    $('#main').innerHTML = `
      <div class="filters">
        <p class="muted" style="font-size:13px;margin:0">First active rule from the top whose site + form match wins. Blank site/form = matches anything. A rule sets the service line, the owner, or both - leads matching no rule land in triage.</p>
        <span style="flex:1"></span>
        ${admin ? '<button class="btn blue sm-btn" id="r-add">add rule</button>' : ''}
      </div>
      <div class="card" style="padding:6px 8px"><table class="grid">
        <thead><tr><th>#</th><th>site</th><th>form</th><th>→ service line</th><th>→ owner</th><th>active</th>${admin ? '<th></th>' : ''}</tr></thead>
        <tbody>${rules.length ? rules.map((r) => `
          <tr>
            <td class="muted">${r.position}</td>
            <td>${r.site ? `<span class="site-pill"><i style="background:${siteColor(r.site)}"></i>${esc(r.site)}</span>` : '<span class="muted">any</span>'}</td>
            <td>${esc(r.form || '') || '<span class="muted">any</span>'}</td>
            <td><b>${esc(r.service_line || '—')}</b></td>
            <td>${r.assignee_email ? esc(r.assignee_name || r.assignee_email) : '<span class="assignee none">triage</span>'}</td>
            <td>${r.active ? '<span class="chip cleared">on</span>' : '<span class="chip dead">off</span>'}</td>
            ${admin ? `<td><button class="btn ghost sm-btn" data-edit="${r.id}">edit</button> <button class="btn ghost sm-btn" data-del="${r.id}" style="color:var(--serious)">delete</button></td>` : ''}
          </tr>`).join('') : `<tr><td colspan="7" class="empty">no rules yet${admin ? ' - add the first one' : ''}</td></tr>`}
        </tbody></table></div>`;

    if (!admin) return;
    const ruleModal = (r) => {
      openModal(`
        <h3>${r ? 'edit rule' : 'add rule'}</h3>
        <label>position (lower = checked first)<input id="rm-pos" type="number" value="${r ? r.position : 100}"></label>
        <label>site (blank = any)<input id="rm-site" placeholder="linkadvisors" value="${esc(r && r.site || '')}"></label>
        <label>form (blank = any)<input id="rm-form" placeholder="contact" value="${esc(r && r.form || '')}"></label>
        <label>service line<input id="rm-line" placeholder="advisors" value="${esc(r && r.service_line || '')}"></label>
        <label>owner<select id="rm-owner" style="display:block;width:100%;margin-top:5px;padding:11px 14px;border:1.5px solid var(--line);border-radius:12px;background:var(--bg)">
          <option value="">no owner - triage</option>
          ${state.users.map((u) => `<option value="${esc(u.email)}" data-name="${esc(u.name)}" ${r && r.assignee_email === u.email ? 'selected' : ''}>${esc((u.name || u.email).toLowerCase())}</option>`).join('')}
        </select></label>
        <label style="display:flex;align-items:center;gap:8px"><input id="rm-active" type="checkbox" style="width:auto" ${!r || r.active ? 'checked' : ''}> active</label>
        <p class="err" id="rm-err" hidden></p>
        <button class="btn primary" id="rm-go" style="width:100%">save rule</button>`);
      $('#rm-go').onclick = async () => {
        const o = $('#rm-owner').selectedOptions[0];
        try {
          await api('/api/routing', { action: 'save', rule: {
            id: r && r.id, position: +$('#rm-pos').value,
            site: $('#rm-site').value.trim(), form: $('#rm-form').value.trim(),
            service_line: $('#rm-line').value.trim(),
            assignee_email: o.value, assignee_name: o.value ? o.dataset.name : '',
            active: $('#rm-active').checked,
          } });
          closeModal(); toast('rule saved'); renderRouting();
        } catch (e) { const el = $('#rm-err'); el.textContent = e.message; el.hidden = false; }
      };
    };
    $('#r-add').onclick = () => ruleModal(null);
    $('#main').querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => ruleModal(rules.find((r) => String(r.id) === b.dataset.edit)));
    $('#main').querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
      if (!confirm('Delete this routing rule?')) return;
      try { await api('/api/routing', { action: 'delete', id: +b.dataset.del }); toast('rule deleted'); renderRouting(); }
      catch (e) { toast(esc(e.message)); }
    });
  }

  // ---------------------------------------------------------------- team
  async function renderTeam() {
    $('#main').innerHTML = '<p class="empty">loading…</p>';
    try { state.users = await api('/api/auth', { action: 'users' }); }
    catch (e) { $('#main').innerHTML = `<div class="card empty">${esc(e.message)}</div>`; return; }
    const admin = state.user.role === 'admin';

    const memberRow = (u) => {
      const self = u.email === state.user.email;
      const status = u.pending
        ? '<span class="chip in_progress">invited - not set up yet</span>'
        : (u.lastLogin ? `<span class="chip cleared">active</span> <span class="lead-sub">last seen ${timeAgo(u.lastLogin)}</span>` : '<span class="chip new">never logged in</span>');
      const access = admin && !self
        ? `<select data-role-for="${esc(u.email)}" class="btn ghost sm-btn" style="appearance:auto">
             <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>admin</option>
             <option value="team" ${u.role === 'team' ? 'selected' : ''}>team</option></select>`
        : `<span class="chip ${u.role === 'admin' ? 'lodged' : 'new'}">${u.role}</span>${self ? ' <span class="lead-sub">(you)</span>' : ''}`;
      const actions = admin && !self
        ? `${u.pending ? `<button class="btn ghost sm-btn" data-resend="${esc(u.email)}">re-send invite</button> ` : ''}<button class="btn ghost sm-btn" data-remove="${esc(u.email)}" style="color:var(--serious)">remove</button>`
        : '';
      return `<tr><td><div class="lead-name" style="cursor:pointer;color:var(--accent)" data-member-leads="${esc(u.email)}" title="see their leads">${esc((u.name || '').toLowerCase())}</div><div class="lead-sub">${esc(u.email)}</div></td>
        <td>${access}</td><td>${status}</td><td>${actions}</td></tr>`;
    };

    $('#main').innerHTML = `
      <div class="filters"><span style="flex:1"></span>
        ${admin ? '<button class="btn blue sm-btn" id="t-invite">invite someone</button>' : ''}</div>
      <div class="section-title" style="margin-top:4px">members</div>
      <div class="card" style="padding:6px 8px"><table class="grid">
        <thead><tr><th>person</th><th>access</th><th>status</th><th></th></tr></thead>
        <tbody>${state.users.map(memberRow).join('')}</tbody></table></div>`;

    $('#main').querySelectorAll('[data-member-leads]').forEach((el) => el.onclick = () => {
      state.filters.assignee = el.dataset.memberLeads; state.filters.status = '';
      show('leads');
    });
    $('#main').querySelectorAll('[data-role-for]').forEach((sel) => sel.onchange = async () => {
      try { await api('/api/auth', { action: 'set-role', email: sel.dataset.roleFor, role: sel.value }); toast(`${sel.dataset.roleFor} is now ${sel.value}`); }
      catch (e) { toast(esc(e.message)); renderTeam(); }
    });
    $('#main').querySelectorAll('[data-resend]').forEach((b) => b.onclick = async () => {
      try { await api('/api/auth', { action: 'invite', email: b.dataset.resend }); toast('invite re-sent to ' + b.dataset.resend); }
      catch (e) { toast(esc(e.message)); }
    });
    $('#main').querySelectorAll('[data-remove]').forEach((b) => b.onclick = async () => {
      if (!confirm(`Remove ${b.dataset.remove}'s access?`)) return;
      try { await api('/api/auth', { action: 'remove-user', email: b.dataset.remove }); toast('removed ' + b.dataset.remove); renderTeam(); }
      catch (e) { toast(esc(e.message)); }
    });
    const inviteBtn = $('#t-invite');
    if (inviteBtn) inviteBtn.onclick = () => {
      openModal(`
        <h3>invite someone</h3>
        <p class="muted" style="font-size:13px">They get an email with a set-password link and land straight in LINK Leads.</p>
        <label>name<input id="iv-name" placeholder="Mulu"></label>
        <label>email<input id="iv-email" type="email" placeholder="mulu@link.com.au"></label>
        <label>access<select id="iv-role" style="display:block;width:100%;margin-top:5px;padding:11px 14px;border:1.5px solid var(--line);border-radius:12px;background:var(--bg)">
          <option value="team">team - works leads</option>
          <option value="admin">admin - also edits routing &amp; members</option>
        </select></label>
        <p class="err" id="iv-err" hidden></p>
        <button class="btn primary" id="iv-go" style="width:100%">send invite</button>
      `);
      $('#iv-go').onclick = async () => {
        const err = $('#iv-err'); err.hidden = true;
        try {
          const r = await api('/api/auth', { action: 'add-user', email: $('#iv-email').value.trim(), name: $('#iv-name').value.trim(), role: $('#iv-role').value });
          if (r.invited) { closeModal(); toast(`invite emailed to ${r.created}`); }
          else {
            err.style.color = '';
            err.textContent = r.emailError
              ? `account created but the email failed (${r.emailError}) - temp password: ${r.tempPassword}`
              : `account created - temp password (share securely, shown once): ${r.tempPassword}`;
            err.hidden = false;
          }
          renderTeam();
        } catch (ex) { err.textContent = ex.message; err.hidden = false; }
      };
    };
  }

  // ---------------------------------------------------------------- modal helpers
  function openModal(html, dismissable = true) {
    $('#modal').innerHTML = html;
    $('#modal-veil').hidden = false;
    $('#modal-veil').onclick = dismissable ? (e) => { if (e.target === $('#modal-veil')) closeModal(); } : null;
  }
  function closeModal() { $('#modal-veil').hidden = true; }
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  // ---------------------------------------------------------------- boot
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#login-err');
    err.textContent = 'logging in…'; err.hidden = false; err.style.color = '#55555C';
    try { await login($('#login-email').value.trim(), $('#login-pass').value); err.hidden = true; }
    catch (ex) { err.textContent = ex.message; err.style.color = ''; err.hidden = false; }
  });
  $('#logout').onclick = logout;
  $('#forgot').onclick = async (e) => {
    e.preventDefault();
    const email = prompt('email on your account:');
    if (!email) return;
    await fetch('/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reset-request', email: email.trim() }) }).catch(() => {});
    toast('if that email has an account, a set-password link is on its way');
  };
  const inviteTok = new URLSearchParams(location.search).get('invite');
  if (inviteTok) {
    $('#login').hidden = false;
    $('#login-form').hidden = true; $('#invite-form').hidden = false;
    $('#invite-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#invite-err');
      err.textContent = 'saving…'; err.hidden = false; err.style.color = '#55555C';
      if ($('#invite-pass').value !== $('#invite-pass2').value) { err.textContent = 'passwords don’t match'; err.style.color = ''; return; }
      try {
        const r = await fetch('/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'accept-invite', token: inviteTok, password: $('#invite-pass').value }) });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'failed');
        state.token = data.token; localStorage.setItem('ll_token', data.token);
        state.user = data;
        history.replaceState(null, '', '/');
        $('#login-form').hidden = false; $('#invite-form').hidden = true;
        err.hidden = true;
        enterApp(false);
      } catch (ex) { err.textContent = ex.message; err.style.color = ''; err.hidden = false; }
    });
  }
  $('#bell').onclick = () => { state.unread = 0; updateBadge(); if (state.panel !== 'leads') show('leads'); else loadLeads().then(renderLeadRows); };
  $('#user-chip').onclick = () => changePasswordModal(false);

  if (state.token) {
    api('/api/auth', { action: 'me' }).then((me) => { state.user = me; enterApp(me.mustChange); })
      .catch(() => { $('#login').hidden = false; });
  } else $('#login').hidden = false;
})();
