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
| **Ahrefs** | competitors, backlinks, DR, volume for terms we do *not* rank for | Only what GSC cannot see. Weekly, small pulls — the API is unit-metered and the budget is real (400k/month, and roughly half was already spent this cycle). Stage 5, deliberately last. |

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
6. **Opportunities** — queries at position 4–15 with real impressions, valued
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

1. **Run the schema** — `supabase/performance.sql`, once, after `schema.sql`.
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
4. **Nothing else.** The crons are already in `vercel.json`
   (`/api/perf-sync` daily, `/api/perf-detect` Monday) and gated by the
   existing `CRON_SECRET`.

Until step 2 is done the panel says so plainly and still works: the funnel
tiles, the broken-form detector and the no-leads detector all run on our own
data.

## Files

```
supabase/performance.sql   schema - sites registry, GSC tables, funnel, issues
api/_lib/gsc.js            service-account JWT + searchAnalytics, no deps
api/perf-sync.js           daily: GSC -> tables, usage_events -> funnel_weekly
api/perf-detect.js         weekly: detectors -> perf_issues + Slack digest
api/perf.js                panel data (GET) and issue actions (POST)
assets/app.js              the performance panel
```

## Known gaps, honestly

- **Ahrefs is not wired yet** (stage 5). GSC plus our own data is most of the
  value at none of the unit cost, and Ahrefs' strengths are monthly-cadence
  concerns. The tables (`ahrefs_weekly`, `ahrefs_refdomains`) are there.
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
