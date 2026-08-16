# link leads — the LINK group lead desk

> The inbound half of **the Engine Room** (`engine.link.com.au`). The outbound
> half — lead generation and business development — is specced in
> [`ENGINE.md`](ENGINE.md), schema in `supabase/engine.sql`. Outbound targets
> deliberately do not live in the `leads` table; they arrive here through
> `/api/ingest` as `site='engine'` once a target responds.

One central place every LINK site pushes its leads into: capture with full
attribution (site, form, page, UTMs, referrer, visitor session), auto-route to
the right owner per service line, work the pipeline
(new → contacted → qualified → won/lost), get nudged when a lead sits
unclaimed or goes cold, and see what's actually converting per site, form and
campaign.

Static HTML + Vercel serverless functions + one Supabase project, zero npm
dependencies — the same pattern as the registration office portal, but
push-based: the sites POST into `/api/ingest`, nothing here reads their
databases. Not crawlable (robots.txt + X-Robots-Tag + everything behind
login). Separate product from the online services portal by design; the
optional `OS_SUMMARY_URL` bridge surfaces a read-only Online Services tile.

## Deploy (once)

1. **GitHub**: this repo → import into Vercel as a new project
   (team: LINK HQ), then add the chosen domain (e.g. `leads.link.com.au`)
   in project → Settings → Domains, and point DNS at Vercel.
2. **Supabase**: create a project (call it `linkleads`), open the SQL editor,
   run `supabase/schema.sql` once. It seeds the starter routing rules
   (creative → Mulu, marketing → David, books → Day One, advisors → triage);
   owner emails get attached in the dashboard's routing panel once those
   people have accounts.
3. **Vercel env vars**:

   | Var | Purpose |
   |---|---|
   | `LEADS_SUPABASE_URL` / `LEADS_SUPABASE_KEY` | the Supabase project (service_role key) |
   | `LEADS_INGEST_KEYS` | `site:key` pairs, comma-separated, e.g. `linkadvisors:llk_x8f...,linkcreative:llk_p2q...` — mint one long random key per site |
   | `SETUP_SECRET` | guards the one-time user bootstrap |
   | `LEADS_SESSION_SECRET` | optional; session signing (falls back to a hash of the supabase key) |
   | `LEADS_URL` | dashboard URL, default `https://leads.link.com.au` |
   | `SLACK_LEADS_WEBHOOK` | incoming-webhook URL for the leads channel (keeps the Slack doorbell) |
   | `RESEND_API_KEY` / `EMAIL_FROM` | invites + lead notifications, e.g. `LINK Leads <leads@link.com.au>` (verify the domain in Resend) |
   | `LEADS_FALLBACK_TO` | email that hears about unrouted/triage leads |
   | `CRON_SECRET` | any long random string; Vercel then signs the hourly reminder cron |
   | `SLA_UNCLAIMED_HOURS` / `SLA_STALE_DAYS` | reminder thresholds, default 4 / 3 |
   | `OS_SUMMARY_URL` / `OS_SUMMARY_KEY` | optional read-only Online Services summary tile |

4. **Bootstrap users** (creates James as admin, emails an invite):

   ```
   curl -X POST https://leads.link.com.au/api/auth \
     -H 'Content-Type: application/json' \
     -d '{"action":"bootstrap","secret":"<SETUP_SECRET>"}'
   ```

   Then invite Mulu, David, Day One and the rest from the team panel, and
   attach their emails to the routing rules in the routing panel.

## Adding a site (2 lines of config, 1 fetch)

1. Add `sitename:newlongrandomkey` to `LEADS_INGEST_KEYS`.
2. Drop the tracker on the site:
   `<script defer src="https://leads.link.com.au/t.js" data-site="sitename"></script>`
3. POST the form submission server-side:

   ```js
   await fetch('https://leads.link.com.au/api/ingest', {
     method: 'POST',
     headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.LINKLEADS_INGEST_KEY },
     body: JSON.stringify({
       form: 'contact', name, email, phone, message,
       page_url, referrer, utm_source, utm_medium, utm_campaign, utm_term, utm_content,
       session_id,            // sessionStorage 'll_sid' / window.LinkLeadsSid, set by t.js
       details: { anything_else: '...' },
     }),
   });
   ```

   Keep the site's existing email/Slack sending during the transition —
   ingest failures must never lose a lead. The client form should read the
   attribution fields at submit time (location.href, document.referrer, URL
   params, `sessionStorage.getItem('ll_sid')`) and include them in the POST
   to its own API route, which forwards them here.

## How routing works

At ingest, the first **active** rule (ordered by position) whose site + form
match fills in the lead's service line and owner; a service_line sent by the
site wins over the rule's. Owned leads notify the owner by email + Slack;
unmatched leads land in **triage** (unassigned) and ping `LEADS_FALLBACK_TO`.
The hourly cron (`api/cron.js`) nudges Slack about leads unclaimed past the
SLA and emails owners when an open lead has been quiet too long — each nudge
is logged on the lead's timeline.

## Files

```
api/ingest.js        POST from the sites (per-site key)         public
api/track.js         t.js session events (structure only)       public
api/auth.js          login/invites/roles                        session
api/leads.js         list / detail / new-lead poll              session
api/lead-action.js   take/assign/status/note/value/service      session
api/routing.js       routing rules read + admin edit            session
api/stats.js         dashboard numbers + OS bridge              session
api/cron.js          hourly SLA reminder sweep                  CRON_SECRET
api/perf-sync.js     daily GSC + funnel rollup                   CRON_SECRET
api/perf-detect.js   weekly detectors + Slack digest             CRON_SECRET
api/perf.js          performance panel data + issue actions      session
api/_lib/gsc.js      Search Console client (service account)
t.js                 self-hosted tracker the sites embed
supabase/schema.sql  run once
supabase/engine.sql  run once, after schema.sql — the outbound tables
supabase/performance.sql  run once, after schema.sql — the performance desk
ENGINE.md            the Engine Room: outbound spec + play 1
WIRING.md            which sites push in, and the keys/rules to switch it on
PERFORMANCE.md       the performance desk: sources, detectors, setup
GOLIVE.md            start here — nothing to a working login, in order
```

## Later (planned, not built)

- Billing hand-off on `won` (stable lead ids are the contract)
- Auto-acknowledgement email to the lead (needs per-brand sender identities
  and Spam Act care - deliberate v1 omission)
- `/api/summary` endpoint on the registration office portal to feed the OS tile
