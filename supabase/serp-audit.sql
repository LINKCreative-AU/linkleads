-- The Engine Room — SERP tracking and site auditing. Run once, after
-- performance.sql, in the same Supabase project.
--
-- Both of these replace Ahrefs for their job, and the reason is contention
-- rather than price. The Ahrefs units belong to linkpixel's client delivery
-- across ~97 projects; every unit the Engine Room spends on LINK's own sites
-- is one a paying client's audit cannot have. A live SERP from DataForSEO
-- costs a fraction of a cent and returns every competitor's position in the
-- same response, which Ahrefs meters separately. A crawler over our own pages
-- costs nothing at all.
--
-- What stays on Ahrefs, because it cannot be rebuilt at any sane cost: the
-- backlink index, domain rating, and keyword volumes. See ahrefs_weekly in
-- performance.sql.

-- ---------------------------------------------------------------- keywords
-- What each site wants to rank for. Deliberately per-site rather than a
-- global list: "bookkeeper brisbane" means a different target URL depending
-- on which brand is meant to own it, and the cannibalisation detector already
-- tells us when two brands are fighting over one.
create table public.serp_keywords (
  id bigint generated always as identity primary key,
  site text not null references public.perf_sites (site) on delete cascade,
  keyword text not null,
  -- Free text, mapped to a DataForSEO location in api/_lib/serp.js. Null means
  -- Australia-wide, which is right for a national service and wrong for a
  -- suburb trade - local intent is most of the value in these terms.
  location text,
  target_url text,                     -- the page that should win it, if we have a view
  active boolean not null default true,
  last_checked_at timestamptz,
  unique (site, keyword, location)
);
create index serp_keywords_due on public.serp_keywords (active, last_checked_at nulls first);

-- One row per keyword per check. position null = not in the top 100, which is
-- a real and different answer from "we did not look".
create table public.serp_ranks (
  site text not null references public.perf_sites (site) on delete cascade,
  keyword_id bigint not null references public.serp_keywords (id) on delete cascade,
  day date not null,
  position int,
  url text,                            -- which of our pages actually ranked
  -- The top few organic results, captured from the same SERP at no extra
  -- cost. This is the half Ahrefs charges separately for, and it is what
  -- makes "who took our spot" answerable rather than guessable.
  competitors jsonb,
  primary key (site, keyword_id, day)
);
create index serp_ranks_day on public.serp_ranks (day desc);

-- ---------------------------------------------------------------- audit
-- Technical crawl of our own pages. The same crawler scores prospects for the
-- rebuild-for-rank play (see ENGINE.md), so this is one component doing two
-- jobs: auditing what we own and qualifying what we want.
create table public.audit_pages (
  site text not null references public.perf_sites (site) on delete cascade,
  url text not null,
  checked_at timestamptz not null default now(),
  status_code int,
  ok boolean,
  https boolean,
  responsive boolean,                  -- has a viewport meta
  title text,
  title_len int,
  meta_description_len int,
  h1_count int,
  schema_types text[],                 -- JSON-LD @type values found
  bytes int,
  copyright_year int,                  -- from the footer; a stale one reads as neglect
  generator text,                      -- CMS fingerprint where the page volunteers it
  canonical text,
  noindex boolean,
  issues text[],                       -- the defect codes; the panel renders these
  score int,                           -- 0-100, higher is healthier
  primary key (site, url)
);
create index audit_pages_score on public.audit_pages (site, score);

alter table public.serp_keywords enable row level security;
alter table public.serp_ranks enable row level security;
alter table public.audit_pages enable row level security;
-- no anon policies on any table: service-role only (bypasses RLS)
