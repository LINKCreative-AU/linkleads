// Search Console client. No dependencies - a service-account JWT signed with
// node's crypto, exchanged for an access token. Ported from the same signer
// running in linkmarketing's GSC cron, which has been in production since
// July; this is the CommonJS version of it.
//
// Auth model: ONE LINK service account, added as a restricted user on each
// LINK property in Search Console. That manual step is the only thing between
// a deployed sync and real data.
//
// Env:
//   GSC_CLIENT_EMAIL   service-account JSON `client_email`
//   GSC_PRIVATE_KEY    service-account JSON `private_key` - keep the \n
//                      escapes when pasting into Vercel, they are unescaped here

const crypto = require('crypto');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';

const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

// Tokens last an hour; a sync run is minutes. Cached per warm lambda so a
// 20-property sweep does not mint 20 tokens.
let cached = { token: null, exp: 0 };

async function accessToken() {
  const clientEmail = process.env.GSC_CLIENT_EMAIL;
  const privateKey = process.env.GSC_PRIVATE_KEY;
  if (!clientEmail || !privateKey) return null;

  const now = Math.floor(Date.now() / 1000);
  if (cached.token && cached.exp > now + 60) return cached.token;

  const unsigned =
    b64u({ alg: 'RS256', typ: 'JWT' }) + '.' +
    b64u({ iss: clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 });
  const signature = crypto.createSign('RSA-SHA256')
    .update(unsigned)
    .sign(privateKey.replace(/\\n/g, '\n'), 'base64url');

  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${signature}`,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) {
    console.error('[gsc] token exchange failed:', r.status, await r.text().catch(() => ''));
    return null;
  }
  const json = await r.json().catch(() => null);
  if (!json || !json.access_token) return null;
  cached = { token: json.access_token, exp: now + 3300 };
  return cached.token;
}

// One searchAnalytics query. Returns [] rather than throwing on a property we
// cannot read - one misconfigured property must not fail the whole sweep.
async function query(property, body) {
  const token = await accessToken();
  if (!token) return null;                       // null = not configured, distinct from []
  const url = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}/searchAnalytics/query`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) {
    console.error(`[gsc] ${property}: ${r.status}`, await r.text().catch(() => ''));
    return [];
  }
  const json = await r.json().catch(() => null);
  return (json && json.rows) || [];
}

const isConfigured = () => Boolean(process.env.GSC_CLIENT_EMAIL && process.env.GSC_PRIVATE_KEY);

module.exports = { accessToken, query, isConfigured };
