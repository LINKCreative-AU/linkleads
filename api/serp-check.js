// Weekly rank checks - runs daily via Vercel cron (vercel.json).
//
// Drain design, lifted from linkmarketing's rankcheck: each run takes up to
// BATCH keywords whose last check is 6+ days old, so a daily cron empties the
// backlog however many keywords exist and never outruns the function timeout.
// Adding keywords never breaks the schedule; it just takes another day or two
// to come round.
//
// No-ops cleanly without DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD.

const { sbGet, sbWrite, requireAdmin } = require('./_lib/config');
const serpApi = require('./_lib/serp');

const BATCH = 25;
const STALE_DAYS = 6;
const today = () => new Date().toISOString().slice(0, 10);

module.exports = async (req, res) => {
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (process.env.CRON_SECRET && auth !== process.env.CRON_SECRET) {
    if (!requireAdmin(req, res)) return;
  }
  if (!serpApi.isConfigured()) {
    return res.status(200).json({ ok: true, skipped: 'DataForSEO not configured', checked: 0 });
  }

  try {
    const sites = (await sbGet('perf_sites?active=eq.true&select=site,ahrefs_domain,gsc_url_prefix')) || [];
    // The host we are looking for in the SERP. ahrefs_domain doubles as "the
    // hostname this brand answers on" - it is the only place that fact lives.
    const hostFor = {};
    for (const s of sites) hostFor[s.site] = serpApi.hostOf(s.ahrefs_domain || s.gsc_url_prefix || '');

    const staleBefore = new Date(Date.now() - STALE_DAYS * 86400e3).toISOString();
    const due = (await sbGet(
      `serp_keywords?active=eq.true&or=(last_checked_at.is.null,last_checked_at.lt.${encodeURIComponent(staleBefore)})` +
      `&select=id,site,keyword,location,target_url&order=last_checked_at.asc.nullsfirst&limit=${BATCH}`
    )) || [];

    const out = { due: due.length, checked: 0, ranked: 0, missing: 0, failed: 0 };
    const day = today();

    for (const k of due) {
      const host = hostFor[k.site];
      if (!host) { out.failed++; continue; }
      const items = await serpApi.serp(k.keyword, k.location);
      if (items === null) { out.failed++; continue; }   // leave last_checked_at so it retries

      const mine = serpApi.positionOf(items, host);
      await sbWrite('serp_ranks', 'POST', {
        site: k.site, keyword_id: k.id, day,
        position: mine.position, url: mine.url,
        competitors: serpApi.topResults(items, 5),
      }, 'resolution=merge-duplicates');
      await sbWrite(`serp_keywords?id=eq.${k.id}`, 'PATCH', { last_checked_at: new Date().toISOString() });

      out.checked++;
      if (mine.position) out.ranked++; else out.missing++;
    }

    return res.status(200).json({ ok: true, ...out });
  } catch (e) {
    console.error('serp-check:', e);
    return res.status(500).json({ error: 'serp check failed' });
  }
};
