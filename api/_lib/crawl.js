// Page crawler and technical auditor. No dependencies - regex over the HTML,
// which is enough for the handful of facts that actually matter and avoids
// pulling a parser into a repo that has none.
//
// This is the component that does two jobs. Pointed at our own pages it is the
// site audit that replaces Ahrefs Site Audit; pointed at a prospect it produces
// the `crawl:*` signals the rebuild-for-rank play scores on (see ENGINE.md).
// Same defects, different subject.
//
// It crawls politely, and that is not optional - the outbound play depends on
// being able to say we did: robots.txt is honoured, the crawler identifies
// itself, requests are rate limited, and it never submits a form or follows a
// POST. Those rules are cheap here and expensive to retrofit.

const UA = 'LINKEngineRoomBot/1.0 (+https://engine.link.com.au/bot)';
const TIMEOUT = 15000;
const MAX_BYTES = 3_000_000;
const POLITE_MS = 1200;                // between requests to one host

const robotsCache = new Map();         // origin -> {disallow: string[], fetchedAt}

let lastHit = new Map();               // host -> timestamp
async function polite(host) {
  const last = lastHit.get(host) || 0;
  const wait = POLITE_MS - (Date.now() - last);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastHit.set(host, Date.now());
}

// Deliberately simple: the Disallow lines that apply to * or to us. A full
// robots parser is not warranted, and when in doubt this errs toward not
// fetching rather than toward fetching.
async function robotsDisallows(origin) {
  if (robotsCache.has(origin)) return robotsCache.get(origin);
  let rules = [];
  try {
    const r = await fetch(`${origin}/robots.txt`, {
      headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000),
    });
    if (r.ok) {
      const text = (await r.text()).slice(0, 100000);
      let applies = false;
      for (const raw of text.split('\n')) {
        const line = raw.split('#')[0].trim();
        const m = line.match(/^(user-agent|disallow)\s*:\s*(.*)$/i);
        if (!m) continue;
        if (m[1].toLowerCase() === 'user-agent') {
          const ua = m[2].trim().toLowerCase();
          applies = ua === '*' || UA.toLowerCase().includes(ua);
        } else if (applies && m[2].trim()) {
          rules.push(m[2].trim());
        }
      }
    }
  } catch { /* no robots.txt, or unreachable: treat as allowed */ }
  robotsCache.set(origin, rules);
  return rules;
}

async function allowed(url) {
  try {
    const u = new URL(url);
    const rules = await robotsDisallows(u.origin);
    return !rules.some((p) => p !== '/' ? u.pathname.startsWith(p) : true);
  } catch { return false; }
}

async function fetchPage(url) {
  if (!(await allowed(url))) return { url, blocked: true };
  const host = (() => { try { return new URL(url).host; } catch { return url; } })();
  await polite(host);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const text = (await r.text()).slice(0, MAX_BYTES);
    return {
      url, finalUrl: r.url || url, status: r.status, ok: r.ok,
      html: text, bytes: Buffer.byteLength(text),
    };
  } catch (e) {
    return { url, error: e.message };
  }
}

const between = (html, re) => { const m = html.match(re); return m ? m[1].trim() : null; };
const GENERIC_TITLES = /^(home|welcome|untitled|index|home page|new page)$/i;

function analyse(page) {
  const html = page.html || '';
  const url = page.finalUrl || page.url;
  const https = /^https:/i.test(url);

  const title = between(html, /<title[^>]*>([\s\S]*?)<\/title>/i);
  const metaDesc = between(html, /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i);
  const viewport = /<meta[^>]+name=["']viewport["']/i.test(html);
  const generator = between(html, /<meta[^>]+name=["']generator["'][^>]+content=["']([^"']*)["']/i);
  const canonical = between(html, /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']*)["']/i);
  const noindex = /<meta[^>]+name=["']robots["'][^>]+content=["'][^"']*noindex/i.test(html);
  const h1Count = (html.match(/<h1[\s>]/gi) || []).length;

  const schemaTypes = [];
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = (n) => {
        if (!n || typeof n !== 'object') return;
        if (Array.isArray(n)) return n.forEach(walk);
        if (n['@type']) [].concat(n['@type']).forEach((t) => schemaTypes.push(String(t)));
        Object.values(n).forEach(walk);
      };
      walk(JSON.parse(m[1]));
    } catch { /* malformed JSON-LD is itself a finding, but not one worth a row */ }
  }

  // A footer year several years stale is the single most legible sign nobody
  // has touched the site - it reads to a prospect as "you already knew this".
  const years = [...html.matchAll(/(?:©|&copy;|copyright)[^0-9]{0,20}((?:19|20)\d{2})/gi)]
    .map((m) => Number(m[1]));
  const copyrightYear = years.length ? Math.max(...years) : null;

  const issues = [];
  if (!https) issues.push('no_https');
  if (!viewport) issues.push('not_responsive');
  if (!title) issues.push('no_title');
  else if (GENERIC_TITLES.test(title)) issues.push('generic_title');
  else if (title.length > 65) issues.push('long_title');
  if (!metaDesc) issues.push('no_meta_description');
  if (h1Count === 0) issues.push('no_h1');
  else if (h1Count > 1) issues.push('multiple_h1');
  if (!schemaTypes.length) issues.push('no_schema');
  else if (!schemaTypes.some((t) => /LocalBusiness|Organization|ProfessionalService|Accounting/i.test(t))) {
    issues.push('no_localbusiness_schema');
  }
  if ((page.bytes || 0) > 3_000_000) issues.push('heavy_page');
  if (copyrightYear && copyrightYear <= new Date().getUTCFullYear() - 2) issues.push('stale_copyright');
  if (noindex) issues.push('noindex');
  if (page.status && page.status >= 400) issues.push('http_error');

  // Weighted, because these are not equally bad: a site with no HTTPS and no
  // mobile layout is broken, one with a long title is untidy.
  const WEIGHT = {
    no_https: 25, not_responsive: 20, http_error: 25, noindex: 20,
    no_title: 12, generic_title: 8, no_h1: 8, no_schema: 6,
    no_localbusiness_schema: 4, no_meta_description: 5, stale_copyright: 6,
    heavy_page: 6, multiple_h1: 3, long_title: 2,
  };
  const score = Math.max(0, 100 - issues.reduce((n, i) => n + (WEIGHT[i] || 3), 0));

  return {
    url, status_code: page.status || null, ok: Boolean(page.ok),
    https, responsive: viewport,
    title, title_len: title ? title.length : 0,
    meta_description_len: metaDesc ? metaDesc.length : 0,
    h1_count: h1Count,
    schema_types: [...new Set(schemaTypes)].slice(0, 12),
    bytes: page.bytes || 0,
    copyright_year: copyrightYear,
    generator, canonical, noindex,
    issues, score,
  };
}

const ISSUE_LABEL = {
  no_https: 'not served over HTTPS',
  not_responsive: 'no mobile layout',
  http_error: 'the page returns an error',
  noindex: 'blocked from search results',
  no_title: 'no page title',
  generic_title: 'the title says nothing ("Home")',
  long_title: 'title too long for the result page',
  no_meta_description: 'no description for the result page',
  no_h1: 'no main heading',
  multiple_h1: 'several competing main headings',
  no_schema: 'no structured data',
  no_localbusiness_schema: 'no business structured data',
  heavy_page: 'the page is over 3MB',
  stale_copyright: 'the footer year is years out of date',
};

module.exports = { fetchPage, analyse, allowed, UA, ISSUE_LABEL };
