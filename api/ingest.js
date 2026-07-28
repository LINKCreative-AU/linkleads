// Lead ingestion. POST, per-site key auth (Bearer header or body.key).
// This is the one endpoint every LINK site talks to.
//
// Body: { name, email, phone, message, form, service_line?, page_url,
//         referrer, utm_source..utm_content (or utm:{source,..}),
//         session_id, details? }
//
// Routing: first active routing rule (by position) matching site/form fills
// in the service line and owner. A payload-provided service_line wins over
// the rule's. No match -> triage (unassigned) + fallback notification.

const { sbGet, sbWrite, siteForKey } = require('./_lib/config');
const { notifyNewLead } = require('./_lib/notify');

const s = (v, max) => (v == null ? null : String(v).slice(0, max || 300).trim() || null);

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
      name: s(body.name, 200),
      email: s(body.email, 200),
      phone: s(body.phone, 60),
      message: s(body.message, 4000),
      details: body.details && typeof body.details === 'object'
        ? JSON.parse(JSON.stringify(body.details).slice(0, 8000)) : null,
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
