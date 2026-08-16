// Performance sync - runs daily via Vercel cron (vercel.json).
//
// Two halves, and only the first needs anything external:
//   1. Search Console -> gsc_daily / gsc_pages / gsc_queries. No-ops cleanly
//      when GSC_CLIENT_EMAIL / GSC_PRIVATE_KEY are unset, so the panel ships
//      before the service account is wired up.
//   2. usage_events + leads -> funnel_weekly. No external dependency at all;
//      this is what makes the broken-form and ingest-silence detectors work
//      on day one.
//
// GSC lags ~2 days and revises late, so every run rewrites a trailing window
// by upsert rather than appending. Re-running the sync is always safe.

const { sbGet, sbWrite, requireAdmin } = require('./_lib/config');
const gsc = require('./_lib/gsc');

const DAY = 86400e3;
const WINDOW_DAYS = 5;                 // trailing GSC window; covers lag + revisions
const PAGE_ROWS = 1000;
const QUERY_ROWS = 500;
const EVENT_CAP = 50000;               // per-site weekly event pull; ample at these volumes

const SEARCH_HOST = /(^|\.)(google|bing|duckduckgo|yahoo|ecosia|brave|baidu|yandex)\./i;
const iso = (d) => d.toISOString().slice(0, 10);

// Monday of the week containing d. Weeks are the grain for anything a human
// acts on: nobody changes a page because of one Tuesday.
function monday(d) {
  const x = new Date(d);
  const off = (x.getUTCDay() + 6) % 7;
  x.setUTCDate(x.getUTCDate() - off);
  return iso(x);
}

function hostOf(url) {
  if (!url) return '';
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return String(url); }
}

const upsert = (table, rows) =>
  rows.length ? sbWrite(table, 'POST', rows, 'resolution=merge-duplicates') : null;

// A page filter is how one GSC domain property gets split back into brands:
// creative/marketing/books/wealth/culture all live under link.com.au, so
// without this they would all report the group's numbers.
const pageFilter = (site) => site.gsc_url_prefix
  ? [{ filters: [{ dimension: 'page', operator: 'contains', expression: site.gsc_url_prefix }] }]
  : undefined;

async function syncGsc(site, startDate, endDate, out) {
  if (!site.gsc_property) return;
  const base = {
    startDate, endDate,
    dimensionFilterGroups: pageFilter(site),
    dataState: 'all',
  };

  const daily = await gsc.query(site.gsc_property, { ...base, dimensions: ['date'], rowLimit: 100 });
  if (daily === null) return;          // not configured - nothing to report per site
  await upsert('gsc_daily', daily.map((r) => ({
    site: site.site, day: r.keys[0],
    clicks: Math.round(r.clicks || 0), impressions: Math.round(r.impressions || 0),
    position: r.position != null ? Number(r.position.toFixed(2)) : null,
  })));
  out.daily += daily.length;

  const pages = await gsc.query(site.gsc_property, {
    ...base, dimensions: ['date', 'page'], rowLimit: PAGE_ROWS,
  });
  await upsert('gsc_pages', (pages || []).map((r) => ({
    site: site.site, day: r.keys[0], page: String(r.keys[1]).slice(0, 500),
    clicks: Math.round(r.clicks || 0), impressions: Math.round(r.impressions || 0),
    position: r.position != null ? Number(r.position.toFixed(2)) : null,
  })));
  out.pages += (pages || []).length;

  // Queries weekly, not daily: query is the fat dimension and a single day of
  // it is noise. Stamped to the Monday of the window's end.
  const queries = await gsc.query(site.gsc_property, {
    ...base, dimensions: ['query', 'page'], rowLimit: QUERY_ROWS,
  });
  const week = monday(new Date(endDate));
  await upsert('gsc_queries', (queries || []).map((r) => ({
    site: site.site, week,
    query: String(r.keys[0]).slice(0, 300), page: String(r.keys[1] || '').slice(0, 500),
    clicks: Math.round(r.clicks || 0), impressions: Math.round(r.impressions || 0),
    position: r.position != null ? Number(r.position.toFixed(2)) : null,
  })));
  out.queries += (queries || []).length;
}

// usage_events + leads -> funnel_weekly, for the week containing `weekStart`.
async function rollupFunnel(site, weekStart, out) {
  const from = new Date(weekStart + 'T00:00:00Z');
  const to = new Date(from.getTime() + 7 * DAY);
  const range = `created_at=gte.${encodeURIComponent(from.toISOString())}&created_at=lt.${encodeURIComponent(to.toISOString())}`;

  const events = (await sbGet(
    `usage_events?site=eq.${encodeURIComponent(site.site)}&${range}` +
    `&type=in.(pageview,form_start,form_submit)&select=session_id,type,detail,created_at` +
    `&order=created_at.asc&limit=${EVENT_CAP}`
  )) || [];

  const sessions = new Set();
  const organic = new Set();
  const byForm = {};                   // form -> { starts, submits }
  const bump = (form, key) => {
    const f = byForm[form] || (byForm[form] = { starts: 0, submits: 0 });
    f[key]++;
  };
  for (const e of events) {
    if (e.session_id) sessions.add(e.session_id);
    if (e.type === 'pageview') {
      // First pageview of a session carries the referrer t.js saw. Later ones
      // are internal navigation, so only the first can classify the session.
      const ref = e.detail && e.detail.ref;
      if (ref && SEARCH_HOST.test(String(ref)) && e.session_id) organic.add(e.session_id);
    } else if (e.type === 'form_start') {
      bump((e.detail && e.detail.form) || '(unknown)', 'starts');
    } else if (e.type === 'form_submit') {
      bump((e.detail && e.detail.form) || '(unknown)', 'submits');
    }
  }

  const leads = (await sbGet(
    `leads?site=eq.${encodeURIComponent(site.site)}&${range}&select=form,utm_source,referrer&limit=5000`
  )) || [];
  // Organic = arrived from a search engine and carried no campaign tag. A
  // utm_source means somebody paid for or tagged the click, so it is not
  // organic no matter what the referrer says.
  const isOrganic = (l) => !l.utm_source && SEARCH_HOST.test(hostOf(l.referrer));

  const rows = [{
    site: site.site, week: weekStart, form: '(site)',
    sessions: sessions.size, organic_sessions: organic.size,
    starts: Object.values(byForm).reduce((n, f) => n + f.starts, 0),
    submits: Object.values(byForm).reduce((n, f) => n + f.submits, 0),
    leads: leads.length, organic_leads: leads.filter(isOrganic).length,
  }];
  for (const [form, f] of Object.entries(byForm)) {
    const formLeads = leads.filter((l) => l.form === form);
    rows.push({
      site: site.site, week: weekStart, form: form.slice(0, 120),
      sessions: 0, organic_sessions: 0,
      starts: f.starts, submits: f.submits,
      leads: formLeads.length, organic_leads: formLeads.filter(isOrganic).length,
    });
  }
  await upsert('funnel_weekly', rows);
  out.funnel += rows.length;
}

module.exports = async (req, res) => {
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (process.env.CRON_SECRET && auth !== process.env.CRON_SECRET) {
    if (!requireAdmin(req, res)) return;
  }
  try {
    const sites = (await sbGet('perf_sites?active=eq.true&select=*&order=position.asc')) || [];
    const now = Date.now();
    const endDate = iso(new Date(now - 2 * DAY));      // GSC has nothing fresher than ~2 days
    const startDate = iso(new Date(now - (WINDOW_DAYS + 2) * DAY));
    const out = { sites: sites.length, daily: 0, pages: 0, queries: 0, funnel: 0, gsc: gsc.isConfigured() };

    for (const site of sites) {
      // One bad property must not take the sweep down with it.
      try {
        if (out.gsc) await syncGsc(site, startDate, endDate, out);
      } catch (e) { console.error(`[perf-sync] gsc ${site.site}:`, e.message); }
      try {
        // This week and last: last week is still moving until it is over, and
        // the detectors compare against it.
        await rollupFunnel(site, monday(new Date(now)), out);
        await rollupFunnel(site, monday(new Date(now - 7 * DAY)), out);
      } catch (e) { console.error(`[perf-sync] funnel ${site.site}:`, e.message); }
    }

    return res.status(200).json({ ok: true, ...out });
  } catch (e) {
    console.error('perf-sync:', e);
    return res.status(500).json({ error: 'perf sync failed' });
  }
};
