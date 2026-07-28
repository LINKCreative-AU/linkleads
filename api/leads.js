// Lead feed. GET, Bearer auth.
//   ?status=..&site=..&assignee=..|__unassigned&q=..&limit=200    list
//   ?id=<uuid>                                                    detail (lead + timeline + visitor journey)
//   ?since=ISO                                                    lightweight new-lead poll for notifications

const { sbGet, requireUser } = require('./_lib/config');

module.exports = async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  try {
    const q = req.query || {};

    if (q.since) {
      const fresh = (await sbGet(`leads?created_at=gt.${encodeURIComponent(q.since)}&select=id,site,name,service_line,created_at&order=created_at.desc&limit=20`)) || [];
      return res.status(200).json({
        count: fresh.length,
        latest: fresh.slice(0, 5),
      });
    }

    if (q.id) {
      const lead = ((await sbGet(`leads?id=eq.${encodeURIComponent(q.id)}&select=*`)) || [])[0];
      if (!lead) return res.status(404).json({ error: 'lead not found' });
      const events = (await sbGet(`lead_events?lead_id=eq.${lead.id}&select=*&order=created_at.desc&limit=200`)) || [];
      let journey = [];
      if (lead.session_id) {
        journey = (await sbGet(`usage_events?session_id=eq.${encodeURIComponent(lead.session_id)}&select=created_at,type,path,detail&order=created_at.asc&limit=300`)) || [];
      }
      return res.status(200).json({ lead, events, journey });
    }

    const limit = Math.min(parseInt(q.limit || '200', 10) || 200, 500);
    const parts = [`select=*`, `order=created_at.desc`, `limit=${limit}`];
    if (q.status) parts.push(`status=eq.${encodeURIComponent(q.status)}`);
    if (q.site && q.site !== 'all') parts.push(`site=eq.${encodeURIComponent(q.site)}`);
    if (q.assignee === '__unassigned') parts.push('assignee_email=is.null');
    else if (q.assignee) parts.push(`assignee_email=eq.${encodeURIComponent(q.assignee)}`);
    let leads = (await sbGet(`leads?${parts.join('&')}`)) || [];

    if (q.q) {
      const needle = String(q.q).toLowerCase();
      leads = leads.filter((l) =>
        [l.name, l.email, l.phone, l.message, l.service_line, l.utm_campaign]
          .some((v) => v && String(v).toLowerCase().includes(needle)));
    }
    return res.status(200).json({ leads, serverTime: new Date().toISOString() });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'lead fetch failed - try again' });
  }
};
