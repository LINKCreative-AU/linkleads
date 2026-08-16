// Performance panel data. GET, Bearer auth. ?site=all|<site>&days=28
//
// One request fills the whole panel: tiles, sparkline series, the issue queue,
// the money-pages table and the striking-distance queue. The panel is read
// often and written rarely, so a single fat GET beats five chatty ones.
//
// POST with { id, action } acknowledges or resolves an issue - the queue is
// only worth having if closing a row is one click.

const { sbGet, sbWrite, requireUser } = require('./_lib/config');

const DAY = 86400e3;
const day = (t) => new Date(t).toISOString().slice(0, 10);

function normPath(u) {
  if (!u) return '';
  try { const p = new URL(u, 'https://x.invalid').pathname; return p.length > 1 ? p.replace(/\/$/, '') : '/'; }
  catch { return String(u).split('?')[0].replace(/\/$/, '') || '/'; }
}

// Sum a numeric field per day into a dense series, so the sparkline has no
// gaps where a day had no rows.
function series(rows, from, days, field) {
  const bag = {};
  for (const r of rows) bag[r.day] = (bag[r.day] || 0) + (r[field] || 0);
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = day(from + i * DAY);
    out.push({ d, v: bag[d] || 0 });
  }
  return out;
}

module.exports = async (req, res) => {
  const user = requireUser(req, res); if (!user) return;

  if (req.method === 'POST') {
    try {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      const id = String(body.id || '');
      const action = String(body.action || '');
      if (!id || !['acknowledge', 'resolve', 'reopen'].includes(action)) {
        return res.status(400).json({ error: 'need an id and a valid action' });
      }
      const status = action === 'acknowledge' ? 'acknowledged' : action === 'resolve' ? 'resolved' : 'open';
      await sbWrite(`perf_issues?id=eq.${encodeURIComponent(id)}`, 'PATCH', {
        status,
        resolved_at: status === 'resolved' ? new Date().toISOString() : null,
        resolved_by: status === 'resolved' ? user.email : null,
      });
      return res.status(200).json({ ok: true, status });
    } catch (e) {
      console.error('perf action:', e);
      return res.status(500).json({ error: 'could not update the issue' });
    }
  }

  try {
    const q = req.query || {};
    const site = q.site && q.site !== 'all' ? String(q.site) : null;
    const days = Math.min(parseInt(q.days || '28', 10) || 28, 180);
    const from = Date.now() - days * DAY;
    const fromDay = day(from);
    const prevDay = day(from - days * DAY);
    const siteFilter = site ? `&site=eq.${encodeURIComponent(site)}` : '';

    const [sites, daily, pages, issues, funnel, wonLeads] = await Promise.all([
      sbGet('perf_sites?active=eq.true&select=site,label,owner_email,gsc_property&order=position.asc'),
      sbGet(`gsc_daily?day=gte.${prevDay}${siteFilter}&select=site,day,clicks,impressions,position&limit=20000`),
      sbGet(`gsc_pages?day=gte.${prevDay}${siteFilter}&select=site,day,page,clicks,impressions,position&limit=100000`),
      sbGet(`perf_issues?status=in.(open,acknowledged)${siteFilter}&select=*&order=severity.desc&limit=300`),
      sbGet(`funnel_weekly?week=gte.${day(Date.now() - 84 * DAY)}${siteFilter}&select=*&limit=20000`),
      sbGet(`leads?status=eq.won&created_at=gte.${new Date(Date.now() - 90 * DAY).toISOString()}${siteFilter}&select=site,value_cents,details,page_url&limit=5000`),
    ]);

    const inWindow = (r) => r.day >= fromDay;
    const cur = (daily || []).filter(inWindow);
    const prev = (daily || []).filter((r) => !inWindow(r));

    const sum = (rows, f) => rows.reduce((n, r) => n + (r[f] || 0), 0);
    const delta = (a, b) => (b ? (a - b) / b : null);

    // ---- money. Rolling 90d and labelled as such on the panel: at
    // professional-services deal volume anything shorter wobbles weekly and
    // stops being believed.
    const wonByPath = {};
    let wonValue = 0, wonCount = 0, wonWithValue = 0;
    for (const l of (wonLeads || [])) {
      wonCount++;
      if (l.value_cents) wonWithValue++;
      wonValue += l.value_cents || 0;
      const key = `${l.site}|${normPath((l.details && l.details.landing) || l.page_url)}`;
      wonByPath[key] = (wonByPath[key] || 0) + (l.value_cents || 0);
    }

    // ---- funnel, from the last complete week
    const weeks = [...new Set((funnel || []).map((f) => f.week))].sort();
    const lastWeek = weeks[weeks.length - 2] || weeks[weeks.length - 1] || null;
    const siteRows = (funnel || []).filter((f) => f.form === '(site)');
    const wk = siteRows.filter((f) => f.week === lastWeek);

    // ---- money pages: clicks joined to won revenue, which is the table
    // nobody outside this building can build.
    const byPath = {};
    for (const p of (pages || []).filter(inWindow)) {
      const path = normPath(p.page);
      const k = `${p.site}|${path}`;
      const e = byPath[k] || (byPath[k] = { site: p.site, path, clicks: 0, impressions: 0, pos: [] });
      e.clicks += p.clicks; e.impressions += p.impressions;
      if (p.position != null) e.pos.push(Number(p.position));
    }
    const prevByPath = {};
    for (const p of (pages || []).filter((r) => !inWindow(r))) {
      const k = `${p.site}|${normPath(p.page)}`;
      prevByPath[k] = (prevByPath[k] || 0) + p.clicks;
    }
    const moneyPages = Object.entries(byPath).map(([k, e]) => ({
      site: e.site, path: e.path,
      clicks: e.clicks, impressions: e.impressions,
      position: e.pos.length ? Number((e.pos.reduce((a, b) => a + b, 0) / e.pos.length).toFixed(1)) : null,
      clicks_prev: prevByPath[k] || 0,
      change: delta(e.clicks, prevByPath[k] || 0),
      won_cents: wonByPath[k] || 0,
      epc_cents: e.clicks >= 10 ? Math.round((wonByPath[k] || 0) / e.clicks) : null,
    })).sort((a, b) => (b.won_cents - a.won_cents) || (b.clicks - a.clicks)).slice(0, 40);

    // Problems and opportunities are counted apart everywhere: a page that is
    // decaying and a keyword that could rank higher are not the same kind of
    // row, and one tile covering both would never move.
    const openIssues = (issues || []).filter((i) => i.status === 'open');
    const problems = openIssues.filter((i) => i.kind !== 'striking_distance');
    const opportunities = openIssues.filter((i) => i.kind === 'striking_distance');
    return res.status(200).json({
      site: site || 'all',
      days,
      configured: Boolean((sites || []).some((s) => s.gsc_property)),
      sites: sites || [],
      tiles: {
        clicks: sum(cur, 'clicks'),
        clicks_change: delta(sum(cur, 'clicks'), sum(prev, 'clicks')),
        impressions: sum(cur, 'impressions'),
        leads: wk.reduce((n, f) => n + f.leads, 0),
        organic_leads: wk.reduce((n, f) => n + f.organic_leads, 0),
        won_value_cents: wonValue,
        won_count: wonCount,
        // Surfaced on purpose: every money number below depends on owners
        // setting a value on won leads, so the panel shows how well that is
        // being done rather than quietly averaging over the gaps.
        value_coverage: wonCount ? wonWithValue / wonCount : null,
        open_issues: problems.length,
        at_risk_cents: problems.reduce((n, i) => n + (i.value_cents_at_risk || 0), 0),
        opportunities: opportunities.length,
        on_table_cents: opportunities.reduce((n, i) => n + (i.value_cents_at_risk || 0), 0),
        week: lastWeek,
      },
      series: {
        clicks: series(cur, from, days, 'clicks'),
        impressions: series(cur, from, days, 'impressions'),
      },
      issues: issues || [],
      money_pages: moneyPages,
      funnel: siteRows.slice(-40),
      forms: (funnel || []).filter((f) => f.week === lastWeek && f.form !== '(site)'),
    });
  } catch (e) {
    console.error('perf:', e);
    return res.status(500).json({ error: 'could not load the performance panel' });
  }
};
