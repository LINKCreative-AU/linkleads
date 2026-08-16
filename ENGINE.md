# the Engine Room

`link leads` is the inbound half: every LINK site pushes what it catches into
one desk. The Engine Room is the other half — the group's outbound lead
generation and business development, run from the same building.

The name is a claim about propulsion, and it carries one structural argument:
an engine room serves the whole ship. **One crawl of a business surfaces
targets for three brands at once** — a cafe with a broken mobile site is a
linkcreative target, and if the ABR shows it registered for GST last quarter
it is simultaneously a linkbooks target, and if it is running Meta ads into a
dead landing page it is a linkmarketing target. Per-brand prospecting pays for
that crawl three times and never notices the cross-sell. Only a group-level
system can see it, which is why the outbound schema separates *the business*
(`companies`) from *our interest in it* (`targets`, one row per play).

Runs from `engine.link.com.au`. Same Vercel project, same Supabase project,
same static-HTML-and-serverless discipline as the lead desk: bots are
scheduled scripts writing observations into Supabase, artifacts are static
pages, conversions go through the ingest seam that already exists. There is no
outbound platform to buy here.

## Inbound and outbound are two pipelines in one building

Outbound targets do **not** go in `public.leads`. Everything in that table
assumes consent and intent — the status machine, the 4h unclaimed siren, the
Slack doorbell, the stale nudges all mean *a human asked and is waiting*. Push
thousands of scraped businesses through it and the doorbell becomes noise,
which kills the inbound system's only real asset: when it rings, someone moves.

They meet at one seam. **When a target responds it becomes a lead.** The
Engine Room holds an ingest key like any other LINK site and POSTs into
`/api/ingest`:

```js
{ site: 'engine', form: 'outbound-creative',
  utm_source: 'engine', utm_campaign: 'creative-rebuild-for-rank',
  name, email, phone, message, session_id,
  details: { target_id } }        // -> leads.target_id
```

From that moment the existing routing, ownership, SLA and notification
machinery takes over, and it is *correct* then, because someone expressed
interest. Outbound-vs-inbound conversion reporting falls out of the per-site
and per-campaign stats already built.

Schema: `supabase/engine.sql` — `companies`, `signals` (append-only
observations, same spirit as `lead_events`), `plays`, `targets`, `outreach`
(the compliance record), `suppressions`, plus `leads.target_id`.

---

# Play 1 — rebuild for rank (linkcreative)

The first play is deliberately narrow, and it **inverts the instinct to build
bots that find businesses**. Finding is trivial — Google Maps gets you fifty
businesses in one vertical and one city in an afternoon. Judging and gifting is
the product. So: automate enrichment and the artifact, keep discovery manual,
and find out whether evidence-led outreach converts AU SMBs before building the
machine that scales it.

## Segment

One vertical, one city, ~50 businesses. Trades or hospitality in our own city
— somewhere we can drive to, and where "your competitor two suburbs over is
taking your calls" is a true sentence rather than an abstraction.

## The signal: authority-to-performance gap

The best target is **not the worst website**. A dead site with no backlinks
has nothing to rank *with* — there is no equity to unlock and the rebuild is
speculative. The money target is a business that accumulated real equity over
a decade (referring domains, longevity, reviews, a name people search) and
squandered it on a site that is technically broken.

That gap is measurable from outside, cheaply, and every component of it is a
sentence you can hand the owner.

| Signal | Source | Kind |
|---|---|---|
| Domain rating, referring domains, first seen | Ahrefs batch analysis | `ahrefs:dr`, `ahrefs:refdomains`, `ahrefs:first_seen` |
| Organic traffic, keywords, traffic value, 12mo trend | Ahrefs site explorer | `ahrefs:org_traffic`, `ahrefs:org_keywords`, `ahrefs:traffic_value` |
| Positions 8–20 on commercial terms | Ahrefs organic keywords | `ahrefs:near_miss` |
| Who ranks 1–3 for "<service> <suburb>" | Ahrefs SERP overview | `serp:winner` |
| No HTTPS, no viewport meta, generic/missing title, no LocalBusiness schema, page weight, stale footer year, CMS fingerprint | our page crawl | `crawl:*` |
| Entity type, ABN status, GST registration date | ABR | `abr:*` |

## Scoring — 0 to 100, legible on purpose

Not a black box. Every component maps to a line in the audit, so a high score
is already most of the artifact.

**Latent authority — 0 to 40.** Something to rank with.
- referring domains: `min(30, round(refdomains × 0.6))`
- DR between 15 and 35: **+10** — earned rather than bought, and not already winning

**Performance shortfall — 0 to 30.** The gap itself.
- `expected ≈ refdomains × 25` monthly organic visits (calibrate on the first 50)
- ratio `actual / expected`: `<0.10` → 30 · `<0.25` → 22 · `<0.50` → 14 · `<0.75` → 6 · else 0

**Fixability — 0 to 20.** Concrete defects, 4 points each, capped.
- no HTTPS · no viewport meta · missing or generic `<title>` ("Home", "Welcome")
- no LocalBusiness schema · page weight > 3MB · footer copyright ≥ 2 years stale

**Proximity to page one — 0 to 10.** 2 points per tracked commercial keyword
sitting at position 8–20, capped.

**Shortlist threshold:** score ≥ 55 **and** authority ≥ 20 **and** at least one
fixability defect. Authority without defects means nothing to sell; defects
without authority means nothing to unlock.

**Triggers are separate from score, on purpose.** Static badness *qualifies* a
target; a fresh trigger *times* the approach. Recency beats severity — a site
bad for ten years is evidence the owner does not care, while a decent business
in motion (new GST registration, just started running ads, new ownership,
traffic dropped last quarter) is evidence of a moment. Stored as
`targets.trigger` / `trigger_at` and used to order the week's shortlist, not
to inflate the score.

## Disqualifiers — hard reject regardless of score

- `companies.relationship` is set — existing client, past client, partner or
  supplier of **any** LINK brand. Cold-pitching linkadvisors' bookkeeping to a
  three-year linkcreative client poisons two relationships at once. These
  route to the brand owner as a **warm cross-sell** instead of being dropped.
- on `suppressions` (group-wide)
- domain does not resolve, is parked, or there is no site
- ABN not active
- national brand, franchise HQ, or out of segment by size
- site visibly rebuilt in the last ~24 months — nothing to sell

## The artifact — the gift test

Most value-first outbound is a pitch wearing a gift's clothing and prospects
smell it instantly. The test: **would it still be useful if they took it to a
competing agency?** If yes it is real value. That means it must contain fixes
they can action *without hiring us* — that is the credibility move, and it is
what separates evidence from bait.

One page, at a tokenised URL **on the brand domain**, not on engine —
the prospect should land on the brand doing the work, not a mystery internal
subdomain, and engine is meant to stay uncrawlable and behind login:

```
linkcreative.com.au/audit/<token>   ->  vercel rewrite  ->  engine.link.com.au/api/audit?t=<token>
```

`noindex` + `X-Robots-Tag`, token ≥ 22 random chars, no enumeration.

Sections:

1. **What we found** — the gap in one sentence and one number.
2. **Where you rank now** — the five keywords that matter in their suburb,
   their position, and the named competitor above them.
3. **Three things holding you back** — two DIY-able with instructions, one
   that is real work.
4. **What it would take** — one paragraph, soft, no price.
5. **The human sentence** — see below.
6. A soft form, posting to `/api/ingest`.

**Instrument it with the existing `t.js`** (`data-site="engine"`). The Engine
Room then sees whether they opened it, how far they scrolled and how long they
stayed — qualification with no reply required. The artifact is the gift, the
landing page and the sensor at once, and the 84-line tracker already written
closes the outbound loop.

## The human gate

Templated and data-driven so marginal cost is near zero — then **a person
reads it and adds one sentence of genuine observation before it goes**. That
pass is not overhead. It is the quality gate, the legal comfort and the brand
insurance, and it naturally caps volume at a level where every send is
excellent.

Enforced: `targets.status` cannot reach `sent` without `human_note` filled and
an `outreach` row whose `actor_email` is a real dashboard user. Nothing writes
`system` to `outreach`.

## Channel and consent

**Bots identify and score. Humans initiate.** Preference order for this play:

1. **Phone**, referencing the audit URL — outside the Spam Act, and the audit
   gives the call a reason to exist.
2. **Post** — a printed one-pager to the shopfront. Entirely outside the Spam
   Act, unusual enough to actually land, and very on-brand for a group that
   does real work.
3. **Email**, only where the address was conspicuously published without a
   no-unsolicited notice and the message relates to the recipient's role, in
   small reviewed volumes, with the basis recorded in
   `outreach.consent_basis`.

## Operating rhythm

The most likely failure is a beautiful scoring engine nobody acts on — and
this repo contains its own warning, since the whole SLA apparatus exists
because warm leads already sit. A named human owes the play its calls.

| | |
|---|---|
| Monday | enrichment runs; top 10 by score, ordered by trigger recency, become the week's shortlist |
| Mon–Tue | owner reviews each: writes the human sentence, or rejects with a reason |
| Wednesday | contact goes out — phone or post |
| Friday | outcomes logged to `outreach`; artifact engagement reviewed |

`plays.weekly_cap` is 10 and it is a hard ceiling, not advisory.

**Readiness test:** if the existing `reminder:unclaimed` events are still
firing regularly, the team has not earned the crawler yet. Fix inbound
follow-up first.

## Pilot: success and kill criteria

50 companies enriched, top 20 sent over two weeks.

- **Green** — ≥ 4 conversations and ≥ 1 proposal → build discovery automation and scale.
- **Amber** — 1–3 conversations, no proposal → the artifact or the segment is wrong. Iterate once, resend to a fresh 20.
- **Red** — 0 conversations from 20 excellent sends → **stop.** Do not build the crawler. The pilot just saved six months.

Artifact engagement is the leading indicator and splits the diagnosis cleanly:
if most recipients open and scroll past halfway but nobody replies, the
artifact works and the **ask** is wrong. If almost nobody opens, the artifact
is fine and the **channel** is wrong.

---

## Compliance — the non-negotiables

The Spam Act 2003 is aimed more directly at this plan than it first appears.
Beyond the consent rules for commercial electronic messages, **it specifically
restricts address-harvesting software and lists produced by it** — "bots that
scrape sites and pull contact emails to send to" is close to the fact pattern
the Act names. Hence the split: bots score, humans initiate.

1. No automated sending. No bulk extraction of email addresses from crawled pages.
2. Prefer phone and post. Both sit outside the Act.
3. Any email: basis recorded per message, sender identified, functional
   unsubscribe, honoured **group-wide**.
4. `suppressions` has no brand column by design — an opt-out from one LINK
   brand is an opt-out from all of them. Checked before every send.
5. `companies.relationship` checked before every send.
6. Crawl politely: respect robots.txt, rate-limit, identify the crawler, never
   auto-submit a form.
7. ABR data via the official API, under its terms.
8. **Check the Ahrefs terms on showing derived data to third parties** before
   their numbers go into an artifact we hand a prospect. Insight is likely
   fine; redistributing data likely is not. Worth knowing which side we are on.
9. **Get an hour of actual legal advice before the first send.** Nothing in
   this document is legal advice.

## The rename, practically

Doing it now rather than waiting for the first play to ship: this is an
internal tool, nobody outside sees the plaque, and the DNS decision only gets
more annoying the more things point at the old name. It also does useful work
immediately — it tells everyone the scope is bigger than a CRM, which stops
the lead desk being scope-crept into a bad half-version of this.

What actually has to change, none of it urgent and none of it blocking the
pilot:

- `engine.link.com.au` added in Vercel → Settings → Domains; keep
  `leads.link.com.au` as a redirect so embedded `t.js` tags on the sites do
  not break.
- `LEADS_URL` → the new host (it is what `leadLink()` builds notification
  links from).
- `t.js`'s default `ENDPOINT` and the README's embed snippet — but only after
  every site's tag has been updated, or with the redirect left permanently in
  place. Tracker beacons are fire-and-forget; a broken endpoint fails silently,
  which is the worst way to find out.
- `LEADS_*` env var names and the `link leads` wordmark in the email templates
  can follow later. Renaming secrets is a deploy risk with no upside today.

## Built / not built

```
supabase/engine.sql   the outbound schema                    ready to run
ENGINE.md             this spec
```

Not built yet, in order:

- `api/enrich.js` — Ahrefs batch + page crawl → `signals`, then score → `targets`
- `api/audit.js` — renders the tokenised one-pager from signals, with `t.js`
- dashboard: the outbound wing — **this week's list, capped**, not a
  searchable database. An engine room has a watch, not an archive.
- `api/outbound-action.js` — human note, reject with reason, log outreach
- suppression + relationship import from each brand's client list

## Open questions for James

1. Which vertical and city for the pilot — and is there a brand owner who can
   genuinely commit to ten calls a week for four weeks? If not, the pilot
   should wait rather than run half-hearted.
2. Do abnassist / gstregister customer records carry a marketing consent basis?
   If they do, that is the strongest channel in the group and it involves zero
   scraping — but it needs a privacy-policy read before those lists touch the
   Engine Room.
3. Where does each brand's existing client list live, so
   `companies.relationship` can be populated before the first send?
