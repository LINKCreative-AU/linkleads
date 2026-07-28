// Dashboard stats. GET, Bearer auth. ?days=30
// Computed from the leads table (fine at this volume); includes the optional
// read-only Online Services summary tile when OS_SUMMARY_URL/KEY are set.

const { sbGet, requireUser } = require('./_lib/config');

const count = (arr, keyFn) => {
  const m = {};
  for (const x of arr) { const k = keyFn(x) || '(none)'; m[k] = (m[k] || 0) + 1; }
  return Object.entries(m).sort((a, b) => b[1] - a[1]);
};

module.exports = async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  try {
    const days = Math.min(parseInt((req.query || {}).days || '30', 10) || 30, 365);
    const sinceIso = new Date(Date.now() - days * 86400e3).toISOString();
    const leads = (await sbGet(`leads?created_at=gte.${encodeURIComponent(sinceIso)}&select=site,form,service_line,status,assignee_email,assignee_name,utm_source,utm_medium,utm_campaign,referrer,value_cents,created_at&order=created_at.desc&limit=2000`)) || [];

    const won = leads.filter((l) => l.status === 'won');
    const lost = leads.filter((l) => l.status === 'lost');
    const stats = {
      days,
      total: leads.length,
      byStatus: count(leads, (l) => l.status),
      bySite: count(leads, (l) => l.site),
      byService: count(leads, (l) => l.service_line),
      bySource: count(leads, (l) => l.utm_source || (l.referrer ? l.referrer.replace(/^https?:\/\//, '').split('/')[0] : null) || 'direct'),
      byCampaign: count(leads.filter((l) => l.utm_campaign), (l) => l.utm_campaign),
      byOwner: count(leads, (l) => l.assignee_name || l.assignee_email),
      unassigned: leads.filter((l) => !l.assignee_email && l.status !== 'won' && l.status !== 'lost').length,
      wonCount: won.length,
      lostCount: lost.length,
      wonValueCents: won.reduce((sum, l) => sum + (l.value_cents || 0), 0),
      conversion: won.length + lost.length ? Math.round((won.length / (won.length + lost.length)) * 100) : null,
    };

    // Optional Online Services bridge - a small summary endpoint on the
    // registration office portal. Degrades to null if unset or down.
    let os = null;
    if (process.env.OS_SUMMARY_URL) {
      try {
        const r = await fetch(process.env.OS_SUMMARY_URL, {
          headers: process.env.OS_SUMMARY_KEY ? { Authorization: `Bearer ${process.env.OS_SUMMARY_KEY}` } : {},
        });
        if (r.ok) os = await r.json();
      } catch (e) { console.error('os summary:', e.message); }
    }

    return res.status(200).json({ stats, os });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'stats failed - try again' });
  }
};
