// Pipeline actions on a lead. POST, Bearer auth.
//   { id, action: 'take' }                        assign to yourself
//   { id, action: 'assign', assignee, name }      assign to a teammate
//   { id, action: 'status', status }              new|contacted|qualified|won|lost
//   { id, action: 'note', note }                  timeline note
//   { id, action: 'value', value_cents }          set estimated/actual deal value
//   { id, action: 'service', service_line }       correct the service line
//
// Everything is an event - the timeline is the audit trail.

const { PIPELINE, sbGet, sbWrite, requireUser } = require('./_lib/config');

module.exports = async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
  try {
    const { id, action } = req.body || {};
    if (!id) return res.status(400).json({ error: 'lead id required' });
    const lead = ((await sbGet(`leads?id=eq.${encodeURIComponent(id)}&select=id`)) || [])[0];
    if (!lead) return res.status(404).json({ error: 'lead not found' });

    const patch = { last_activity_at: new Date().toISOString() };
    let event = null, detail = null;

    if (action === 'take') {
      patch.assignee_email = user.email; patch.assignee_name = user.name;
      event = 'assigned'; detail = `${user.name} took this lead`;
    } else if (action === 'assign') {
      const assignee = String(req.body.assignee || '').toLowerCase();
      if (!assignee) return res.status(400).json({ error: 'assignee required' });
      patch.assignee_email = assignee; patch.assignee_name = req.body.name || assignee;
      event = 'assigned'; detail = `${user.name} assigned to ${patch.assignee_name}`;
    } else if (action === 'status') {
      const status = String(req.body.status || '');
      if (!PIPELINE.includes(status)) return res.status(400).json({ error: 'bad status' });
      patch.status = status;
      event = `status:${status}`; detail = `${user.name} moved to ${status}`;
    } else if (action === 'note') {
      const note = String(req.body.note || '').trim().slice(0, 2000);
      if (!note) return res.status(400).json({ error: 'empty note' });
      event = 'note'; detail = note;
    } else if (action === 'value') {
      const cents = Math.round(Number(req.body.value_cents));
      if (!Number.isFinite(cents) || cents < 0) return res.status(400).json({ error: 'bad value' });
      patch.value_cents = cents;
      event = 'value'; detail = `${user.name} set value to $${(cents / 100).toLocaleString('en-AU')}`;
    } else if (action === 'service') {
      const line = String(req.body.service_line || '').trim().slice(0, 60);
      if (!line) return res.status(400).json({ error: 'service line required' });
      patch.service_line = line;
      event = 'service'; detail = `${user.name} set service line to ${line}`;
    } else {
      return res.status(400).json({ error: 'unknown action' });
    }

    await sbWrite(`leads?id=eq.${encodeURIComponent(id)}`, 'PATCH', patch);
    await sbWrite('lead_events', 'POST', {
      lead_id: id, actor_email: user.email, actor_name: user.name, event, detail,
    });
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'action failed - try again' });
  }
};
