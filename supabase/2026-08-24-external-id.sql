-- LINK Leads — give a lead the id its own site knows it by, and route the two
-- Australian Registration Office sites.
--
-- Run once in the LINK Leads Supabase project's SQL editor. Safe to re-run.
--
-- WHY. DASPA and ABN Assist are transactional: the same customer is pushed at
-- submission and again when Stripe confirms payment, and Stripe replays a
-- webhook it is not sure landed. Three pushes, one customer. `external_id` is
-- the site's own claim or order id, and the unique index below is what turns a
-- second push into an update of the first rather than a second lead. See the
-- comment at the top of api/ingest.js.
--
-- Partial index, not a plain unique constraint: the marketing sites send no
-- external_id at all, and in SQL every NULL is distinct from every other NULL,
-- so an unfiltered unique index would work today and silently stop protecting
-- anything the day someone sent an empty string.

alter table public.leads add column if not exists external_id text;

create unique index if not exists leads_site_external
  on public.leads (site, external_id)
  where external_id is not null;

-- ---------------------------------------------------------------- routing
-- The ARO sites are their own service lines. No assignee: the registration
-- office team works the queue in the Online Services portal, so these land in
-- triage on purpose and LEADS_FALLBACK_TO hears about them until someone in
-- the routing panel says otherwise.
--
-- Guarded by NOT EXISTS on the site rather than by ON CONFLICT, because
-- routing_rules has no natural key to conflict on and re-running this must not
-- stack up duplicate rules.
insert into public.routing_rules (position, site, service_line, assignee_name)
select 50, 'daspa', 'dasp', null
where not exists (select 1 from public.routing_rules where site = 'daspa');

insert into public.routing_rules (position, site, service_line, assignee_name)
select 60, 'abnassist', 'abn', null
where not exists (select 1 from public.routing_rules where site = 'abnassist');
