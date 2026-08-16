# Go live

From nothing to a working login with leads arriving. Roughly **an hour**, most
of it waiting for DNS.

Do the stages in order — each one depends on the last. After every stage there
is a check that tells you it worked, so a mistake surfaces in the stage that
caused it rather than three stages later.

---

## Before you start

Have these to hand:

- Access to the **LINK HQ** Vercel team (it currently has zero projects)
- A Supabase account
- Access to **link.com.au DNS**
- A terminal for two `curl` commands

**One hard constraint.** The domain has to be **`engine.link.com.au`**. The
tracker script tag is hardcoded to that host in all eleven site layouts, so a
different domain means the tracker 404s on every site. The ingest URL alone can
be overridden per site with `LINKLEADS_INGEST_URL`, but the tracker cannot.
Decide now if you want something else, because changing it later is a commit
across twelve repos.

**Check your Vercel plan.** `vercel.json` declares six cron jobs. Hobby plans
cap cron jobs and frequency; Pro does not. If you are on Hobby, everything else
works — the crons just will not all run, so nothing syncs on a schedule.

---

## Stage 1 — Supabase (10 min)

1. Create a new Supabase project. Call it **linkleads**. Pick the Sydney region
   — the whole group is Australian and it saves a round trip on every query.
2. Save the database password somewhere safe. You will not need it again here,
   but you will not be shown it twice.
3. Open **SQL Editor** and run these four files, in this order, one at a time.
   Each is in the repo under `supabase/`:

   | Order | File | What it creates |
   |---|---|---|
   | 1 | `schema.sql` | users, leads, lead_events, routing_rules, usage_events |
   | 2 | `engine.sql` | companies, signals, plays, targets, outreach, suppressions |
   | 3 | `performance.sql` | perf_sites, GSC tables, funnel_weekly, perf_issues |
   | 4 | `serp-audit.sql` | serp_keywords, serp_ranks, audit_pages |

   They must run in that order — 3 and 4 have foreign keys into 1.

4. Go to **Project Settings → API** and copy two values:
   - **Project URL** → this is `LEADS_SUPABASE_URL`
   - **`service_role` key** (not `anon`) → this is `LEADS_SUPABASE_KEY`

> **Check:** Table Editor should list ~20 tables, and `perf_sites` should
> already contain 11 rows — one per LINK site. If it is empty, `performance.sql`
> did not finish.

The `service_role` key bypasses row-level security by design — that is why it
only ever lives in Vercel env vars and never reaches a browser.

---

## Stage 2 — Deploy the Engine Room (10 min)

1. In Vercel, **Add New → Project**, import `LINKCreative-AU/linkleads`, team
   **LINK HQ**.
2. Framework preset: **Other**. Leave build and output settings empty — this is
   static HTML plus serverless functions, there is nothing to build.
3. Deploy. It will succeed and show a login screen that cannot log in yet.
   That is correct at this stage.

> **Check:** the `*.vercel.app` URL loads and shows the `link leads.` login box.

**If the branch is not merged yet**, deploy from
`claude/lead-engine-repo-7xc4oe` instead of `main`, or merge first. `main` is
still at the original v1 commit and has none of the Engine Room, performance
desk, or site wiring.

---

## Stage 3 — Environment variables (5 min)

**Project → Settings → Environment Variables.** Set for Production.

Required — without these nothing works:

| Variable | Value |
|---|---|
| `LEADS_SUPABASE_URL` | from Stage 1 |
| `LEADS_SUPABASE_KEY` | the `service_role` key from Stage 1 |
| `LEADS_URL` | `https://engine.link.com.au` |
| `SETUP_SECRET` | a long random string — used once, in Stage 5 |
| `CRON_SECRET` | a long random string — Vercel signs cron calls with it |

Generate the secrets:

```bash
openssl rand -base64 32
```

Strongly recommended:

| Variable | Value | Why |
|---|---|---|
| `LEADS_SESSION_SECRET` | another random string | Signs login sessions. Without it, sessions are keyed off a hash of the Supabase key, so rotating that key logs everyone out |
| `SLACK_LEADS_WEBHOOK` | incoming webhook for #leads | The doorbell. Without it the whole design falls back to people remembering to check a dashboard |
| `LEADS_FALLBACK_TO` | an email address | Catches leads that match no routing rule |

Optional, add later:

- `RESEND_API_KEY` + `EMAIL_FROM` — owner notifications and invite emails.
  **Leave these unset for now**: it makes Stage 5 simpler.
- `GSC_CLIENT_EMAIL` / `GSC_PRIVATE_KEY`, `DATAFORSEO_LOGIN` /
  `DATAFORSEO_PASSWORD`, `AHREFS_API_KEY` — see `PERFORMANCE.md`. Every cron
  no-ops cleanly without its own key, so add them one at a time whenever.

**Redeploy** after saving — Vercel does not apply env vars to an existing build.

---

## Stage 4 — Domain (5 min, plus DNS)

1. **Project → Settings → Domains → Add** `engine.link.com.au`.
2. Vercel gives you a CNAME. Add it at your DNS host.
3. While you are in there, add **`www.airport.link.com.au`** as well, pointed at
   the same place, and set a 301 to `https://link.com.au/`. That is the dead
   hostname two live news links have been pointing at. Ten minutes, low value,
   but free.

> **Check:** `https://engine.link.com.au` loads the login box. DNS usually
> takes minutes; occasionally an hour.

---

## Stage 5 — Your login (2 min)

One call. It creates the first admin and refuses to ever run again.

```bash
curl -X POST https://engine.link.com.au/api/auth \
  -H 'Content-Type: application/json' \
  -d '{"action":"bootstrap","secret":"<YOUR_SETUP_SECRET>","users":[
        {"email":"james@link.com.au","name":"James","role":"admin"}
      ]}'
```

Change the email if that is not the one you want to log in with.

Because `RESEND_API_KEY` is not set, the response contains a **temporary
password in plain text, shown once**. Copy it immediately.

```json
{"created":[{"email":"james@link.com.au","role":"admin","tempPassword":"..."}],
 "note":"RESEND_API_KEY not set - temp passwords shown ONCE; share securely."}
```

Log in at `https://engine.link.com.au` with that email and temp password. It
will force you to set a real one.

> **Check:** you are in, and you can see the panel tabs — leads, performance,
> stats, routing, team.

At this point **everything will be empty. That is expected**, not broken. No
site is sending anything yet. Stage 6 is what changes that.

Once you add `RESEND_API_KEY` later, invite everyone else from the team panel
and they get a proper set-your-password email instead of a temp password.

---

## Stage 6 — Turn the sites on (20 min)

This is the stage that makes leads flow.

### 6a. Mint eleven keys

One long random key per site:

```bash
for s in linkcreative linkmarketing linkbooks linkadvisors linkwealth \
         linkadvance linkliving linkcowork linkrescue linkhq linkculture; do
  echo "$s:llk_$(openssl rand -base64 24 | tr -d '/+=' )"
done
```

Join the output with commas into a single value and set it on the **Engine
Room** project as `LEADS_INGEST_KEYS`:

```
linkcreative:llk_...,linkmarketing:llk_...,linkbooks:llk_...,...
```

The site half must match exactly — it is both the label on every lead and the
tracker allowlist. Redeploy the Engine Room.

### 6b. Set each site's own key

For each of the eleven site projects in Vercel, add:

| Variable | Value |
|---|---|
| `LINKLEADS_INGEST_KEY` | that site's key from 6a |

### 6c. Merge and redeploy the sites

Every site has its wiring on branch `claude/lead-engine-repo-7xc4oe`,
**unmerged**. Until each is merged to `main` and redeployed, that site has no
push code running at all — the key alone does nothing.

Eleven repos: `linkcreative-site`, `linkmarketing-site`, `linkbooks`,
`linkadvisors`, `linkwealth-site`, `linkadvance-site`, `linkliving-site`,
`linkcowork-site`, `linkrescue-site`, `linkhq`, `link-culture`.

### 6d. Routing rules for the five service lines that are not seeded

In the Supabase SQL editor — see `WIRING.md` for the full list and the reasoning:

```sql
insert into public.routing_rules (position, site, service_line) values
  (50, 'linkwealth','wealth'), (60, 'linkadvance','advance'),
  (70, 'linkliving','living'), (80, 'linkcowork','cowork'),
  (90, 'linkrescue','rescue');
```

Without these, leads from those sites land in triage and ping
`LEADS_FALLBACK_TO`. Safe, but noisy.

---

## Stage 7 — Prove it end to end

Submit a real enquiry through one site's contact form, using your own details.

Within a second or two it should appear in the leads panel with its site, form,
landing page and referrer attached, and the Slack doorbell should ring.

If it does not, check in this order:

| Symptom | Cause |
|---|---|
| Nothing anywhere | Site not redeployed after merging, or `LINKLEADS_INGEST_KEY` not set |
| Function log says `ingest rejected 401` | Key mismatch between the site and `LEADS_INGEST_KEYS` |
| Lead arrives, no landing page or UTMs | Tracker not loading — check `engine.link.com.au/t.js` returns JavaScript |
| Lead arrives, lands in triage | No routing rule for that site (6d) |
| Nothing in Slack | `SLACK_LEADS_WEBHOOK` unset — the lead is still saved |

The site's own lead email is unchanged throughout and still goes out
independently. Nothing here can lose an enquiry.

---

## Stage 8 — Data sources, whenever you like

Each is independent and each cron no-ops cleanly without its key.

1. **Search Console** — the one with real setup work. One Google service
   account, added as a restricted user on every LINK property, then
   `GSC_CLIENT_EMAIL` / `GSC_PRIVATE_KEY`, then fill in
   `perf_sites.gsc_property`. Read the trap about subdomains in
   `PERFORMANCE.md` before you do it.
2. **DataForSEO** — you already have credentials in the linkmarketing project.
   Copy them across, then add keywords to `serp_keywords`.
3. **Ahrefs** — `AHREFS_API_KEY`. Narrow by design; see `PERFORMANCE.md`.

The site audit crawler needs no key and runs as soon as there is Search Console
data to tell it which pages matter.

---

## The short version

| Stage | Who | Time |
|---|---|---|
| 1. Supabase + four schemas | you | 10 min |
| 2. Deploy to Vercel | you | 10 min |
| 3. Env vars | you | 5 min |
| 4. `engine.link.com.au` | you | 5 min + DNS |
| 5. Bootstrap → **login** | you | 2 min |
| 6. Keys + merge + redeploy sites | you | 20 min |
| 7. Test enquiry | you | 2 min |

Stages 1–5 get you a login. Stage 6 gets you leads.
