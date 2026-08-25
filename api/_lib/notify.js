// Notifications: Slack (doorbell) + Resend (internal email). Both optional -
// missing env vars degrade to console logging, a lead is never silently lost.

const { LEADS_URL } = require('./config');

const EMAIL_FROM = process.env.EMAIL_FROM || 'LINK Leads <onboarding@resend.dev>';

async function slack(text) {
  const hook = process.env.SLACK_LEADS_WEBHOOK;
  if (!hook) { console.log('[slack not configured]', text.slice(0, 200)); return; }
  await fetch(hook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  }).catch((e) => console.error('[slack failed]', e.message));
}

async function email(to, subject, html) {
  const key = process.env.RESEND_API_KEY;
  if (!key || !to) { console.log('[email not configured/skipped]', subject); return; }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: EMAIL_FROM, to, subject, html }),
  }).catch((e) => ({ ok: false, text: async () => e.message }));
  if (!r.ok) console.error('[email failed]', subject, await r.text().catch(() => ''));
}

const leadLink = (id) => `${LEADS_URL}/#lead=${id}`;

// Shared summary block used by Slack + email notifications.
function leadSummary(lead) {
  const rows = [
    ['Site', lead.site], ['Form', lead.form], ['Service', lead.service_line],
    ['Name', lead.name], ['Email', lead.email], ['Phone', lead.phone],
    ['Page', lead.page_url], ['Source', [lead.utm_source, lead.utm_medium, lead.utm_campaign].filter(Boolean).join(' / ') || lead.referrer],
  ].filter(([, v]) => v);
  return rows;
}

async function notifyNewLead(lead) {
  const rows = leadSummary(lead);
  const who = lead.assignee_name ? `assigned to *${lead.assignee_name}*` : '*unrouted - in triage*';
  await slack(
    `:link: *New lead - ${lead.name || lead.email || 'unknown'}* (${who})\n` +
    rows.map(([k, v]) => `*${k}:* ${v}`).join('\n') +
    `\n<${leadLink(lead.id)}|Open in LINK Leads>`
  );
  const to = lead.assignee_email || process.env.LEADS_FALLBACK_TO;
  if (to) {
    await email(to, `New lead: ${lead.name || lead.email || 'unknown'} (${lead.site})`,
      `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:20px 8px;color:#0F0F10">
        <div style="font-size:22px;font-weight:800">link leads<span style="color:#1283eb">.</span></div>
        <p>${lead.assignee_email ? 'A new lead has been assigned to you.' : 'A new lead arrived with no routing rule - it needs triage.'}</p>
        <table style="font-size:14px;border-collapse:collapse">${rows.map(([k, v]) =>
          `<tr><td style="padding:3px 12px 3px 0;color:#666">${k}</td><td style="padding:3px 0"><b>${String(v)}</b></td></tr>`).join('')}
        </table>
        <p style="margin:22px 0"><a href="${leadLink(lead.id)}" style="background:#0F0F10;color:#fff;text-decoration:none;font-weight:700;padding:12px 24px;border-radius:99px">open the lead</a></p>
      </div>`);
  }
}

/* A site pushing an update on a lead that already exists.

   Slack only, and only when the site said what changed. The doorbell is worth
   ringing for "they paid" and not worth ringing for a webhook replay that
   carried nothing new, and the timeline in the dashboard records every update
   either way. No email: the owner already has the lead, and a second inbox
   entry per payment is how a notification channel gets muted. */
async function notifyLeadUpdate(lead, note) {
  if (!note) return;
  const who = lead.assignee_name ? `owner *${lead.assignee_name}*` : '*in triage*';
  await slack(
    `:arrows_counterclockwise: *Lead update - ${lead.name || lead.email || 'unknown'}* (${lead.site}, ${who})\n` +
    `${note}\n<${leadLink(lead.id)}|Open in LINK Leads>`
  );
}

module.exports = { slack, email, leadLink, notifyNewLead, notifyLeadUpdate };
