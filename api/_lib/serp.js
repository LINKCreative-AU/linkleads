// DataForSEO live SERP. Ported from linkmarketing's rankcheck cron, which has
// been running this against client sites since July - this is the CommonJS
// version, pointed at LINK's own keywords.
//
// Why not Ahrefs Rank Tracker: a live SERP here costs a fraction of a cent and
// returns the whole result page, so every competitor's position comes back in
// the same response at no extra cost. Ahrefs meters that separately, and its
// units are the agency's client-delivery budget.
//
// Env: DATAFORSEO_LOGIN + DATAFORSEO_PASSWORD

const ENDPOINT = 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced';

// Free-text location -> DataForSEO location_name. Local intent is most of the
// value in these terms: "bookkeeper brisbane" checked nationally is a
// different question from the one a Brisbane searcher asks.
const LOCATIONS = {
  brisbane: 'Brisbane,Queensland,Australia',
  'brisbane north': 'Brisbane,Queensland,Australia',
  'brisbane northside': 'Brisbane,Queensland,Australia',
  'gold coast': 'Gold Coast,Queensland,Australia',
  'sunshine coast': 'Sunshine Coast,Queensland,Australia',
  ipswich: 'Ipswich,Queensland,Australia',
  logan: 'Logan City,Queensland,Australia',
  toowoomba: 'Toowoomba,Queensland,Australia',
  sydney: 'Sydney,New South Wales,Australia',
  melbourne: 'Melbourne,Victoria,Australia',
  perth: 'Perth,Western Australia,Australia',
  adelaide: 'Adelaide,South Australia,Australia',
  canberra: 'Canberra,Australian Capital Territory,Australia',
  hobart: 'Hobart,Tasmania,Australia',
  darwin: 'Darwin,Northern Territory,Australia',
};

const locationName = (raw) => LOCATIONS[String(raw || '').trim().toLowerCase()] || 'Australia';

function hostOf(url) {
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`)
      .hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return String(url || '').toLowerCase().replace(/^www\./, '');
  }
}

const isConfigured = () =>
  Boolean(process.env.DATAFORSEO_LOGIN && process.env.DATAFORSEO_PASSWORD);

// Returns the organic items array, or null when the call failed. Null and []
// mean different things: [] is a real empty SERP, null is "we did not look",
// and only the second should leave last_checked_at alone so it retries.
async function serp(keyword, location) {
  if (!isConfigured()) return null;
  const auth = Buffer.from(
    `${process.env.DATAFORSEO_LOGIN}:${process.env.DATAFORSEO_PASSWORD}`
  ).toString('base64');

  const r = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
    body: JSON.stringify([{
      keyword,
      location_name: locationName(location),
      language_code: 'en',
      device: 'desktop',
      depth: 100,
    }]),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) {
    console.error('[serp]', keyword, r.status, await r.text().catch(() => ''));
    return null;
  }
  const json = await r.json().catch(() => null);
  const items = json && json.tasks && json.tasks[0] && json.tasks[0].result
    && json.tasks[0].result[0] && json.tasks[0].result[0].items;
  return Array.isArray(items) ? items : null;
}

const organic = (items) => (items || []).filter((i) => i && i.type === 'organic');

// Our position, or null for "not in the top 100" - which is a real answer.
function positionOf(items, host) {
  for (const i of organic(items)) {
    const h = String(i.domain || (i.url ? hostOf(i.url) : '')).toLowerCase().replace(/^www\./, '');
    if (h === host) return { position: i.rank_absolute, url: i.url || null };
  }
  return { position: null, url: null };
}

// The top of the page, kept small: enough to answer "who took our spot"
// without storing a hundred rows per keyword per week.
const topResults = (items, n) =>
  organic(items).slice(0, n || 5).map((i) => ({
    position: i.rank_absolute,
    domain: String(i.domain || hostOf(i.url || '')).replace(/^www\./, ''),
    url: i.url || null,
  }));

module.exports = { serp, positionOf, topResults, hostOf, locationName, isConfigured };
