// Routing rules. GET (any user) lists rules; POST (admin) edits them.
//   { action: 'save', rule: { id?, position, site, form, service_line, assignee_email, assignee_name, active } }
//   { action: 'delete', id }
//
// First active rule by position whose site/form match wins at ingest time.

const { sbGet, sbWrite, requireUser, requireAdmin } = require('./_lib/config');

const s = (v, max) => (v == null || v === '' ? null : String(v).slice(0, max).trim() || null);

module.exports = async (req, res) => {
  try {
    if (req.method === 'GET') {
      const user = requireUser(req, res); if (!user) return;
      const rules = (await sbGet('routing_rules?select=*&order=position.asc')) || [];
      return res.status(200).json({ rules });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
    const admin = requireAdmin(req, res); if (!admin) return;
    const { action } = req.body || {};

    if (action === 'save') {
      const r = req.body.rule || {};
      const body = {
        position: Number.isFinite(Number(r.position)) ? Math.round(Number(r.position)) : 100,
        site: s(r.site, 60),
        form: s(r.form, 120),
        service_line: s(r.service_line, 60),
        assignee_email: s(r.assignee_email, 200) && String(r.assignee_email).toLowerCase(),
        assignee_name: s(r.assignee_name, 120),
        active: r.active !== false,
      };
      if (!body.service_line && !body.assignee_email) {
        return res.status(400).json({ error: 'a rule needs a service line or an owner (or both)' });
      }
      if (r.id) await sbWrite(`routing_rules?id=eq.${encodeURIComponent(r.id)}`, 'PATCH', body);
      else await sbWrite('routing_rules', 'POST', body);
      return res.status(200).json({ ok: true });
    }
    if (action === 'delete') {
      if (!req.body.id) return res.status(400).json({ error: 'id required' });
      await sbWrite(`routing_rules?id=eq.${encodeURIComponent(req.body.id)}`, 'DELETE');
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'unknown action' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'routing update failed - try again' });
  }
};
