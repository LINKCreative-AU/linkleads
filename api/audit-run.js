// Technical audit sweep - runs weekly via Vercel cron (vercel.json).
//
// Crawls the pages that actually matter rather than the whole site: the top
// pages by Search Console clicks, plus each site's homepage. A defect on a
// page nobody lands on is not worth a row on anyone's queue, and crawling
// politely means a full-site crawl of eleven sites would take hours for
// findings nobody would act on.
//
// Needs no external API and no key at all - this is the part of the old Ahrefs
// Site Audit bill that was always free.

const { sbGet, sbWrite, requireAdmin } = require('./_lib/config');
const crawl = require('./_lib/crawl');

const PER_SITE = 12;                   // top pages by clicks, plus the homepage
const DAY = 86400e3;

module.exports = async (req, res) => {
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (process.env.CRON_SECRET && auth !== process.env.CRON_SECRET) {
    if (!requireAdmin(req, res)) return;
  }
  try {
    const q = req.query || {};
    const only = q.site ? String(q.site) : null;
    const sites = (await sbGet(
      `perf_sites?active=eq.true${only ? `&site=eq.${encodeURIComponent(only)}` : ''}` +
      '&select=site,ahrefs_domain,gsc_url_prefix&order=position.asc'
    )) || [];

    const since = new Date(Date.now() - 28 * DAY).toISOString().slice(0, 10);
    const out = { sites: 0, crawled: 0, blocked: 0, failed: 0, issues: 0 };

    for (const s of sites) {
      // Where this brand actually answers. gsc_url_prefix is the exact origin
      // when a domain property covers several brands; ahrefs_domain is the
      // fallback for the sites that own their apex.
      const origin = s.gsc_url_prefix
        || (s.ahrefs_domain ? `https://${s.ahrefs_domain.replace(/^https?:\/\//, '').replace(/\/$/, '')}/` : null);
      if (!origin) continue;
      out.sites++;

      const top = (await sbGet(
        `gsc_pages?site=eq.${encodeURIComponent(s.site)}&day=gte.${since}` +
        '&select=page,clicks&order=clicks.desc&limit=400'
      )) || [];
      const byPage = {};
      for (const p of top) byPage[p.page] = (byPage[p.page] || 0) + p.clicks;
      const urls = [...new Set([
        origin,
        ...Object.entries(byPage).sort((a, b) => b[1] - a[1]).slice(0, PER_SITE).map(([u]) => u),
      ])];

      for (const url of urls) {
        const page = await crawl.fetchPage(url);
        if (page.blocked) { out.blocked++; continue; }
        if (page.error) { out.failed++; continue; }
        const a = crawl.analyse(page);
        out.crawled++;
        out.issues += a.issues.length;
        await sbWrite('audit_pages', 'POST', {
          site: s.site, url: a.url, checked_at: new Date().toISOString(),
          status_code: a.status_code, ok: a.ok, https: a.https, responsive: a.responsive,
          title: a.title ? a.title.slice(0, 300) : null, title_len: a.title_len,
          meta_description_len: a.meta_description_len, h1_count: a.h1_count,
          schema_types: a.schema_types, bytes: a.bytes,
          copyright_year: a.copyright_year,
          generator: a.generator ? a.generator.slice(0, 120) : null,
          canonical: a.canonical ? a.canonical.slice(0, 500) : null,
          noindex: a.noindex, issues: a.issues, score: a.score,
        }, 'resolution=merge-duplicates');
      }
    }

    return res.status(200).json({ ok: true, ...out });
  } catch (e) {
    console.error('audit-run:', e);
    return res.status(500).json({ error: 'audit sweep failed' });
  }
};
