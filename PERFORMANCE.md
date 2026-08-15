# The performance desk

Business analytics for every LINK site, inside the Engine Room. Not a report —
a desk. The centre of the page is a queue of things that need doing, priced in
dollars where we can price them, and the charts exist to give that queue
context rather than the other way round.

The one question it answers: **what did Google send each brand, what did it
turn into in dollars, and what is quietly breaking between the two?**

## Why this can do something an agency dashboard cannot

Every number is a position in one funnel:

```
impressions → clicks → sessions → form starts → leads → won → $
   Search Console    │    t.js / usage_events    │   leads table
```

Because search data and closed revenue now live in the same database, an alert
can be priced. "Clicks to /xero-training fell 76%" is wallpaper. *"Clicks to
/xero-training fell 76%, that page earns $40 a click, so the drop is about
$8,196 of pipeline"* is a Monday morning action. No agency can write the second
sentence about your business, because none of them can see what you closed.

**The honest caveat, and it is on the panel:** professional-services deal
volume is low and deals close slowly, so keyword-level revenue would be noise.
Everything money-related is computed at **page** grain over a **rolling 90
days**, and labelled as such. It also depends on owners setting `value_cents`
on won leads, so the panel shows *what percentage of won leads have a value
set* — a hygiene number that happens to create the incentive to fill it in.

## Where each number comes from, and why

| Source | Owns | Why not the others |
|---|---|---|
| **Search Console** | clicks, impressions, position, by day/page/query | It is what Google actually did, not a model of it. Free and unsampled. Ahrefs' traffic figures are an estimate of this same thing — never show both for one concept or someone loses a meeting to the discrepancy. |
| **Our own tables** | sessions, form starts/submits, leads, won value | `usage_events` + `leads`, joined on `session_id` and landing page. This is the half nobody else has. |
| **DataForSEO** | rank + every competitor's position on chosen keywords | A live SERP costs a fraction of a cent and returns the whole result page, so competitor positions come free in the same response. Ahrefs meters that separately. The pattern is ported from linkmarketing's `rankcheck`, in production since July. |
| **Our own crawler** | technical defects on our pages | `api/_lib/crawl.js`. No key, no cost, and the same component scores prospects for the rebuild-for-rank play. |
| **Ahrefs** | backlinks, domain rating, keyword volumes | Only what needs a trillion-edge link graph or purchased clickstream — it cannot be rebuilt at any sane cost. Three cheap calls per site weekly, plus the referring-domains report fortnightly. |

**Vercel Web Analytics is deliberately not used.** `t.js` already captures
everything it would give us — pageviews, referrers, devices, scroll, top pages
— self-hosted, unsampled at our volumes, and joined to leads, which Vercel's
can never be. Adding it would mean two traffic numbers that disagree and one
more integration for no new decision. It stays available in its own console
for spot checks.

## What the detectors look for

Ranked by value × how cheaply they can be detected. The first two need **no
external API at all** and are the reason this is worth having even before
Search Console is connected.

1. **Broken form** — starts with no submits, or a submit rate under half the
   form's own 8-week normal. A silently broken form is invisible today: a
   client-side failure never sends the backup email either. Highest value,
   cheapest detection.
2. **No leads** — a site whose normal is ≥2 leads a week posts zero for a week.
   A doorbell for the doorbell: a deploy, a key rotation, a changed form.
3. **Decaying money pages** — 28d clicks down ≥30% against the prior 28d,
   priced by that page's earnings per click. The flagship alert.
4. **Clicks lost, rank held** — impressions steady, position steady, clicks
   down ≥25%. The result page changed around us rather than our ranking moving;
   in 2026 this is where organic clicks quietly go.
5. **Brands competing** — two or more LINK sites in the top 20 for one query.
   The only insight that is structurally impossible from a single-site view,
   and the fix (which brand owns the term) is a group decision.
6. **Rank slipped** — a tracked keyword down five or more places, or out of
   the top 100 entirely, with the competitor who took the spot **named** rather
   than guessed at. Search Console tells you where you rank for terms you
   already appear on; this is the other half — the terms you chose to care
   about, checked on a real SERP.
7. **Technical fault** — a serious defect (no HTTPS, no mobile layout, an error
   page, a noindex, a missing title) on a page real visitors land on. Only the
   defects that actually cost traffic get a row; a long title does not need
   anyone's Monday.
8. **Backlink lost** — a referring domain at DR ≥ 30 that stopped linking to
   us in the last 45 days, with how long it had held the link. Unfiltered this
   alert is famously ~90% scraper churn; the DR floor and Ahrefs' spam flag are
   applied *at the API* so we are never billed for the noise in the first
   place. Honest limit: the report says which domain stopped linking, not which
   page it pointed at, so these cannot be priced the way a decaying page can.
9. **Opportunities** — queries at position 4–15 with real impressions, valued
   as `impressions × (CTR@3 − CTR@current) × page earnings per click`, using
   **our own** CTR-by-position curve computed from our own query data rather
   than a generic chart. Capped at ten per site: a queue nobody can finish is a
   queue nobody opens.

There is no LLM in this. Every issue carries a headline written from its own
numbers — the same legible-scoring move as `ENGINE.md`. It reads the same way
every week and costs nothing.

## The ritual

Nobody builds the habit of opening a dashboard; everybody reads Slack. A Monday
cron posts the digest — open issues, money at risk, the best opportunity — with
a deep link into the panel. The panel is where you go to act on what Slack told
you, exactly how the lead desk already works, so nobody learns a new behaviour.

Money **at risk** and money **on the table** are reported separately and never
summed: one is pipeline draining out of pages that already earn, the other is
pipeline we have never had.

## Switching it on

1. **Run the schemas** — `supabase/performance.sql` then
   `supabase/serp-audit.sql`, once each, after `schema.sql`.
2. **Create one Google service account**, enable the Search Console API, and
   add its email as a **restricted** user on every LINK property. Set
   `GSC_CLIENT_EMAIL` and `GSC_PRIVATE_KEY` in Vercel (keep the `\n` escapes in
   the key when pasting).
3. **Fill in `perf_sites.gsc_property`** for each row — `sc-domain:link.com.au`
   for a domain property, or `https://linkbooks.com.au/` for a URL-prefix one.

   This is the step with a trap in it. Creative, marketing, books, wealth and
   culture are **subdomains of link.com.au**, so one domain property covers
   several brands at once. That is what `gsc_url_prefix` is for: it filters the
   property's pages back down to one brand. The seed rows already set it where
   it is needed. Without it, five brands would each report the group's numbers.

   The same wrinkle bites twice: books answers on both `books.link.com.au` and
   `linkbooks.com.au`. Keep one canonical row per brand or the group totals
   double-count.
4. **Optional keys, each independent.** `DATAFORSEO_LOGIN` /
   `DATAFORSEO_PASSWORD` for rank and competitor tracking;
   `AHREFS_API_KEY` for backlinks and domain rating. Every cron no-ops
   cleanly without its key, so these can be added one at a time.
5. **Nothing else.** The crons are already in `vercel.json` and gated by the
   existing `CRON_SECRET`. On Monday they run in dependency order — SERP and
   audit land before the detectors, so the digest sees fresh data.

Until step 2 is done the panel says so plainly and still works: the funnel
tiles, the broken-form detector and the no-leads detector all run on our own
data.

## Files

```
supabase/performance.sql   sites registry, GSC tables, funnel, issues
supabase/serp-audit.sql    tracked keywords, SERP ranks, page audits
api/_lib/gsc.js            service-account JWT + searchAnalytics, no deps
api/_lib/serp.js           DataForSEO live SERP (ported from rankcheck)
api/_lib/crawl.js          polite crawler + technical analyser
api/perf-sync.js           daily: GSC -> tables, usage_events -> funnel_weekly
api/serp-check.js          daily: drains the keyword backlog, 25 at a time
api/audit-run.js           weekly: crawls top pages by clicks
api/ahrefs-sync.js         weekly: DR, refdomain count, traffic value
api/refdomains-sync.js     fortnightly: quality refdomains + lost links
api/perf-detect.js         weekly: detectors -> perf_issues + Slack digest
api/perf.js                panel data (GET) and issue actions (POST)
assets/app.js              the performance panel
```

## Adding keywords to track

```sql
insert into public.serp_keywords (site, keyword, location) values
  ('linkbooks', 'bookkeeper brisbane', 'brisbane'),
  ('linkbooks', 'xero training brisbane', 'brisbane');
```

`location` is free text mapped to a DataForSEO location in `api/_lib/serp.js`
(brisbane, gold coast, sydney, …). Null means Australia-wide, which is right
for a national service and wrong for a suburb trade — local intent is most of
the value in these terms. The cron drains 25 a day, so adding a hundred
keywords never breaks the schedule; it just takes four days to come round.

**The crawler is polite by construction** — it honours robots.txt, identifies
itself as `LINKEngineRoomBot`, rate limits to one request per host per 1.2s and
never submits a form. Those rules are cheap here and expensive to retrofit, and
the outbound play in `ENGINE.md` depends on being able to say we follow them.

## Why so little of this is Ahrefs

Not price — **contention**. The 400k monthly units belong to linkpixel's client
delivery across ~97 projects, and roughly half were already spent when this was
built. Every unit the Engine Room burns on LINK's own sites is one a paying
client's audit cannot have. So the split is:

- Owned-site performance → Search Console. Real numbers, not modelled. Free.
- Rank and competitor positions → DataForSEO. Cents, not units.
- Technical defects → our own crawler. Free.
- Backlinks, DR, keyword volumes → Ahrefs, three calls per site per week.

### What the Ahrefs spend actually is

Ahrefs bills per row returned, and the referring-domains report is the one call
here that is not effectively free — 6 units a row, verified against a live
call. So the query is shaped around that number:

| Choice | Why |
|---|---|
| `where` DR ≥ 30 and not spam | Filtered server-side, so we are not billed for the churn we would throw away |
| `select` only free columns | `traffic_domain` costs 10 units a row and `refdomains` costs 5 — selecting either would triple the bill for data no alert uses |
| `history: since:<date>` | The API default is `all_time`, which returns every link ever lost |
| 100 rows a site, twice a month | ~13k units a month, about 3% of the workspace allowance. Weekly would be ~26k, which stops being noise and starts competing with client delivery |

A row whose `last_seen` is null is live; a non-null `last_seen` is the date the
last live backlink from that domain disappeared. That is the lost-link signal
straight from the same response — no second call.

## Known gaps, honestly
- **`rescue.link.com.au` has no Ahrefs project** and `linkcowork` /
  `culture.link` have zero tracked keywords, so those will be thin when the
  Ahrefs layer lands. Nothing to fix in code — someone has to add them.
- **Indexation sweeps** (sitemap vs URL Inspection API) are not built. The
  decay detector catches the symptom, and the quota handling is fiddly.
- **Core Web Vitals** are not on the weekly panel on purpose. As a ranking
  factor it is mostly SEO-blog filler; it belongs in a monthly health sweep.
- **A readiness echo, same as `ENGINE.md`:** a desk that generates more action
  items only helps if someone works them. Each row in `perf_sites` has an
  `owner_email` for that reason. If the lead desk's `reminder:unclaimed` events
  are still firing weekly, this panel will document neglect faster rather than
  fix it.
