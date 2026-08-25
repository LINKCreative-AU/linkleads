# link leads — the LINK group lead desk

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

   **Not done as at 25 August 2026.** `leads.link.com.au` is NXDOMAIN, and
   `linkleads-link-hq.vercel.app` answers `/api/ingest` with a `401` SSO
   challenge because Vercel Authentication is on. So there is no address a site
   can push to yet. Attach the domain, and set deployment protection to cover
   **preview only** (or issue a Protection Bypass for Automation secret) —
   a custom domain does not by itself bypass protection that is configured to
   cover production. The sites fail closed with a log line until then, so they
   are safe to deploy first.
2. **Supabase**: create a project (call it `linkleads`), open the SQL editor,
   run `supabase/schema.sql` once, then every dated migration beside it in
   date order (`2026-08-24-external-id.sql` today). `schema.sql` is the base
   and is never edited after a project exists; each migration is written to be
   safe to re-run. The base seeds the starter routing rules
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

## Transactional sites: `external_id`

*(The full map of which system holds what, and why an ARO lead is in more than
one of them, is in the Online Services portal repo at `docs/lead-flow.md`.)*

A marketing site pushes a lead once. **DASPA and ABN Assist push the same
person more than once by design** — at submission, again when Stripe confirms
the payment, and again if Stripe replays a webhook it is not sure landed.

So those sites send `external_id`: their own claim or order id. The first push
creates the lead; every later push with the same `(site, external_id)` updates
that lead and appends an `updated` event to its timeline instead of creating a
second one. The unique index that backs this is in
`supabase/2026-08-24-external-id.sql`.

```js
// submission
{ form: 'dasp-claim', external_id: claimId, name, email, phone, details: {...} }
// payment confirmed, minutes later, same lead
{ form: 'dasp-claim', external_id: claimId, value_cents: 16390,
  note: 'Payment received — $163.90' }
```

An update carries **facts, never pipeline state**. It may correct the name,
phone, `details` and `value_cents`; it never touches `status`, the assignee or
`last_activity_at`. Those belong to whoever is working the lead, and a customer
paying is not the owner doing something about it — bumping `last_activity_at`
there would silence the very "this has gone quiet" reminder the payment makes
more urgent. A field the push omits is left alone rather than blanked, because
the second push carries the payment and little else.

`note` is optional and is what the Slack update line says. No note, no Slack:
a replayed webhook that changed nothing should not ring the doorbell.

The two ARO service lines (`dasp`, `abn`) are seeded unassigned on purpose —
that team works its queue in the Online Services portal, so these land in
triage and `LEADS_FALLBACK_TO` hears about them until somebody sets an owner in
the routing panel.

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
t.js                 self-hosted tracker the sites embed
supabase/schema.sql  run once, then the dated migrations beside it
tests/               node tests/<name>.mjs, no runner, no dependencies
```

## Later (planned, not built)

- Billing hand-off on `won` (stable lead ids are the contract)
- Auto-acknowledgement email to the lead (needs per-brand sender identities
  and Spam Act care - deliberate v1 omission)
- `/api/summary` endpoint on the registration office portal to feed the OS tile
