-- LINK Leads — run once in the LINK Leads Supabase project's SQL editor.
-- Service-role access only; the browser never talks to Supabase directly.

create table public.users (
  id uuid primary key,
  created_at timestamptz not null default now(),
  email text not null unique,
  full_name text not null,
  role text not null default 'team' check (role in ('admin','team')),
  pass_hash text not null,
  pass_salt text not null,
  must_change_password boolean not null default true,
  last_login_at timestamptz
);

-- One row per lead, pushed in by the sites via /api/ingest.
-- Attribution is captured at submit time - it cannot be reconstructed later.
create table public.leads (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  site text not null,                -- which LINK site sent it (matches the ingest key)
  form text,                         -- which form on that site
  service_line text,                 -- creative | marketing | books | advisors | living | ...
  name text,
  email text,
  phone text,
  message text,
  details jsonb,                     -- any extra fields the form sends, verbatim
  page_url text,
  referrer text,
  utm_source text, utm_medium text, utm_campaign text, utm_term text, utm_content text,
  session_id text,                   -- joins to usage_events for the visitor journey
  status text not null default 'new'
    check (status in ('new','contacted','qualified','won','lost')),
  assignee_email text,
  assignee_name text,
  value_cents bigint,                -- estimated/actual deal value, set by the owner
  last_activity_at timestamptz not null default now()
);
create index leads_created on public.leads (created_at desc);
create index leads_status on public.leads (status);
create index leads_assignee on public.leads (assignee_email);
create index leads_site on public.leads (site);
create index leads_session on public.leads (session_id);

-- Append-only timeline; the audit trail and the source for stats/reminders.
create table public.lead_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  lead_id uuid not null references public.leads (id) on delete cascade,
  actor_email text not null,         -- 'system' for ingest/cron events
  actor_name text,
  event text not null,               -- 'created' | 'assigned' | 'status:<x>' | 'note' | 'value' | 'reminder:<x>'
  detail text
);
create index lead_events_lead on public.lead_events (lead_id, created_at desc);
create index lead_events_time on public.lead_events (created_at desc);

-- Routing: first active rule (by position) whose site/form match wins.
-- null site or form = match any. A rule may set the service line, the owner,
-- or both; leads that match no rule land in triage (unassigned).
create table public.routing_rules (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  position int not null default 100,
  site text,                         -- null = any site
  form text,                         -- null = any form
  service_line text,
  assignee_email text,
  assignee_name text,
  active boolean not null default true
);

-- Seed the service lines James named. Owner emails are set in the dashboard
-- (routing panel) - until then matching leads get the service line + triage.
insert into public.routing_rules (position, site, service_line, assignee_name) values
  (10, 'linkcreative',  'creative',  'Mulu'),
  (20, 'linkmarketing', 'marketing', 'David'),
  (30, 'linkbooks',     'books',     'Day One'),
  (40, 'linkadvisors',  'advisors',  null);

-- Session tracker events (t.js) - structure only, never field values.
create table public.usage_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  site text not null,
  session_id text not null,
  device text,
  type text not null,
  path text,
  detail jsonb
);
create index usage_events_session on public.usage_events (session_id, created_at);
create index usage_events_time on public.usage_events (created_at desc);

alter table public.users enable row level security;
alter table public.leads enable row level security;
alter table public.lead_events enable row level security;
alter table public.routing_rules enable row level security;
alter table public.usage_events enable row level security;
-- no anon policies on any table: service-role only (bypasses RLS)
