// Referring domains + lost-link detection - runs twice a month via Vercel
// cron (vercel.json), on the 8th and the 22nd.
//
// Fortnightly rather than weekly, and that is a costed decision rather than a
// hedge. Ahrefs bills per row: this report is 6 units a row, so 100 rows
// across eleven sites is ~6,600 units a run. Weekly that would be ~26k a
// month, or 6.5% of the workspace allowance, competing with linkpixel's
// client delivery. Twice a month it is ~13k, about 3%, which is genuinely
// noise - and a lost backlink is not a weekly-cadence problem anyway.
//
// Everything about the query is shaped to keep that number down:
//   where       DR >= 30 and not spam, filtered server-side so we are not
//               billed for the scraper churn that makes unfiltered lost-link
//               alerts ~90% useless
//   select      only free columns. traffic_domain costs 10 units a row and
//               refdomains costs 5 - selecting either would triple the bill
//               for information no alert here uses
//   history     since: a date, not the all_time default, which would return
//               every link ever lost
//
// A row whose last_seen is null is live. A non-null last_seen is the date the
// target lost its last live backlink from that domain - which is exactly the
// lost-link signal, with no second call needed.
//
// Env: AHREFS_API_KEY

const { sbGet, sbWrite, requireAdmin } = require('./_lib/config');

const DAY = 86400e3;
const DR_FLOOR = 30;                   // below this it is scraper churn, not signal
const PER_SITE = 100;
const LOOKBACK_DAYS = 120;

module.exports = async (req, res) => {
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (process.env.CRON_SECRET && auth !== process.env.CRON_SECRET) {
    if (!requireAdmin(req, res)) return;
  }
  const key = process.env.AHREFS_API_KEY;
  if (!key) return res.status(200).json({ ok: true, skipped: 'AHREFS_API_KEY not set' });

  try {
    const sites = (await sbGet(
      'perf_sites?active=eq.true&ahrefs_domain=not.is.null&select=site,ahrefs_domain&order=position.asc'
    )) || [];
    const since = new Date(Date.now() - LOOKBACK_DAYS * DAY).toISOString().slice(0, 10);
    const out = { sites: 0, live: 0, lost: 0, rows: 0 };

    for (const s of sites) {
      const params = new URLSearchParams({
        target: s.ahrefs_domain,
        mode: 'subdomains',
        history: `since:${since}`,
        select: 'domain,domain_rating,first_seen,last_seen,links_to_target,is_spam',
        where: JSON.stringify({ and: [
          { field: 'domain_rating', is: ['gte', DR_FLOOR] },
          { field: 'is_spam', is: ['eq', false] },
        ] }),
        order_by: 'domain_rating:desc',
        limit: String(PER_SITE),
      });

      const r = await fetch(`https://api.ahrefs.com/v3/site-explorer/refdomains?${params}`, {
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(45000),
      });
      if (!r.ok) {
        console.error('[refdomains]', s.site, r.status, await r.text().catch(() => ''));
        continue;
      }
      const json = await r.json().catch(() => null);
      const rows = (json && json.refdomains) || [];
      out.sites++;
      out.rows += rows.length;

      const payload = rows.map((d) => ({
        site: s.site,
        domain: String(d.domain).slice(0, 253),
        dr: d.domain_rating,
        first_seen: d.first_seen ? d.first_seen.slice(0, 10) : null,
        // last_seen non-null IS the lost signal, straight from the API.
        last_seen: (d.last_seen || new Date().toISOString()).slice(0, 10),
        lost: Boolean(d.last_seen),
      }));
      for (const p of payload) p.lost ? out.lost++ : out.live++;
      if (payload.length) await sbWrite('ahrefs_refdomains', 'POST', payload, 'resolution=merge-duplicates');
    }

    // Rows cost 6 units each; logged so the spend is visible in the function
    // logs rather than only showing up as a surprise on the allowance.
    console.log(`[refdomains] ${out.rows} rows ≈ ${out.rows * 6} Ahrefs units`);
    return res.status(200).json({ ok: true, ...out, approx_units: out.rows * 6 });
  } catch (e) {
    console.error('refdomains-sync:', e);
    return res.status(500).json({ error: 'refdomains sync failed' });
  }
};
