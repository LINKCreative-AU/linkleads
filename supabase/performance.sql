-- The Engine Room — performance desk. Run once, after schema.sql, in the same
-- Supabase project.
--
-- This is not a report, it is a desk. The lead panel gets opened because it
-- contains work; a wall of charts would not. So the centre of gravity here is
-- perf_issues: a queue with state, fed by detectors, sorted by money at risk,
-- with the Monday Slack digest as its doorbell. The charts exist to give the
-- queue context, not the other way round.
--
-- Source discipline, because two sources for one number burns a meeting:
--   Search Console  system of record for search - clicks, impressions,
--                   position, by day/page/query. Free, unsampled, and it is
--                   what Google actually did rather than a model of it.
--   our own tables  system of record for on-site behaviour and money -
--                   usage_events (sessions, form starts/submits) and leads
--                   (value_cents, status). They join on session_id/page_url.
--   Ahrefs          only what GSC cannot see: competitors, backlinks, DR,
--                   volume for terms we do not rank for yet. Weekly, small
--                   pulls - the API is unit-metered and the units are scarce.
--
-- Vercel Web Analytics is deliberately absent: t.js already captures every
-- number it would give us, self-hosted and unsampled, and ours is joined to
-- leads, which theirs can never be.

-- ---------------------------------------------------------------- sites
-- The registry that makes the rest of this work. Three facts it settles that
-- would otherwise be guessed:
--   1. Several brands are subdomains of link.com.au (creative, marketing,
--      books, wealth, culture) while others are their own apex domain. A GSC
--      domain property for link.com.au therefore covers several brands at
--      once, so per-brand numbers come from filtering the page URL, not from
--      having one property each.
--   2. Some brands answer on two hostnames (books.link.com.au AND
--      linkbooks.com.au). Without a canonical row per brand the group totals
--      double-count.
--   3. `site` matches leads.site exactly, which is the join to the money.
create table public.perf_sites (
  site text primary key,               -- matches leads.site and t.js data-site
  label text not null,
  gsc_property text,                   -- 'sc-domain:link.com.au' or 'https://linkbooks.com.au/'
  gsc_url_prefix text,                 -- keep only pages starting with this; null = the whole property
  ahrefs_domain text,                  -- null until it is worth spending units on
  owner_email text,                    -- who owes this site its issue queue
  active boolean not null default true,
  position int not null default 100
);

-- ---------------------------------------------------------------- GSC
-- Daily totals. GSC data lags ~2 days and revises late, so every sync rewrites
-- a trailing window rather than appending - late corrections land by upsert.
create table public.gsc_daily (
  site text not null references public.perf_sites (site) on delete cascade,
  day date not null,
  clicks int not null default 0,
  impressions int not null default 0,
  position numeric,
  primary key (site, day)
);
create index gsc_daily_day on public.gsc_daily (day desc);

-- Per page per day. The grain the money layer needs: page -> clicks joins to
-- page -> leads -> won value.
create table public.gsc_pages (
  site text not null references public.perf_sites (site) on delete cascade,
  day date not null,
  page text not null,
  clicks int not null default 0,
  impressions int not null default 0,
  position numeric,
  primary key (site, day, page)
);
create index gsc_pages_site_day on public.gsc_pages (site, day desc);
create index gsc_pages_page on public.gsc_pages (site, page);

-- Query x page, weekly rather than daily: query is the fat dimension and
-- nobody acts on a single day of it. Feeds striking distance, our own
-- CTR-by-position curve, and both cannibalisation detectors.
create table public.gsc_queries (
  site text not null references public.perf_sites (site) on delete cascade,
  week date not null,                  -- Monday of the week
  query text not null,
  page text not null default '',
  clicks int not null default 0,
  impressions int not null default 0,
  position numeric,
  primary key (site, week, query, page)
);
create index gsc_queries_week on public.gsc_queries (week desc);
create index gsc_queries_q on public.gsc_queries (query, week desc);

-- ---------------------------------------------------------------- funnel
-- Rolled up from usage_events weekly so the panel never scans raw events and
-- old events can be pruned one day without losing the history that matters.
create table public.funnel_weekly (
  site text not null references public.perf_sites (site) on delete cascade,
  week date not null,
  form text not null default '(site)',  -- '(site)' = the whole-site row
  sessions int not null default 0,
  organic_sessions int not null default 0,
  starts int not null default 0,
  submits int not null default 0,
  leads int not null default 0,
  organic_leads int not null default 0,
  primary key (site, week, form)
);
create index funnel_weekly_week on public.funnel_weekly (week desc);

-- ---------------------------------------------------------------- issues
-- The queue. Detectors upsert on (site, kind, subject); humans resolve. An
-- issue that stops being detected is not deleted - it is left for the sweep to
-- auto-resolve, so the timeline of what broke and when survives.
--
-- headline is a templated sentence built from the numbers at detection time.
-- That is deliberately where the "AI commentary" would have gone: the same
-- legible-scoring move as ENGINE.md, deterministic, and it reads the same way
-- every week.
create table public.perf_issues (
  id uuid primary key default gen_random_uuid(),
  site text not null references public.perf_sites (site) on delete cascade,
  kind text not null,                  -- form_break | ingest_silence | page_decay | ctr_compression | cannibalisation | striking_distance | not_converting
  subject text not null,               -- the page, query or form the issue is about
  severity int not null default 0,     -- 0-100, sorts the queue
  value_cents_at_risk bigint,          -- what the leak is worth; null when unpriceable
  headline text not null,
  evidence jsonb,
  status text not null default 'open'
    check (status in ('open', 'acknowledged', 'resolved')),
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by text,
  unique (site, kind, subject)
);
create index perf_issues_open on public.perf_issues (status, severity desc);
create index perf_issues_site on public.perf_issues (site, status, severity desc);

-- ---------------------------------------------------------------- ahrefs
-- Weekly, and last to be built. Everything GSC can answer is answered by GSC
-- for free; this table is only the things it cannot see.
create table public.ahrefs_weekly (
  site text not null references public.perf_sites (site) on delete cascade,
  week date not null,
  dr numeric,
  refdomains int,
  org_traffic int,
  traffic_value_cents bigint,          -- Ahrefs returns USD cents; stored as given
  primary key (site, week)
);

-- Referring domains worth being told about losing. Unfiltered lost-link alerts
-- are almost entirely scraper churn, so only DR>=30 rows are ever stored.
create table public.ahrefs_refdomains (
  site text not null references public.perf_sites (site) on delete cascade,
  domain text not null,
  dr numeric,
  first_seen date,
  last_seen date not null,
  lost boolean not null default false,
  primary key (site, domain)
);

-- ---------------------------------------------------------------- seed
-- gsc_property is left null on purpose: it is set once the LINK service
-- account has been added as a restricted user on each property, and the value
-- differs per property type. gsc_url_prefix is what splits the brands that
-- share the link.com.au domain property.
insert into public.perf_sites (position, site, label, gsc_url_prefix, ahrefs_domain) values
  (10, 'linkhq',        'LINK group',        'https://link.com.au/',           'link.com.au'),
  (20, 'linkcreative',  'LINK Creative',     'https://creative.link.com.au/',  'creative.link.com.au'),
  (30, 'linkmarketing', 'LINK Marketing',    'https://marketing.link.com.au/', 'marketing.link.com.au'),
  (40, 'linkbooks',     'LINK Books',        null,                             'linkbooks.com.au'),
  (50, 'linkadvisors',  'LINK Advisors',     null,                             'linkadvisors.com.au'),
  (60, 'linkwealth',    'LINK Wealth',       'https://wealth.link.com.au/',    'wealth.link.com.au'),
  (70, 'linkadvance',   'LINK Advance',      null,                             'linkadvance.com.au'),
  (80, 'linkliving',    'LINK Living',       null,                             'linkliving.com.au'),
  (90, 'linkcowork',    'LINK Coworking',    null,                             'linkcowork.com.au'),
  (100, 'linkrescue',   'LINK Rescue',       null,                             'rescue.link.com.au'),
  (110, 'linkculture',  'LINK Culture',      'https://culture.link.com.au/',   'culture.link.com.au');

alter table public.perf_sites enable row level security;
alter table public.gsc_daily enable row level security;
alter table public.gsc_pages enable row level security;
alter table public.gsc_queries enable row level security;
alter table public.funnel_weekly enable row level security;
alter table public.perf_issues enable row level security;
alter table public.ahrefs_weekly enable row level security;
alter table public.ahrefs_refdomains enable row level security;
-- no anon policies on any table: service-role only (bypasses RLS)
