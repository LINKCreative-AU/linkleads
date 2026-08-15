// Performance detectors - runs weekly via Vercel cron (vercel.json), Monday
// morning, and posts the digest that makes anyone open the panel.
//
// The design rule: an issue is a row with state, not a chart. Detectors upsert
// on (site, kind, subject) so a problem that persists keeps its first_seen and
// its history; one that stops being detected auto-resolves. Every row carries
// a headline written from its own numbers - that is deliberately where an LLM
// would otherwise sit, and a template reads the same way every week.
//
// The other design rule: price the leak. "Clicks to /smsf-setup fell 34%" is
// wallpaper. "...and that page earned $18k of won work at $41 a click" is a
// Monday morning action. Nobody outside this building can compute the second
// sentence, because nobody else has search data and closed revenue in one
// database. That join is the whole point of putting this here.

const { sbGet, sbWrite, requireAdmin, LEADS_URL } = require('./_lib/config');
const { slack } = require('./_lib/notify');
const crawl = require('./_lib/crawl');

const DAY = 86400e3;
const money = (cents) => `$${Math.round((cents || 0) / 100).toLocaleString()}`;
const pct = (n) => `${Math.round(n * 100)}%`;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// Paths, not URLs: GSC reports absolute URLs, leads report the landing path
// t.js captured. Both normalise to the same key so the money can be joined on.
function normPath(u) {
  if (!u) return '';
  try { const p = new URL(u, 'https://x.invalid').pathname; return p.length > 1 ? p.replace(/\/$/, '') : '/'; }
  catch { return String(u).split('?')[0].replace(/\/$/, '') || '/'; }
}
const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

module.exports = async (req, res) => {
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (process.env.CRON_SECRET && auth !== process.env.CRON_SECRET) {
    if (!requireAdmin(req, res)) return;
  }
  try {
    const now = Date.now();
    const sites = (await sbGet('perf_sites?active=eq.true&select=*&order=position.asc')) || [];
    const since56 = new Date(now - 56 * DAY).toISOString().slice(0, 10);
    const since90 = new Date(now - 90 * DAY).toISOString();
    const since10w = new Date(now - 70 * DAY).toISOString().slice(0, 10);

    const [pages, queries, funnel, wonLeads, ranks, audits, lostLinks] = await Promise.all([
      sbGet(`gsc_pages?day=gte.${since56}&select=site,day,page,clicks,impressions,position&limit=100000`),
      sbGet(`gsc_queries?week=gte.${since10w}&select=site,week,query,page,clicks,impressions,position&limit=50000`),
      sbGet(`funnel_weekly?week=gte.${since10w}&select=*&limit=20000`),
      sbGet(`leads?status=eq.won&created_at=gte.${since90}&select=site,value_cents,details,page_url&limit=5000`),
      sbGet(`serp_ranks?day=gte.${new Date(now - 21 * DAY).toISOString().slice(0, 10)}&select=site,keyword_id,day,position,url,competitors&limit=20000`),
      sbGet('audit_pages?select=site,url,score,issues,checked_at&limit=5000'),
      sbGet(`ahrefs_refdomains?lost=eq.true&last_seen=gte.${new Date(now - 45 * DAY).toISOString().slice(0, 10)}&select=site,domain,dr,first_seen,last_seen&order=dr.desc&limit=500`),
    ]);
    const keywords = (ranks || []).length
      ? (await sbGet('serp_keywords?select=id,site,keyword,location&limit=5000')) || []
      : [];
    const kwById = Object.fromEntries(keywords.map((k) => [k.id, k]));

    const found = [];                  // every issue detected this run
    const add = (o) => found.push(o);

    // ---------------------------------------------------------- money layer
    // Earnings per organic click, per page, rolling 90d. Deliberately computed
    // at page grain, not keyword: professional-services deal volume is far too
    // low for keyword-level revenue to be anything but noise.
    const wonByPath = {};
    for (const l of (wonLeads || [])) {
      const landing = (l.details && l.details.landing) || l.page_url;
      const key = `${l.site}|${normPath(landing)}`;
      wonByPath[key] = (wonByPath[key] || 0) + (l.value_cents || 0);
    }
    const clicks90 = {};
    const cutoff90 = new Date(now - 90 * DAY).toISOString().slice(0, 10);
    for (const p of (pages || [])) {
      if (p.day < cutoff90) continue;
      const key = `${p.site}|${normPath(p.page)}`;
      clicks90[key] = (clicks90[key] || 0) + p.clicks;
    }
    // cents per click
    const epc = (site, path) => {
      const key = `${site}|${path}`;
      const c = clicks90[key] || 0;
      return c >= 10 ? (wonByPath[key] || 0) / c : 0;
    };

    // Our own CTR-by-position curve, from our own queries. A generic curve off
    // a blog would misprice every opportunity below; these are LINK's real
    // click-through rates at each position.
    const bins = {};
    for (const q of (queries || [])) {
      const pos = Math.round(Number(q.position) || 0);
      if (pos < 1 || pos > 20 || !q.impressions) continue;
      const b = bins[pos] || (bins[pos] = { c: 0, i: 0 });
      b.c += q.clicks; b.i += q.impressions;
    }
    const ctrAt = (pos) => {
      const p = clamp(Math.round(pos), 1, 20);
      for (let d = 0; d <= 19; d++) {           // nearest populated bin
        for (const cand of [p - d, p + d]) {
          const b = bins[cand];
          if (b && b.i >= 50) return b.c / b.i;
        }
      }
      // Fallback only when we have almost no data yet.
      return [0.28, 0.15, 0.10, 0.07, 0.05, 0.04, 0.03, 0.025, 0.02, 0.018][p - 1] || 0.01;
    };

    // ---------------------------------------------------------- per site
    for (const s of sites) {
      const site = s.site;
      const fw = (funnel || []).filter((f) => f.site === site);
      const weeks = [...new Set(fw.map((f) => f.week))].sort();
      const lastWeek = weeks[weeks.length - 2] || weeks[weeks.length - 1];  // last COMPLETE week
      if (!lastWeek) continue;
      const prior = weeks.filter((w) => w < lastWeek);

      // ---- 1. broken form. The highest-value detector on the panel and it
      // needs no external API: a form that takes starts and returns no submits
      // is losing real enquiries right now, and it is invisible today because
      // a client-side failure never sends the backup email either.
      for (const row of fw.filter((f) => f.week === lastWeek && f.form !== '(site)')) {
        if (row.starts < 8) continue;                   // too few to be sure
        const hist = fw.filter((f) => f.form === row.form && prior.includes(f.week) && f.starts >= 3)
          .map((f) => f.submits / f.starts);
        const rate = row.submits / row.starts;
        const base = median(hist);
        const dead = row.submits === 0;
        if (!dead && !(hist.length >= 3 && base > 0.05 && rate < base * 0.5)) continue;
        add({
          site, kind: 'form_break', subject: row.form,
          severity: dead ? 100 : clamp(Math.round(70 * (1 - rate / base)), 40, 95),
          value_cents_at_risk: null,
          headline: dead
            ? `${row.form}: ${row.starts} people started this form last week and none of them submitted.`
            : `${row.form}: ${pct(rate)} of starts submitted last week, against a normal ${pct(base)}.`,
          evidence: { week: lastWeek, starts: row.starts, submits: row.submits, normal_rate: base },
        });
      }

      // ---- 2. ingest silence. A doorbell for the doorbell: a site that
      // reliably produces leads and suddenly produces none has broken
      // somewhere between the form and here - a deploy, a key rotation, a
      // form change. Computed from our own tables alone.
      const siteRows = fw.filter((f) => f.form === '(site)');
      const hist = siteRows.filter((f) => prior.includes(f.week)).map((f) => f.leads);
      const thisWeek = siteRows.find((f) => f.week === lastWeek);
      const normal = median(hist);
      if (thisWeek && normal >= 2 && thisWeek.leads === 0) {
        add({
          site, kind: 'ingest_silence', subject: '(site)',
          severity: clamp(Math.round(60 + normal * 5), 60, 100),
          value_cents_at_risk: null,
          headline: `No leads at all last week, against a normal ${normal.toFixed(0)} a week. Check the forms and the ingest key.`,
          evidence: { week: lastWeek, normal_per_week: normal, sessions: thisWeek.sessions },
        });
      }

      // ---- 3. decaying money pages. The flagship: a real decline, priced.
      const sp = (pages || []).filter((p) => p.site === site);
      const cut = new Date(now - 28 * DAY).toISOString().slice(0, 10);
      const recent = {}, before = {};
      for (const p of sp) {
        const k = normPath(p.page);
        const bag = p.day >= cut ? recent : before;
        const e = bag[k] || (bag[k] = { clicks: 0, impressions: 0, pos: [] });
        e.clicks += p.clicks; e.impressions += p.impressions;
        if (p.position != null) e.pos.push(Number(p.position));
      }
      for (const [path, r] of Object.entries(recent)) {
        const b = before[path];
        if (!b || b.clicks < 20) continue;
        const drop = (b.clicks - r.clicks) / b.clicks;
        if (drop < 0.3) continue;
        const lost = b.clicks - r.clicks;
        const rate = epc(site, path);
        add({
          site, kind: 'page_decay', subject: path,
          severity: clamp(Math.round(drop * 60 + (rate > 0 ? 35 : 0)), 20, 100),
          value_cents_at_risk: rate > 0 ? Math.round(lost * rate) : null,
          headline: rate > 0
            ? `${path}: clicks down ${pct(drop)} over 28 days (${b.clicks} to ${r.clicks}). That page earns ${money(rate)} a click, so the drop is about ${money(lost * rate)} of pipeline.`
            : `${path}: clicks down ${pct(drop)} over 28 days (${b.clicks} to ${r.clicks}).`,
          evidence: { before: b.clicks, after: r.clicks, drop, epc_cents: Math.round(rate) },
        });

        // ---- 4. CTR compression. Same impressions, same position, fewer
        // clicks: the SERP changed around us rather than our ranking moving.
        // In 2026 this is where organic clicks quietly go, and it needs three
        // numbers to spot.
        const posR = median(r.pos), posB = median(b.pos);
        const impMove = b.impressions ? Math.abs(r.impressions - b.impressions) / b.impressions : 1;
        if (impMove <= 0.15 && Math.abs(posR - posB) <= 1 && drop >= 0.25) {
          add({
            site, kind: 'ctr_compression', subject: path,
            severity: clamp(Math.round(drop * 55), 20, 80),
            value_cents_at_risk: rate > 0 ? Math.round(lost * rate) : null,
            headline: `${path}: still ranking at ${posR.toFixed(1)} with the same impressions, but clicks fell ${pct(drop)}. The result page changed around us, not our position.`,
            evidence: { position_before: posB, position_after: posR, impressions_change: impMove, drop },
          });
        }
      }

      // ---- 5. striking distance. Not an alert - a standing work queue,
      // sorted by what page one is actually worth. This formula is the
      // panel's personality: it turns "position 8" into "$X a month".
      const latestWeek = [...new Set((queries || []).filter((q) => q.site === site).map((q) => q.week))].sort().pop();
      const sq = (queries || []).filter((q) => q.site === site && q.week === latestWeek);
      const leadRate = (path) => {
        const c = clicks90[`${site}|${path}`] || 0;
        return c >= 20 ? (wonByPath[`${site}|${path}`] ? 1 : 0) : 0;
      };
      const opportunities = [];
      for (const q of sq) {
        const pos = Number(q.position) || 0;
        if (pos < 4 || pos > 15 || q.impressions < 50) continue;
        const path = normPath(q.page);
        const gain = Math.max(0, ctrAt(3) - ctrAt(pos));
        const extraClicks = q.impressions * gain * 4.3;      // weekly -> monthly
        const rate = epc(site, path);
        const worth = rate > 0 ? Math.round(extraClicks * rate) : null;
        if (extraClicks < 5) continue;
        opportunities.push({
          site, kind: 'striking_distance', subject: q.query,
          severity: clamp(Math.round(extraClicks / 2 + (worth ? 30 : 0)), 5, 90),
          value_cents_at_risk: worth,
          headline: worth
            ? `"${q.query}" sits at position ${pos.toFixed(1)} on ${path}. Getting it to 3 is about ${Math.round(extraClicks)} more clicks a month, worth roughly ${money(worth)}.`
            : `"${q.query}" sits at position ${pos.toFixed(1)} on ${path} with ${q.impressions} impressions a week - about ${Math.round(extraClicks)} more clicks a month if it reached 3.`,
          evidence: { query: q.query, page: path, position: pos, impressions: q.impressions, extra_clicks_month: Math.round(extraClicks) },
        });
      }
      // Capped hard. Left uncapped this produces hundreds of rows per site and
      // buries the handful of things that are actually broken - a queue nobody
      // can finish is a queue nobody opens. Ten a week per site is a month of
      // real content work, which is more than anyone will get through anyway.
      opportunities.sort((a, b) => (b.value_cents_at_risk || 0) - (a.value_cents_at_risk || 0) || b.severity - a.severity);
      opportunities.slice(0, 10).forEach(add);

      // ---- 5b. rank drops on tracked keywords. Search Console tells us
      // where we rank for terms we already appear on; this is the other half
      // - the terms we chose to care about, checked on a real SERP, with the
      // competitor who took the spot named rather than guessed at.
      const siteRanks = (ranks || []).filter((r) => r.site === site);
      const byKw = {};
      for (const r of siteRanks) (byKw[r.keyword_id] || (byKw[r.keyword_id] = [])).push(r);
      for (const [kid, rows] of Object.entries(byKw)) {
        if (rows.length < 2) continue;
        rows.sort((a, b) => a.day.localeCompare(b.day));
        const latest = rows[rows.length - 1];
        const before = rows[rows.length - 2];
        const kw = kwById[kid];
        if (!kw) continue;
        const fellOut = before.position && !latest.position;
        const slipped = before.position && latest.position && (latest.position - before.position) >= 5;
        if (!fellOut && !slipped) continue;
        // Who is above us now that was not before - the actionable half.
        const taker = ((latest.competitors || []).find((c) => c.position < (latest.position || 101)) || {}).domain;
        add({
          site, kind: 'rank_drop', subject: kw.keyword,
          severity: fellOut ? 75 : clamp(30 + (latest.position - before.position) * 3, 30, 70),
          value_cents_at_risk: null,
          headline: fellOut
            ? `"${kw.keyword}" has dropped out of the top 100 (was ${before.position})${taker ? `. ${taker} holds the top spot now.` : '.'}`
            : `"${kw.keyword}" slipped from ${before.position} to ${latest.position}${taker ? `. ${taker} is above us.` : '.'}`,
          evidence: { keyword: kw.keyword, location: kw.location, from: before.position, to: latest.position, url: latest.url, top: (latest.competitors || []).slice(0, 3) },
        });
      }

      // ---- 5c. technical defects on pages that matter. The crawler checks
      // the top pages by clicks, so anything it finds is on a page real
      // visitors land on. Only the defects that actually cost traffic get a
      // row - a long title does not need anyone's Monday.
      const SERIOUS = ['no_https', 'not_responsive', 'http_error', 'noindex', 'no_title'];
      for (const a of (audits || []).filter((x) => x.site === site)) {
        const serious = (a.issues || []).filter((i) => SERIOUS.includes(i));
        if (!serious.length) continue;
        const path = normPath(a.url);
        const rate = epc(site, path);
        add({
          site, kind: 'page_defect', subject: path,
          severity: clamp(100 - (a.score || 0), 25, 95),
          value_cents_at_risk: null,
          headline: `${path}: ${serious.map((i) => crawl.ISSUE_LABEL[i] || i).join(', ')}.` +
            (rate > 0 ? ` This page earns ${money(rate)} a click.` : ''),
          evidence: { url: a.url, score: a.score, issues: a.issues },
        });
      }

      // ---- 5d. lost quality backlinks. Only DR>=30, and only losses inside
      // the last 45 days so old ones age out and auto-resolve instead of
      // sitting on the queue forever. Unfiltered, this alert is famous for
      // being ~90% scraper churn; the DR floor and the spam flag applied at
      // the API is what turns it into signal.
      //
      // Honest limit: the refdomains report says which domain stopped linking,
      // not which page it pointed at, so these cannot be priced the way a
      // decaying page can. Page-level attribution needs the backlinks endpoint
      // at roughly ten times the units, which is not worth it until one of
      // these alerts has actually cost us something.
      for (const d of (lostLinks || []).filter((x) => x.site === site)) {
        const held = d.first_seen
          ? Math.floor((new Date(d.last_seen) - new Date(d.first_seen)) / (365 * DAY))
          : 0;
        add({
          site, kind: 'lost_backlink', subject: d.domain,
          severity: clamp(Math.round((d.dr || 0) * 0.7), 20, 85),
          value_cents_at_risk: null,
          headline: `${d.domain} (DR ${Math.round(d.dr || 0)}) stopped linking to us` +
            (held >= 1 ? ` after ${held} year${held === 1 ? '' : 's'}` : '') +
            `. Worth checking whether the page moved or the link was pulled.`,
          evidence: { domain: d.domain, dr: d.dr, first_seen: d.first_seen, last_seen: d.last_seen },
        });
      }
    }

    // ---- 6. cross-brand cannibalisation. The one insight that only exists at
    // group level: eleven brands with overlapping service lines, two of them
    // bidding for the same query in the same result page. No per-site view can
    // see it, and the fix - which brand owns the query - is a group decision.
    const latestQweek = [...new Set((queries || []).map((q) => q.week))].sort().pop();
    const byQuery = {};
    for (const q of (queries || [])) {
      if (q.week !== latestQweek || q.impressions < 20 || (Number(q.position) || 99) > 20) continue;
      (byQuery[q.query] || (byQuery[q.query] = [])).push(q);
    }
    for (const [query, rows] of Object.entries(byQuery)) {
      const bySite = {};
      for (const r of rows) {
        const cur = bySite[r.site];
        if (!cur || r.impressions > cur.impressions) bySite[r.site] = r;
      }
      const list = Object.values(bySite);
      if (list.length < 2) continue;
      list.sort((a, b) => (Number(a.position) || 99) - (Number(b.position) || 99));
      const names = list.map((r) => `${r.site} (${(Number(r.position) || 0).toFixed(1)})`).join(', ');
      add({
        site: list[0].site, kind: 'cannibalisation', subject: query,
        severity: clamp(30 + list.length * 15, 30, 85),
        value_cents_at_risk: null,
        headline: `"${query}": ${list.length} LINK sites are competing for this in the top 20 - ${names}. One brand should own it.`,
        evidence: { query, sites: list.map((r) => ({ site: r.site, position: r.position, impressions: r.impressions, page: r.page })) },
      });
    }

    // ---------------------------------------------------------- persist
    const nowIso = new Date().toISOString();
    if (found.length) {
      // Acknowledging is a statement about the issue, not about this week's
      // run, so a re-detection must not silently re-open it - the queue would
      // never stay tidy and people would stop using the button. A previously
      // resolved issue that comes back is the opposite case: it genuinely is
      // open again, and first_seen is left alone so its history survives.
      const acked = (await sbGet(
        'perf_issues?status=eq.acknowledged&select=site,kind,subject&limit=1000'
      )) || [];
      const ackKeys = new Set(acked.map((a) => `${a.site}|${a.kind}|${a.subject}`));
      await sbWrite('perf_issues', 'POST', found.map((f) => ({
        ...f,
        last_seen: nowIso,
        status: ackKeys.has(`${f.site}|${f.kind}|${f.subject}`) ? 'acknowledged' : 'open',
        resolved_at: null,
        resolved_by: null,
      })), 'resolution=merge-duplicates');
    }

    // Auto-resolve anything that stopped being detected. An issue is resolved
    // by the condition clearing, not by anyone tidying up - but only after a
    // full cycle has passed, so a one-off gap in the data does not flap it.
    const stale = new Date(now - 8 * DAY).toISOString();
    const gone = (await sbGet(
      `perf_issues?status=eq.open&last_seen=lt.${encodeURIComponent(stale)}&select=id&limit=500`
    )) || [];
    for (const g of gone) {
      await sbWrite(`perf_issues?id=eq.${g.id}`, 'PATCH',
        { status: 'resolved', resolved_at: nowIso, resolved_by: 'system' });
    }

    // ---------------------------------------------------------- the doorbell
    // Nobody builds the habit of opening a dashboard; everybody reads Slack.
    // The panel is where you go to act on what Slack told you - the same
    // shape as the lead desk, so nobody learns a new behaviour.
    const open = (await sbGet(
      'perf_issues?status=eq.open&select=site,kind,headline,severity,value_cents_at_risk&order=severity.desc&limit=200'
    )) || [];
    // Money at risk and money on the table are different sentences and must
    // not be added together: one is pipeline draining out of pages that
    // already earn, the other is pipeline we have never had. Summing them
    // would make a good week and a bad week look identical.
    const problems = open.filter((i) => i.kind !== 'striking_distance');
    const opps = open.filter((i) => i.kind === 'striking_distance');
    const atRisk = problems.reduce((n, i) => n + (i.value_cents_at_risk || 0), 0);
    const onTable = opps.reduce((n, i) => n + (i.value_cents_at_risk || 0), 0);
    const urgent = problems.filter((i) => i.kind === 'form_break' || i.kind === 'ingest_silence');
    const top = problems.slice(0, 3);
    const bestOpp = opps.sort((a, b) => (b.value_cents_at_risk || 0) - (a.value_cents_at_risk || 0))[0];

    const lines = [
      `*engine room — weekly performance*`,
      `${problems.length} open issue${problems.length === 1 ? '' : 's'} across ${sites.length} sites` +
        (atRisk ? ` · about *${money(atRisk)}* of pipeline at risk` : ''),
    ];
    if (urgent.length) lines.push(`:rotating_light: *${urgent.length} needing attention now* — ${urgent.map((i) => i.site).join(', ')}`);
    for (const i of top) lines.push(`• *${i.site}* — ${i.headline}`);
    if (bestOpp) {
      lines.push(`:dart: Best opportunity — ${bestOpp.headline}`);
      if (onTable) lines.push(`_${opps.length} opportunities queued, about ${money(onTable)} a month on the table._`);
    }
    lines.push(`<${LEADS_URL}/#performance|Open the performance desk>`);
    if (open.length || found.length) await slack(lines.join('\n'));

    return res.status(200).json({
      ok: true, detected: found.length,
      problems: problems.length, opportunities: opps.length,
      resolved: gone.length, at_risk_cents: atRisk, on_table_cents: onTable,
    });
  } catch (e) {
    console.error('perf-detect:', e);
    return res.status(500).json({ error: 'perf detect failed' });
  }
};
