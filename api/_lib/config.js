// LINK Leads — shared config, Supabase helpers, auth/session.
//
// One central Supabase project owns everything; the sites push leads in via
// /api/ingest with per-site keys. No key ever reaches a browser - every
// dashboard request goes through /api with a signed session token.
//
// Env vars (Vercel):
//   LEADS_SUPABASE_URL / LEADS_SUPABASE_KEY   the LINK Leads project (service role)
//   LEADS_INGEST_KEYS                         "site:key,site:key" e.g. "linkadvisors:llk_abc,linkcreative:llk_def"
//   SETUP_SECRET                              guards the one-time user bootstrap
//   LEADS_SESSION_SECRET                      optional; session signing (falls back to a hash of the supabase key)
//   LEADS_URL                                 dashboard URL, default https://leads.link.com.au
//   SLACK_LEADS_WEBHOOK                       incoming-webhook for the leads channel (optional)
//   RESEND_API_KEY / EMAIL_FROM               internal notification email (optional)
//   LEADS_FALLBACK_TO                         email for unrouted/triage leads (optional)
//   CRON_SECRET                               Vercel sends it on cron invocations when set
//   SLA_UNCLAIMED_HOURS / SLA_STALE_DAYS      reminder thresholds, default 4h / 3d

const crypto = require('crypto');

const DB = { url: process.env.LEADS_SUPABASE_URL, key: process.env.LEADS_SUPABASE_KEY };
const LEADS_URL = process.env.LEADS_URL || 'https://leads.link.com.au';

const PIPELINE = ['new', 'contacted', 'qualified', 'won', 'lost'];

// "site:key,site:key" -> { site: key }. The site half doubles as the tracker
// allowlist and the site label on every lead.
function ingestSites() {
  const map = {};
  for (const pair of String(process.env.LEADS_INGEST_KEYS || '').split(',')) {
    const i = pair.indexOf(':');
    if (i > 0) map[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return map;
}
function siteForKey(key) {
  if (!key) return null;
  for (const [site, k] of Object.entries(ingestSites())) if (k === key) return site;
  return null;
}

// ---------------------------------------------------------------- supabase REST
const sbHeaders = (extra) => ({
  'Content-Type': 'application/json',
  apikey: DB.key,
  Authorization: `Bearer ${DB.key}`,
  ...extra,
});
async function sbGet(path) {
  const r = await fetch(`${DB.url}/rest/v1/${path}`, { headers: sbHeaders() });
  if (!r.ok) throw new Error(`supabase get ${path.split('?')[0]}: ${r.status} ${await r.text()}`);
  return r.json();
}
async function sbWrite(path, method, body, prefer) {
  const r = await fetch(`${DB.url}/rest/v1/${path}`, {
    method, headers: sbHeaders({ Prefer: prefer || 'return=minimal' }), body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`supabase ${method} ${path.split('?')[0]}: ${r.status} ${await r.text()}`);
  return prefer && prefer.includes('representation') ? r.json() : null;
}

// ---------------------------------------------------------------- auth
const SECRET = process.env.LEADS_SESSION_SECRET
  ? crypto.createHash('sha256').update(process.env.LEADS_SESSION_SECRET).digest()
  : crypto.createHash('sha256').update(String(DB.key) + ':link-leads-v1').digest();

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const hashPass = (password, salt) => crypto.scryptSync(String(password), salt, 64).toString('hex');

function sign(payload, ttlSec) {
  const body = b64u(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec }));
  return `${body}.${b64u(crypto.createHmac('sha256', SECRET).update(body).digest())}`;
}
function verify(token) {
  try {
    const [body, sig] = String(token).split('.');
    const expect = b64u(crypto.createHmac('sha256', SECRET).update(body).digest());
    const a = Buffer.from(sig, 'utf8'); const b = Buffer.from(expect, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch { return null; }
}

// Every dashboard API route calls this; returns {email, name, role} or sends 401 itself.
function requireUser(req, res) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) { res.status(401).json({ error: 'no session token on request' }); return null; }
  const payload = verify(token);
  if (!payload) {
    let reason = 'bad signature';
    try {
      const body = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
      if (body.exp && body.exp < Date.now() / 1000) reason = 'expired';
    } catch { reason = 'malformed'; }
    res.status(401).json({ error: `session rejected (${reason}) - log in again` });
    return null;
  }
  return payload;
}
const requireAdmin = (req, res) => {
  const user = requireUser(req, res);
  if (user && user.role !== 'admin') { res.status(403).json({ error: 'admin only' }); return null; }
  return user;
};

module.exports = {
  DB, LEADS_URL, PIPELINE, ingestSites, siteForKey,
  sbGet, sbWrite, hashPass, sign, verify, requireUser, requireAdmin,
};
