// Reminder sweep - runs hourly via Vercel cron (vercel.json). Two checks:
//   1. unclaimed: status=new, no assignee, older than SLA_UNCLAIMED_HOURS  -> Slack ping
//   2. stale: open lead with no activity for SLA_STALE_DAYS               -> email owner + Slack
// Reminders are logged as lead_events so each lead is only nudged once per
// cooldown window, and the timeline shows the nudges.

const { sbGet, sbWrite, requireUser } = require('./_lib/config');
const { slack, email, leadLink } = require('./_lib/notify');

const HOUR = 3600e3;
const UNCLAIMED_H = Number(process.env.SLA_UNCLAIMED_HOURS || 4);
const STALE_D = Number(process.env.SLA_STALE_DAYS || 3);
const COOLDOWN_H = 24;

async function lastReminder(leadId, kind) {
  const rows = await sbGet(`lead_events?lead_id=eq.${leadId}&event=eq.reminder:${kind}&select=created_at&order=created_at.desc&limit=1`);
  return rows && rows[0] ? new Date(rows[0].created_at).getTime() : 0;
}
const logReminder = (leadId, kind, detail) =>
  sbWrite('lead_events', 'POST', { lead_id: leadId, actor_email: 'system', actor_name: 'LINK Leads', event: `reminder:${kind}`, detail });

module.exports = async (req, res) => {
  // Vercel sends Authorization: Bearer CRON_SECRET on cron invocations when
  // the env var exists. Also accept a logged-in dashboard user (manual run).
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (process.env.CRON_SECRET && auth !== process.env.CRON_SECRET) {
    if (!requireUser(req, res)) return;
  }
  try {
    const now = Date.now();
    const out = { unclaimed: 0, stale: 0 };

    const unclaimedSince = new Date(now - UNCLAIMED_H * HOUR).toISOString();
    const unclaimed = (await sbGet(`leads?status=eq.new&assignee_email=is.null&created_at=lt.${encodeURIComponent(unclaimedSince)}&select=id,site,name,email,service_line,created_at&order=created_at.asc&limit=50`)) || [];
    for (const l of unclaimed) {
      if (now - (await lastReminder(l.id, 'unclaimed')) < COOLDOWN_H * HOUR) continue;
      const age = Math.round((now - new Date(l.created_at)) / HOUR);
      await slack(`:rotating_light: *Unclaimed lead* - ${l.name || l.email || 'unknown'} (${l.site}${l.service_line ? ' · ' + l.service_line : ''}) has been sitting in triage for *${age}h*.\n<${leadLink(l.id)}|Claim it in LINK Leads>`);
      await logReminder(l.id, 'unclaimed', `Slack nudge - unclaimed for ${age}h`);
      out.unclaimed++;
    }

    const staleSince = new Date(now - STALE_D * 86400e3).toISOString();
    const stale = (await sbGet(`leads?status=in.(new,contacted,qualified)&assignee_email=not.is.null&last_activity_at=lt.${encodeURIComponent(staleSince)}&select=id,site,name,email,service_line,status,assignee_email,assignee_name,last_activity_at&order=last_activity_at.asc&limit=50`)) || [];
    for (const l of stale) {
      if (now - (await lastReminder(l.id, 'stale')) < COOLDOWN_H * HOUR) continue;
      const days = Math.round((now - new Date(l.last_activity_at)) / 86400e3);
      await email(l.assignee_email, `Lead going cold: ${l.name || l.email || 'unknown'} (${days} days quiet)`,
        `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:20px 8px;color:#0F0F10">
          <div style="font-size:22px;font-weight:800">link leads<span style="color:#1283eb">.</span></div>
          <p>Hi ${(l.assignee_name || '').split(' ')[0]},</p>
          <p><b>${l.name || l.email || 'A lead'}</b> (${l.site}${l.service_line ? ' · ' + l.service_line : ''}, status: ${l.status})
          has had no activity for <b>${days} days</b>. A quick note or status change clears this reminder.</p>
          <p style="margin:22px 0"><a href="${leadLink(l.id)}" style="background:#0F0F10;color:#fff;text-decoration:none;font-weight:700;padding:12px 24px;border-radius:99px">open the lead</a></p>
        </div>`);
      await logReminder(l.id, 'stale', `Email nudge to ${l.assignee_name || l.assignee_email} - quiet for ${days}d`);
      out.stale++;
    }

    return res.status(200).json({ ok: true, ...out });
  } catch (e) {
    console.error('cron:', e);
    return res.status(500).json({ error: 'cron sweep failed' });
  }
};
