// Ahrefs weekly pull - runs weekly via Vercel cron (vercel.json).
//
// Deliberately narrow. Ahrefs is metered and those units are linkpixel's
// client-delivery budget across ~97 projects, so the Engine Room only spends
// them on the three things it cannot get anywhere else:
//
//   domain rating      a PageRank-style score over a trillion-edge link graph
//   referring domains  the link graph itself
//   lost quality links  ditto, filtered
//
// Everything else it could tell us we already have for free and better:
// clicks, impressions and position come from Search Console (real numbers, not
// modelled), ranks and competitor positions come from a DataForSEO SERP at a
// fraction of a cent, and technical defects come from our own crawler.
//
// Three calls per site per week. Eleven sites is 33 calls, which is noise
// against the monthly allowance - the point of the narrowing is that it stays
// noise as the group grows, instead of competing with client work.
//
// Env: AHREFS_API_KEY

const { sbGet, sbWrite, requireAdmin } = require('./_lib/config');

const BASE = 'https://api.ahrefs.com/v3';
const DAY = 86400e3;
// Lost-link alerts are not built yet, deliberately: unfiltered they are ~90%
// scraper churn, and the filter that makes them signal (DR >= 30, pointing at
// a page that earns) needs the refdomains endpoint paged per site, which is
// the one call here that is not cheap. Worth doing once the money layer has a
// quarter of data to point it at.

function monday(d) {
  const x = new Date(d);
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x.toISOString().slice(0, 10);
}

async function ahrefs(path, params) {
  const key = process.env.AHREFS_API_KEY;
  if (!key) return null;
  const url = `${BASE}${path}?${new URLSearchParams(params)}`;
  const r = await fetch(url, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) {
    console.error('[ahrefs]', path, r.status, await r.text().catch(() => ''));
    return null;
  }
  return r.json().catch(() => null);
}

module.exports = async (req, res) => {
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (process.env.CRON_SECRET && auth !== process.env.CRON_SECRET) {
    if (!requireAdmin(req, res)) return;
  }
  if (!process.env.AHREFS_API_KEY) {
    return res.status(200).json({ ok: true, skipped: 'AHREFS_API_KEY not set', sites: 0 });
  }

  try {
    const sites = (await sbGet(
      'perf_sites?active=eq.true&ahrefs_domain=not.is.null&select=site,ahrefs_domain&order=position.asc'
    )) || [];
    const week = monday(new Date());
    const date = new Date(Date.now() - DAY).toISOString().slice(0, 10);
    const out = { sites: 0, metrics: 0, refdomains: 0, lost: 0 };

    for (const s of sites) {
      const target = s.ahrefs_domain;
      out.sites++;

      // Three calls: the rating, the traffic model, and the link counts. Each
      // answers something the free sources cannot, and none of them overlaps
      // with what Search Console already tells us.
      const [dr, metrics, links] = await Promise.all([
        ahrefs('/site-explorer/domain-rating', { target, date, protocol: 'both' }),
        ahrefs('/site-explorer/metrics', { target, date, mode: 'domain', volume_mode: 'monthly' }),
        ahrefs('/site-explorer/backlinks-stats', { target, date, mode: 'domain' }),
      ]);
      const drv = dr && dr.domain_rating;
      const m = metrics && metrics.metrics;
      const l = links && links.metrics;
      if (drv || m || l) {
        await sbWrite('ahrefs_weekly', 'POST', {
          site: s.site, week,
          dr: drv ? drv.domain_rating : null,
          refdomains: l ? l.live_refdomains : null,
          org_traffic: m ? m.org_traffic : null,
          // Ahrefs returns money in USD cents already; stored as given, which
          // is also how leads.value_cents works, so nothing is double-scaled.
          traffic_value_cents: m ? m.org_cost : null,
        }, 'resolution=merge-duplicates');
        out.metrics++;
      }
    }

    return res.status(200).json({ ok: true, week, ...out });
  } catch (e) {
    console.error('ahrefs-sync:', e);
    return res.status(500).json({ error: 'ahrefs sync failed' });
  }
};
