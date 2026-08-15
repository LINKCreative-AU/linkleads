# Wiring the sites in

Every LINK site now pushes a copy of each enquiry into `/api/ingest`, on top of
the lead email it already sent. The code is deployed but **inert until the keys
are set** — `pushLead()` no-ops without one, deliberately, so the wiring could
ship ahead of the secrets without touching a single live form.

Three things have to happen to switch it on, and none of them are code.

## 1. Mint a key per site

One long random key each, into this project's `LEADS_INGEST_KEYS`:

```
linkcreative:llk_...,linkmarketing:llk_...,linkbooks:llk_...,linkadvisors:llk_...,
linkwealth:llk_...,linkadvance:llk_...,linkliving:llk_...,linkcowork:llk_...,
linkrescue:llk_...
```

The site half is the label on every lead and the tracker allowlist, so it has
to match the `data-site` in each layout exactly — the list above is what the
sites send.

## 2. Set the key on each site's Vercel project

| Site | Vercel env var | Value |
|---|---|---|
| all nine | `LINKLEADS_INGEST_KEY` | that site's key from step 1 |
| optional | `LINKLEADS_INGEST_URL` | defaults to `https://engine.link.com.au/api/ingest` |

`LINKLEADS_INGEST_URL` exists so the host is a setting rather than a code
change. Until `engine.link.com.au` is added in Vercel → Settings → Domains,
either point it at the current host or add the domain first — the wiring is
harmless either way, but leads only start arriving once one of those is true.

## 3. Add routing rules for the five new service lines

`schema.sql` seeds rules for creative, marketing, books and advisors only.
Without these, leads from the other five sites land in triage and ping
`LEADS_FALLBACK_TO` — safe, but noisy. Owner emails get attached in the
dashboard's routing panel.

```sql
insert into public.routing_rules (position, site, service_line) values
  (50, 'linkwealth',  'wealth'),
  (60, 'linkadvance', 'advance'),
  (70, 'linkliving',  'living'),
  (80, 'linkcowork',  'cowork'),
  (90, 'linkrescue',  'rescue');
```

## What each site sends

`form` is the second half of a routing rule, so a lead magnet can route
differently from an enquiry on the same site.

| Site | `form` values |
|---|---|
| linkcreative | `project`, `health-check` |
| linkmarketing | `contact`, `apply`, `audit`, `automation`, `research` |
| linkbooks | `contact`, `fee-quote` |
| linkadvisors | `contact` |
| linkwealth | `contact`, `discovery`, `smsf-guide` |
| linkadvance | `contact`, `discovery` |
| linkliving | `contact`, `appraisal`, `playbook` |
| linkcowork | `tour` |
| linkrescue | `contact`, `assessment` |

Every push carries name/email/phone/message, the qualifying answers as
`details`, the landing page, referrer, UTMs and the `t.js` session id.

## What is deliberately NOT wired

- **DASPA, ABN Assist, GST Register.** Transactional: their "leads" are paying
  customers mid-checkout and they already flow into the Online Services portal.
  Pushing them here would fire the 4h unclaimed siren at people who have
  already paid.
- **linkmarketing's `/api/scan`.** The instant scan tool is deliberately
  ungated and reads contact details off the *scanned* page — third-party
  details nobody submitted to us. That is a prospecting signal, not an inbound
  lead, and it belongs on the outbound side of the Engine Room under the rules
  in `ENGINE.md`, not in the lead desk.
- **linkrescue's `started` / `progress` stages.** Only a completed assessment
  is pushed. The other two are an abandoned-cart trail with partial details.
- **renoguide.** Content extraction project, no lead forms of its own.
- **The WordPress sites** still to be migrated.

## How it behaves when things break

The site's own lead email is still the record every route answers on — none of
that changed. On top of that:

- Every push runs in `after()`, so it happens once the response is already on
  its way. A slow or dead Engine Room cannot delay a form submit.
- A push cannot throw. A failure here can never turn a delivered lead into an
  error the visitor sees.
- Every route pushes **before** its delivery check, so a lead whose email
  failed still reaches the Engine Room — that is when the copy is worth the
  most.
- No key set: nothing is sent, nothing is logged, the route behaves exactly as
  it did before.

Verified end to end against a mock ingest with a real `next start` on
linkbooks (standard shape) and linkrescue (its own nested attribution shape,
flattened at the call site): the payload arrives with the right Bearer key,
contact fields, qualifying answers, landing page, UTMs and session id — and
with no key set, nothing is sent and no error is raised.

Known gap: linkrescue also captures `gclid`, which has no column in `leads` and
is dropped by the flatten. If Google Ads click IDs matter, they belong in
`details` — one line at that call site.
