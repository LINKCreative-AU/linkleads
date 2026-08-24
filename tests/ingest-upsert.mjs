/* Ingest idempotency. Runs the real api/ingest.js against a stub PostgREST, so
   what is asserted is the exact JSON that would go over the wire.

   The thing under test is the one that costs money to get wrong: DASPA and ABN
   Assist push the same customer at submission and again at payment, and Stripe
   replays webhooks. Three pushes must be one lead. */
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log((c ? '  ok   ' : '  FAIL ') + m); };

process.env.LEADS_SUPABASE_URL = 'https://stub.supabase.co';
process.env.LEADS_SUPABASE_KEY = 'service-role-stub';
process.env.LEADS_INGEST_KEYS = 'daspa:llk_daspa,abnassist:llk_abn';

// ---- stub PostgREST with just enough memory to model one table + its events
let leads = [];
let events = [];
let seq = 0;
const calls = [];

globalThis.fetch = async (url, opts) => {
  const method = (opts && opts.method) || 'GET';
  const body = opts && opts.body ? JSON.parse(opts.body) : null;
  calls.push({ url, method, body });
  const j = (o) => ({ ok: true, status: 200, text: async () => JSON.stringify(o), json: async () => o });

  if (url.includes('/rest/v1/routing_rules')) return j([]);

  if (url.includes('/rest/v1/leads')) {
    if (method === 'POST') {
      const row = { id: `lead-${++seq}`, status: 'new', last_activity_at: 'T0', ...body };
      leads.push(row);
      return j([row]);
    }
    if (method === 'PATCH') {
      const id = decodeURIComponent(url.split('id=eq.')[1].split('&')[0]);
      const row = leads.find((l) => l.id === id);
      Object.assign(row, body);
      return j([row]);
    }
    // GET: site + external_id lookup
    const site = decodeURIComponent((url.match(/site=eq\.([^&]+)/) || [])[1] || '');
    const ext = decodeURIComponent((url.match(/external_id=eq\.([^&]+)/) || [])[1] || '');
    return j(leads.filter((l) => l.site === site && l.external_id === ext));
  }

  if (url.includes('/rest/v1/lead_events')) {
    events.push(...(Array.isArray(body) ? body : [body]));
    return j(null);
  }
  if (url.includes('hooks.slack.com')) return j({});
  throw new Error(`unexpected fetch: ${url}`);
};

const ingest = require('../api/ingest.js');

function res() {
  const out = {};
  const r = {
    setHeader() {},
    status(code) { out.code = code; return r; },
    json(payload) { out.body = payload; return r; },
    end() { return r; },
  };
  r.out = out;
  return r;
}
const post = async (key, body) => {
  const r = res();
  await ingest({ method: 'POST', headers: { authorization: `Bearer ${key}` }, body }, r);
  return r.out;
};

// ---------------------------------------------------------------- run
console.log('\ningest — a new lead');
let a = await post('llk_daspa', {
  form: 'dasp-claim', external_id: 'claim-1',
  name: 'Aiko Tanaka', email: 'aiko@example.com', phone: '+81 90 1234 5678',
  details: { visa_subclass: '417' },
});
ok(a.code === 200 && a.body.ok, 'accepted');
ok(leads.length === 1, 'one lead stored');
ok(leads[0].external_id === 'claim-1', 'external_id kept');
ok(!a.body.updated, 'reported as a create, not an update');
ok(events.some((e) => e.event === 'created'), 'timeline has the created event');

console.log('\nthe payment push — same claim, minutes later');
let b = await post('llk_daspa', {
  form: 'dasp-claim', external_id: 'claim-1',
  email: 'aiko@example.com', value_cents: 16390, note: 'Payment received — $163.90',
});
ok(b.code === 200 && b.body.updated === true, 'reported as an update');
ok(b.body.id === a.body.id, 'same lead id back');
ok(leads.length === 1, 'still one lead, not two');
ok(leads[0].value_cents === 16390, 'deal value written');
ok(leads[0].name === 'Aiko Tanaka', 'the name the first push captured survives an update that omits it');
ok(leads[0].phone === '+81 90 1234 5678', 'so does the phone');
ok(events.some((e) => e.event === 'updated' && /Payment received/.test(e.detail)), 'timeline has the update');

console.log('\nthe replayed webhook — Stripe is not sure the last one landed');
const before = JSON.stringify(leads);
let c = await post('llk_daspa', {
  form: 'dasp-claim', external_id: 'claim-1', email: 'aiko@example.com', value_cents: 16390,
});
ok(c.body.updated === true && leads.length === 1, 'still one lead');
ok(JSON.stringify(leads) === before, 'nothing about the lead changed');

console.log('\npipeline state belongs to the owner, not to the site');
leads[0].status = 'contacted';
leads[0].assignee_email = 'juan@example.com';
await post('llk_daspa', {
  form: 'dasp-claim', external_id: 'claim-1', email: 'aiko@example.com',
  status: 'new', assignee_email: 'someone@else.com', last_activity_at: 'T99',
});
ok(leads[0].status === 'contacted', 'status untouched by a site push');
ok(leads[0].assignee_email === 'juan@example.com', 'assignee untouched');
ok(leads[0].last_activity_at === 'T0', 'last_activity_at untouched, so the stale nudge still fires');

console.log('\nthe same external_id from a different site is a different lead');
await post('llk_abn', { form: 'abn-order', external_id: 'claim-1', name: 'Sam', email: 's@example.com' });
ok(leads.length === 2, 'two leads');
ok(leads[1].site === 'abnassist', 'second one is ABN Assist');

console.log('\nno external_id — the marketing-site shape, unchanged');
await post('llk_abn', { form: 'contact', name: 'Pat', email: 'pat@example.com' });
await post('llk_abn', { form: 'contact', name: 'Pat', email: 'pat@example.com' });
ok(leads.length === 4, 'two contact submissions are two leads: nothing to dedupe on');

console.log('\nbad key');
const bad = await post('not-a-key', { name: 'x' });
ok(bad.code === 401, 'refused');

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
