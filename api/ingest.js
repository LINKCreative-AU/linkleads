// Lead ingestion. POST, per-site key auth (Bearer header or body.key).
// This is the one endpoint every LINK site talks to.
//
// Body: { name, email, phone, message, form, service_line?, page_url,
//         referrer, utm_source..utm_content (or utm:{source,..}),
//         session_id, details?, external_id?, value_cents?, note? }
//
// Routing: first active routing rule (by position) matching site/form fills
// in the service line and owner. A payload-provided service_line wins over
// the rule's. No match -> triage (unassigned) + fallback notification.
//
// IDEMPOTENCY, and why it exists. The marketing sites push once, from a
// contact form, and a duplicate would be a nuisance. The transactional sites
// (DASPA, ABN Assist) push the same person more than once by design: once when
// the application is submitted, again when Stripe confirms the payment, and
// possibly again when a retried webhook replays an event Stripe has already
// delivered. Without a key of their own those become three leads for one
// customer, and the pipeline counts a single order three times.
//
// So a site may send `external_id` — its own order or claim id. The first push
// creates the lead; every later push with the same (site, external_id) updates
// the one that exists and appends a timeline event instead of making another.
// See supabase/2026-08-24-external-id.sql for the unique index that backs it.
//
// An update carries facts, never pipeline state. It may correct the name, the
// phone, the details blob and the deal value, because those come from the site
// and the site is the authority on them. It never touches `status`, the
// assignee or `last_activity_at`: those belong to whoever is working the lead,
// and a payment landing is not the owner doing something about it. Bumping
// last_activity_at here would silence exactly the "this has gone quiet"
// reminder that the payment makes more urgent.

const { sbGet, sbWrite, siteForKey } = require('./_lib/config');
const { notifyNewLead, notifyLeadUpdate } = require('./_lib/notify');

const s = (v, max) => (v == null ? null : String(v).slice(0, max || 300).trim() || null);
const cents = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : null);

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || body.key;
    const site = siteForKey(key);
    if (!site) return res.status(401).json({ error: 'bad ingest key' });

    const utm = body.utm && typeof body.utm === 'object' ? body.utm : {};
    const lead = {
      site,
      form: s(body.form, 120),
      service_line: s(body.service_line, 60),
      external_id: s(body.external_id, 120),
      name: s(body.name, 200),
      email: s(body.email, 200),
      phone: s(body.phone, 60),
      message: s(body.message, 4000),
      details: body.details && typeof body.details === 'object'
        ? JSON.parse(JSON.stringify(body.details).slice(0, 8000)) : null,
      value_cents: cents(body.value_cents),
      page_url: s(body.page_url, 500),
      referrer: s(body.referrer, 500),
      utm_source: s(body.utm_source || utm.source, 120),
      utm_medium: s(body.utm_medium || utm.medium, 120),
      utm_campaign: s(body.utm_campaign || utm.campaign, 200),
      utm_term: s(body.utm_term || utm.term, 200),
      utm_content: s(body.utm_content || utm.content, 200),
      session_id: s(body.session_id, 40),
    };
    if (!lead.name && !lead.email && !lead.phone) {
      return res.status(400).json({ error: 'need at least a name, email or phone' });
    }
    const note = s(body.note, 500);

    // ---- already here? then this is an update, not a new lead
    if (lead.external_id) {
      const found = await sbGet(
        `leads?site=eq.${encodeURIComponent(site)}` +
        `&external_id=eq.${encodeURIComponent(lead.external_id)}` +
        '&select=id,name,email,service_line,status,assignee_email,assignee_name&limit=1');
      const existing = found && found[0];
      if (existing) {
        // Only what arrived, and only the facts. A push that omits a field is
        // saying nothing about it, not saying it is empty — the second push of
        // an order carries the payment and little else, and a blind overwrite
        // would blank the name and phone the first push captured.
        const patch = {};
        for (const f of ['form', 'name', 'email', 'phone', 'message', 'details', 'value_cents',
          'page_url', 'referrer', 'utm_source', 'utm_medium', 'utm_campaign',
          'utm_term', 'utm_content', 'session_id']) {
          if (lead[f] != null) patch[f] = lead[f];
        }
        // The service line is the site's to state on a first push and the
        // routing rule's to fill; on an update, only fill a hole.
        if (lead.service_line && !existing.service_line) patch.service_line = lead.service_line;

        if (Object.keys(patch).length) {
          await sbWrite(`leads?id=eq.${existing.id}`, 'PATCH', patch);
        }
        await sbWrite('lead_events', 'POST', {
          lead_id: existing.id, actor_email: 'system', actor_name: 'LINK Leads',
          event: 'updated', detail: note || `${site} sent an update for ${lead.external_id}`,
        });

        notifyLeadUpdate({ ...existing, ...patch, site, external_id: lead.external_id }, note)
          .catch((e) => console.error('[notify failed]', e.message));

        return res.status(200).json({ ok: true, id: existing.id, updated: true });
      }
    }

    // ---- routing
    const rules = (await sbGet('routing_rules?active=eq.true&select=*&order=position.asc')) || [];
    const rule = rules.find((r) =>
      (!r.site || r.site === lead.site) && (!r.form || r.form === lead.form));
    if (rule) {
      lead.service_line = lead.service_line || rule.service_line || null;
      if (rule.assignee_email) {
        lead.assignee_email = rule.assignee_email.toLowerCase();
        lead.assignee_name = rule.assignee_name || rule.assignee_email;
      }
    }

    const [row] = await sbWrite('leads', 'POST', lead, 'return=representation');

    const events = [{
      lead_id: row.id, actor_email: 'system', actor_name: 'LINK Leads',
      event: 'created', detail: `Lead arrived from ${site}${lead.form ? ` (${lead.form})` : ''}`,
    }];
    if (lead.assignee_email) events.push({
      lead_id: row.id, actor_email: 'system', actor_name: 'LINK Leads',
      event: 'assigned', detail: `Auto-routed to ${lead.assignee_name} (rule #${rule.id})`,
    });
    await sbWrite('lead_events', 'POST', events);

    // Notification failures must never fail the ingest - the lead is stored.
    notifyNewLead(row).catch((e) => console.error('[notify failed]', e.message));

    return res.status(200).json({ ok: true, id: row.id });
  } catch (e) {
    console.error('ingest:', e);
    return res.status(500).json({ error: 'ingest failed' });
  }
};
