-- The Engine Room — outbound schema. Run once, after schema.sql, in the same
-- Supabase project.
--
-- Deliberately NOT folded into public.leads. Everything in that table assumes
-- consent and intent: the status machine, the 4h unclaimed siren, the Slack
-- doorbell, the stale nudges. They all mean "a human asked and is waiting".
-- An outbound target is a business that has never heard of us. Mixing them
-- turns the doorbell into noise, and the team's trust in the doorbell is the
-- inbound system's only real asset.
--
-- The two halves meet at exactly one point: when a target responds, the Engine
-- Room POSTs into /api/ingest like any other LINK site (site='engine') and the
-- record becomes a normal lead with leads.target_id pointing back here. From
-- that moment the existing routing/SLA/notification machinery takes over — and
-- it is correct then, because someone expressed interest.

-- ---------------------------------------------------------------- companies
-- One row per business. Facts only, no opinion about whether we want them —
-- that lives in targets, because one business can be a target for several
-- plays at once (a cafe with a broken site AND a fresh GST registration is a
-- linkcreative target and a linkbooks target from a single crawl). Modelling
-- that split is what makes the cross-sell visible instead of theoretical.
create table public.companies (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  name text not null,                  -- trading name as we found it
  domain text,                         -- apex, lowercase, no scheme: "example.com.au"
  abn text,
  entity_type text,                    -- from ABR: individual | company | trust | ...
  industry text,                       -- ANZSIC description or our own label
  suburb text, state text, postcode text,
  phone text, email text,              -- only ever from conspicuous publication
  discovered_via text,                 -- maps | abr | ahrefs | referral | manual
  -- Relationship to the LINK group. NOT a suppression: an existing client is
  -- a warm cross-sell, not a cold target. Cold outreach is blocked when this
  -- is set; the record surfaces to the brand owner instead.
  relationship text check (relationship in ('client','past-client','partner','supplier')),
  relationship_brands text[],          -- which brands know them already
  notes text
);
create unique index companies_domain on public.companies (domain) where domain is not null;
create unique index companies_abn on public.companies (abn) where abn is not null;
create index companies_geo on public.companies (state, postcode);
create index companies_relationship on public.companies (relationship) where relationship is not null;

-- ---------------------------------------------------------------- signals
-- Append-only observations, same shape and spirit as lead_events: never
-- update, only observe again. History is the point — "DR 22 and flat for
-- three years" and "DR 22, was 31 last year" are different conversations,
-- and recency is what times an approach.
create table public.signals (
  id bigint generated always as identity primary key,
  observed_at timestamptz not null default now(),
  company_id uuid not null references public.companies (id) on delete cascade,
  source text not null,                -- ahrefs | crawl | abr | serp | manual
  kind text not null,                  -- 'ahrefs:dr' | 'crawl:no_https' | 'abr:gst_registered' | ...
  value_num numeric,                   -- when the signal is a number
  value_text text,                     -- when it is a string
  detail jsonb                         -- raw payload, verbatim, for later re-scoring
);
create index signals_company on public.signals (company_id, observed_at desc);
create index signals_kind on public.signals (kind, observed_at desc);

-- ---------------------------------------------------------------- plays
-- A play is one brand selling one thing to one kind of business with one
-- artifact. Keeping them as rows (not code) means a second play is config,
-- and the score/artifact of an old play stays readable after it changes.
create table public.plays (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  slug text not null unique,           -- 'creative-rebuild-for-rank'
  name text not null,
  brand text not null,                 -- linkcreative | linkbooks | linkadvisors | ...
  service_line text not null,          -- matches leads.service_line
  artifact text,                       -- which generator builds the gift
  owner_email text,                    -- the human who owes this play its calls
  weekly_cap int not null default 10,  -- hard ceiling on sends per week. Not advisory.
  active boolean not null default true,
  description text
);

-- ---------------------------------------------------------------- targets
-- company x play. Score and status live here, not on companies, so the same
-- business can be a strong creative target and a weak books target at once.
create table public.targets (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  company_id uuid not null references public.companies (id) on delete cascade,
  play_id bigint not null references public.plays (id) on delete cascade,
  -- Target lifecycle, distinct from the lead pipeline on purpose. A target
  -- that responds does not advance here; it becomes a lead and lands on
  -- 'converted'. 'rejected' is a decision with a reason, not a silence.
  status text not null default 'discovered'
    check (status in ('discovered','enriched','shortlisted','sent','converted','rejected')),
  score int,                           -- 0-100, see score_detail for the components
  score_detail jsonb,                  -- {authority, shortfall, fixability, proximity, disqualifiers[]}
  trigger text,                        -- what makes NOW the moment: 'abr:new_gst' | 'ads:started' | ...
  trigger_at timestamptz,
  owner_email text,                    -- the human who will make contact
  artifact_token text,                 -- tokenised audit URL slug
  artifact_built_at timestamptz,
  -- The human gate. An artifact does not go out until a person has read it
  -- and added one true sentence of their own. Enforced in the API, recorded
  -- here so the gate is auditable.
  human_note text,
  human_note_by text,
  rejected_reason text,
  unique (company_id, play_id)
);
create unique index targets_token on public.targets (artifact_token) where artifact_token is not null;
create index targets_play_status on public.targets (play_id, status, score desc nulls last);
create index targets_owner on public.targets (owner_email) where owner_email is not null;

-- ---------------------------------------------------------------- outreach
-- Every contact attempt, append-only. This table is the compliance record:
-- under the Spam Act the burden is on us to show the basis for each
-- electronic message, per message. actor_email is always a real person —
-- bots score, humans initiate, and nothing writes 'system' here.
create table public.outreach (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  target_id uuid not null references public.targets (id) on delete cascade,
  company_id uuid not null references public.companies (id) on delete cascade,
  actor_email text not null,
  channel text not null check (channel in ('phone','post','email','in-person','other')),
  -- Required for channel='email'. 'inferred:conspicuous' means the address was
  -- published openly, carried no no-unsolicited notice, and the message relates
  -- to the recipient's role. Recorded at send time because it cannot be
  -- reconstructed later.
  consent_basis text check (consent_basis in
    ('express','inferred:conspicuous','existing-customer','not-applicable:non-electronic')),
  artifact_url text,
  outcome text,                        -- reply | no-answer | callback | not-interested | opted-out
  detail text
);
create index outreach_target on public.outreach (target_id, created_at desc);
create index outreach_time on public.outreach (created_at desc);

-- ---------------------------------------------------------------- suppressions
-- Group-wide do-not-contact. Deliberately has no brand column: an opt-out from
-- one LINK brand is an opt-out from all of them. Checked before every send.
create table public.suppressions (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  scope text not null check (scope in ('domain','email','abn','phone')),
  value text not null,                 -- lowercased
  reason text not null,                -- opt-out | request | bounced | do-not-contact
  added_by text not null,
  unique (scope, value)
);

-- ---------------------------------------------------------------- the seam
-- A converted target's lead. Nullable: almost every lead has no target, and
-- that stays true — this is the exception path, not the norm.
alter table public.leads add column if not exists target_id uuid references public.targets (id);
create index if not exists leads_target on public.leads (target_id) where target_id is not null;

-- First play. Owner email is set in the dashboard once it exists; weekly_cap
-- is 10 because the constraint is the point — ten excellent sends beats five
-- thousand scored rows nobody calls.
insert into public.plays (slug, name, brand, service_line, artifact, weekly_cap, description) values
  ('creative-rebuild-for-rank', 'Rebuild for rank', 'linkcreative', 'creative', 'audit-onepager', 10,
   'Businesses with real accumulated authority (referring domains, longevity, reviews) squandered on a technically broken site. The gift is a one-page audit naming the competitor eating their queries and three fixes, two of which they can do themselves.');

alter table public.companies enable row level security;
alter table public.signals enable row level security;
alter table public.plays enable row level security;
alter table public.targets enable row level security;
alter table public.outreach enable row level security;
alter table public.suppressions enable row level security;
-- no anon policies on any table: service-role only (bypasses RLS)
