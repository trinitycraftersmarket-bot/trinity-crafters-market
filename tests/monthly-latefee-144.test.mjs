// §144 — Monthly-billing late fees + Paid cash (Scott's rules, Dec 17,
// 2026). Builds on §46's ladder and §139's Stripe resend mechanics:
//
//   1. Due on the 1st — add-bill, the monthly 'create' action and the
//      Bill All run default due_date to the billing period's 1st when
//      no explicit due date is given (explicit wins; existing bills
//      are never rewritten).
//   2. Automatic $10 late fee — the hourly maintenance sweep's monthly
//      ladder applies late_fee=1000 ONCE when today (America/New_York)
//      is more than 3 days past due_date (due Jan 1 → fee Jan 4),
//      balance > 0, status not paid/cancelled, fee not already
//      applied, bill not exempt. Partial payment does not dodge it.
//      A hand-set fee counts as already-feed and is never stomped.
//      Audit: 'late fee applied'.
//   3. Stripe collectibility — a bill with an OPEN Stripe invoice
//      gets it void-and-resent at the corrected total when the fee
//      lands (audit 'stripe invoice resent for late fee'); a Stripe
//      failure is audited and never blocks the fee.
//   4. Exempt late fee (button) — Scott's approved extension: before
//      the fee, it never applies; after, exempting clears it as a
//      waiver (late_fee_waived_at) and resends the Stripe invoice at
//      the lower total. Optional promised pay date. Audit:
//      'late fee exempted'.
//   5. Void late fee (button, distinct from exempt) — removes a fee
//      charged in error (late_fee_voided_at keeps the sweep from
//      re-applying it), resends Stripe at the lower total. Audit:
//      'late fee voided'.
//   6. Paid cash (button on every unpaid bill) — one tap records a
//      vendor_payments row for the FULL balance with method 'Cash'
//      through the existing record-payment machinery. An open Stripe
//      invoice is deliberately left alone.
//
// §144 supersedes §46's fee terms ($25 on the 3rd); the §46 file's
// pins/fixtures were updated to the revised terms, and this file pins
// the §144-specific behavior. Behavioral tests run the REAL
// maintenance sweep and the REAL monthly-invoices handler against
// PGlite, with the REAL server/stripe.mjs driven by a fetch stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');
const SWEEP = read('netlify/functions/maintenance.mjs');
const MI = read('netlify/functions/monthly-invoices.mjs');
const STRIPE = read('server/stripe.mjs');
const BILLING = read('public/v2/js/billing.js');
const CLASSIC = read('public/organizer-tools.js');
const VENDORS = read('public/v2/js/vendors.js');
const CODIFY = read('database/codify-live-schema.sql');

process.env.STRIPE_SECRET_KEY = 'sk_test_144_stub';
const stripeReal = await import(join(root, 'server/stripe.mjs'));
globalThis.__stripe = stripeReal;

// ---------------------------------------------------------------- static pins
test('§144: the sweep fee rung — $10 on the 4th, once, guarded, before the cancel rung, Stripe refreshed', () => {
  assert.ok(SWEEP.includes('late_fee=1000'), 'the fee is $10 (1000 cents)');
  assert.ok(!SWEEP.includes('late_fee=2500'), 'the §46 $25 amount is gone');
  assert.ok(SWEEP.includes('addDays(due,3)'), 'the fee keys off due_date + 3 days (lands on the 4th)');
  assert.ok(SWEEP.includes("'late fee applied'"), 'the fee audits as late fee applied');
  assert.ok(SWEEP.includes('late_fee_exempt_at is null'), 'the claim refuses an exempt bill');
  assert.ok(SWEEP.includes('late_fee_voided_at is null'), 'the claim refuses a voided bill');
  assert.ok(SWEEP.includes('refreshMonthlyStripeInvoice'), 'an open Stripe invoice is refreshed when the fee lands');
  assert.ok(SWEEP.includes("'stripe invoice resent for late fee'"), 'the resend audits');
  assert.ok(SWEEP.includes("'stripe invoice resend failed'"), 'a resend failure audits (and never blocks the fee)');
  assert.ok(SWEEP.indexOf("'late fee applied'") < SWEEP.indexOf('monthly_bookings_cancelled_at=now()'), 'the fee rung runs before the cancel rung (a promise/catch-up cannot consume the pass first)');
  assert.ok(SWEEP.includes('add column if not exists late_fee_exempt_at'), 'the ladder ensures the exempt column');
  assert.ok(SWEEP.includes('add column if not exists late_fee_voided_at'), 'the ladder ensures the voided column');
});

test('§144: monthly-invoices — due-on-the-1st defaults, exempt/void actions, revised term', () => {
  assert.ok(MI.includes('periodFirst'), 'the period-first due default exists');
  assert.ok(MI.includes('dueNew'), 'add-bill defaults the due date (explicit still wins)');
  assert.ok(MI.includes("action==='exempt-late-fee'"), 'the exempt action exists');
  assert.ok(MI.includes("action==='void-late-fee'"), 'the void action exists');
  assert.ok(MI.includes("'late fee exempted'"), 'exempting audits distinctly');
  assert.ok(MI.includes("'late fee voided'"), 'voiding audits distinctly');
  assert.ok(MI.includes('late_fee_voided_at=now()'), 'voiding stamps late_fee_voided_at');
  assert.ok(MI.includes('A $10 late fee is added on the 4th'), 'the invoice term carries the revised fee');
  assert.ok(!MI.includes('A $25 late fee is added on the 3rd'), 'the old term is gone');
  assert.ok(STRIPE.includes('export async function refreshMonthlyStripeInvoice'), 'stripe.mjs exports the refresh helper');
  assert.ok(STRIPE.includes('voidedOnly'), 'the refresh voids (and unlinks) when nothing is owed anymore');
});

test('§144: the v2 bill card — fee state line, Paid cash / Exempt / Void buttons', () => {
  assert.ok(BILLING.includes('data-bill-act="paid-cash"'), 'Paid cash button on the card');
  assert.ok(BILLING.includes('>Paid cash</button>'), 'the button is labelled Paid cash');
  assert.ok(BILLING.includes('data-bill-act="exempt-fee"'), 'Exempt button on the card');
  assert.ok(BILLING.includes('>Exempt late fee</button>'), 'the button is labelled Exempt late fee');
  assert.ok(BILLING.includes('data-bill-act="void-fee"'), 'Void button on the card');
  assert.ok(BILLING.includes('>Void late fee</button>'), 'the button is labelled Void late fee');
  assert.ok(BILLING.includes("miCall('exempt-late-fee'"), 'the card calls the exempt action');
  assert.ok(BILLING.includes("miCall('void-late-fee'"), 'the card calls the void action');
  assert.ok(BILLING.includes("payment_method: 'Cash'"), 'Paid cash records through record-payment as Cash');
  assert.ok(BILLING.includes('lateFeeNote'), 'the card renders the plain-language fee state');
  assert.ok(BILLING.includes('Exempt — Scott approved an extension'), 'fee state: exempted');
  assert.ok(BILLING.includes('Voided on'), 'fee state: voided');
  assert.ok(BILLING.includes('Waived — the automatic $10 fee'), 'fee state: waived');
  assert.ok(BILLING.includes('None yet — a $10 fee is added automatically on the 4th'), 'fee state: none yet, with the rule');
  assert.ok(BILLING.includes('promised_pay_date: promised'), 'the exempt sheet can carry a promised pay date');
  assert.ok(BILLING.includes('?v=20261222-150'), 'billing.js carries the §144 cache stamp');
  assert.ok(read('public/v2/js/version.js').includes("VERSION = '20261222-150'"), 'version.js carries the §144 stamp');
});

test('§144: classic parity — the same three buttons and fee line on the classic card', () => {
  assert.ok(CLASSIC.includes('data-paid-cash="'), 'classic Paid cash button');
  assert.ok(CLASSIC.includes('>Paid cash</button>'), 'classic Paid cash label');
  assert.ok(CLASSIC.includes('data-exempt-fee="'), 'classic Exempt button');
  assert.ok(CLASSIC.includes('>Exempt late fee</button>'), 'classic Exempt label');
  assert.ok(CLASSIC.includes('data-void-fee="'), 'classic Void button');
  assert.ok(CLASSIC.includes('>Void late fee</button>'), 'classic Void label');
  assert.ok(CLASSIC.includes('action=exempt-late-fee'), 'classic calls the exempt action');
  assert.ok(CLASSIC.includes('action=void-late-fee'), 'classic calls the void action');
  assert.ok(CLASSIC.includes("payment_method:'Cash'"), 'classic Paid cash records as Cash');
  assert.ok(VENDORS.includes('$10 late fee on the 4th'), 'the vendor settings checkbox carries the revised terms');
  assert.ok(!VENDORS.includes('$25 late fee on the 3rd'), 'the old checkbox wording is gone');
});

test('§144: the new stamps are codified in the live-schema file', () => {
  assert.ok(CODIFY.includes('alter table market.vendor_invoices add column if not exists late_fee_exempt_at timestamptz;'), 'codify carries late_fee_exempt_at');
  assert.ok(CODIFY.includes('alter table market.vendor_invoices add column if not exists late_fee_voided_at timestamptz;'), 'codify carries late_fee_voided_at');
});

// ---------------------------------------------------------------- shared helpers
function pgliteSql(db) {
  const sql = async (strings, ...values) => {
    let text = '', params = [];
    strings.forEach((s, i) => { text += s; if (i < values.length) { params.push(values[i]); text += '$' + params.length; } });
    return (await db.query(text, params)).rows;
  };
  sql.json = v => JSON.stringify(v);
  sql.unsafe = async (text, params = []) => (await db.query(text, params)).rows;
  sql.begin = async fn => {
    await db.exec('begin');
    try { const r = await fn(sql); await db.exec('commit'); return r; }
    catch (e) { await db.exec('rollback'); throw e; }
  };
  return sql;
}
const etToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const T = etToday();
let seq = 0;
const uid = p => p + String(++seq).padStart(7, '0') + '-1111-4111-8111-111111111111';

// ---------------------------------------------------------------- Stripe fetch stub
const stripeCalls = [];
const stripeState = { invoices: new Map(), seq: 0, failVoidFor: null };
function installFetchStub() {
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url), method = opts.method || 'GET';
    stripeCalls.push({ method, url: u, body: opts.body ? String(opts.body) : '' });
    const json = (status, obj) => ({ ok: status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) });
    let m;
    if ((m = u.match(/\/v1\/invoices\/([^/]+)\/void$/))) {
      const id = decodeURIComponent(m[1]);
      if (stripeState.failVoidFor === id) throw Error('Stripe void failed (stub).');
      const inv = stripeState.invoices.get(id); if (inv) inv.status = 'void';
      return json(200, { id, status: 'void' });
    }
    if ((m = u.match(/\/v1\/invoices\/([^/]+)\/finalize$/))) { const inv = stripeState.invoices.get(decodeURIComponent(m[1])); if (inv) inv.status = 'open'; return json(200, { id: decodeURIComponent(m[1]), status: 'open' }); }
    if ((m = u.match(/\/v1\/invoices\/([^/]+)\/send$/))) return json(200, { id: decodeURIComponent(m[1]), status: 'open' });
    if ((m = u.match(/\/v1\/invoices\/([^/]+)$/)) && method === 'GET') {
      const inv = stripeState.invoices.get(decodeURIComponent(m[1]));
      if (!inv) return json(404, { error: { message: 'No such invoice.' } });
      return json(200, { id: inv.id, status: inv.status, amount_due: inv.amount_due || 0 });
    }
    if (u.endsWith('/v1/invoices') && method === 'POST') { const id = 'in_new_' + (++stripeState.seq); stripeState.invoices.set(id, { id, status: 'draft' }); return json(200, { id, status: 'draft' }); }
    if (u.endsWith('/v1/invoiceitems')) return json(200, { id: 'ii_' + (++stripeState.seq) });
    if (u.includes('/v1/customers?')) return json(200, { data: [{ id: 'cus_144' }] });
    if (u.endsWith('/v1/customers')) return json(200, { id: 'cus_144' });
    throw Error('unstubbed fetch: ' + method + ' ' + u);
  };
}
const voidCallsFor = id => stripeCalls.filter(c => c.url.endsWith('/v1/invoices/' + id + '/void'));
const itemAmounts = () => stripeCalls.filter(c => c.url.endsWith('/v1/invoiceitems')).map(c => new URLSearchParams(c.body).get('amount'));

// ---------------------------------------------------------------- sweep harness (real stripe.mjs)
let sweep, sweepSql;
const mailTo = (email, subjectPart) => globalThis.__queued.filter(q => q[1] === email && (!subjectPart || String(q[2]).includes(subjectPart)));

async function buildSweep(source) {
  source = source.replace(/^import .*;\n/gm, '');
  const mock = `
const ready=()=>true;
const db=()=>globalThis.__sweepSql;
const flushMail=async()=>{globalThis.__flushed++;};
const queue=async(...a)=>{globalThis.__queued.push(a);};
const audit=async(tx,actor,action,detail)=>{globalThis.__audits.push([actor,action,detail]);
  await globalThis.__sweepSql\`insert into market.audit(actor,action,detail) values(\${actor},\${action},\${globalThis.__sweepSql.json(detail||{})})\`;};
const supa=()=>({storage:{createBucket:async()=>({error:null}),from:()=>({upload:async()=>({error:{message:'stub'}})})}});
const syncCalendar=async()=>{};
const scanAllFutureWaitlists=async()=>{};
const scanWaitlist=async(...a)=>{globalThis.__scans.push(a);};
const sweepWaitlist=async()=>{};
const stripeConfigured=globalThis.__stripe.stripeConfigured;
const fetchStripeInvoice=globalThis.__stripe.fetchStripeInvoice;
const settleStripeInvoicePaid=globalThis.__stripe.settleStripeInvoicePaid;
const voidStripeInvoiceOnCancel=globalThis.__stripe.voidStripeInvoiceOnCancel;
const refreshMonthlyStripeInvoice=globalThis.__stripe.refreshMonthlyStripeInvoice;
const ensureStripeColumns=globalThis.__stripe.ensureStripeColumns;
`;
  return (await import('data:text/javascript;base64,' + Buffer.from(mock + source).toString('base64'))).default;
}

const LOC = '11111111-1111-4111-8111-111111111111';
async function freshSweepDb() {
  const db = new PGlite();
  await db.exec(`create schema market;
    create table market.audit(id uuid primary key default gen_random_uuid(), actor text, action text, detail jsonb, created_at timestamptz not null default now());
    create table market.settings(key text primary key, value text);
    create table market.locations(id uuid primary key, name text not null, address text);
    create table market.events(id uuid primary key, location_id uuid not null, date date not null, start_time time, end_time time);
    create table market.applications(id uuid primary key, name text, business text, email text, regular_vendor boolean not null default false, monthly_billing_active boolean not null default false, payment_reminder_exempt boolean not null default false, stripe_customer_id text);
    create table market.bookings(id uuid primary key, application_id uuid, event_id uuid, status text, invoice_reference text, hold_until timestamptz, price integer, space text, checked_in boolean not null default false, payment_reference text, payment_method text, paid_at timestamptz, decision_reason text, waitlist_offered_at timestamptz, comped_at timestamptz);
    create table market.imported_attendees(id uuid primary key, event_id uuid, name text, business text, email text, space text, cancelled boolean not null default false, attendance_state text, payment_status text, stripe_invoice_id text, created_at timestamptz not null default now());
    create table market.imported_category_reservations(id uuid primary key default gen_random_uuid(), imported_attendee_id uuid);
    create table market.vendor_profiles(id uuid primary key default gen_random_uuid(), email text, monthly_billing_active boolean not null default false, payment_reminder_exempt boolean not null default false);
    create table market.vendor_invoices(id uuid primary key, vendor_id uuid, vendor_email text, vendor_name text, business text, billing_period text, amount integer not null default 0, discount integer not null default 0, late_fee integer not null default 0, late_fee_applied_at timestamptz, items jsonb, due_date date, status text not null default 'draft', payment_method text, payment_reference text, payment_comment text, cancel_reason text, cancelled_at timestamptz, paid_at timestamptz, sent_at timestamptz, due_email_sent_at timestamptz, promised_pay_date date, late_fee_waived_at timestamptz, late_fee_exempt_at timestamptz, late_fee_voided_at timestamptz, stripe_invoice_id text, monthly_bookings_cancelled_at timestamptz, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
    create table market.vendor_payments(id uuid primary key default gen_random_uuid(), monthly_invoice_id uuid, vendor_id uuid, application_id uuid, booking_id uuid, imported_attendee_id uuid, amount integer not null, payment_method text, paid_at timestamptz, note text, recorded_by text, receipt_sent_at timestamptz, created_at timestamptz not null default now());
    create table market.vendor_surveys(id uuid primary key default gen_random_uuid(), event_id uuid, booking_id uuid, imported_attendee_id uuid, vendor_name text, business text, email text, token uuid default gen_random_uuid(), emailed_at timestamptz);
    create table market.shopper_rsvps(id uuid primary key default gen_random_uuid(), event_id uuid not null, user_id uuid not null, name text not null, email text not null, party_size integer not null, referral_source text not null, referral_group text not null default '', created_at timestamptz not null default now(), unique(event_id,user_id));`);
  const sql = pgliteSql(db);
  const utcDay = new Date().toISOString().slice(0, 10);
  await sql`insert into market.audit(actor,action,detail,created_at) values('system','automatic system backup created',${sql.json({ seeded: true })},${utcDay + 'T12:00:00Z'})`;
  await sql`insert into market.locations(id,name,address) values(${LOC},'Hampton Inn Odessa Trinity','11780 State Rd 54, Odessa, FL 33556')`;
  return sql;
}

const appVendor = async (sql, name, email) => { const id = uid('a'); await sql`insert into market.applications(id,name,business,email,monthly_billing_active,stripe_customer_id) values(${id},${name},${name + ' Co'},${email},true,'cus_144')`; return id; };
const sInvoice = async (sql, email, name, due, extra = {}) => {
  const id = uid('f');
  await sql`insert into market.vendor_invoices(id,vendor_email,vendor_name,business,billing_period,amount,discount,late_fee,late_fee_applied_at,late_fee_exempt_at,late_fee_voided_at,stripe_invoice_id,items,due_date,status,sent_at,due_email_sent_at)
    values(${id},${email},${name},${name + ' Co'},${String(due).slice(0, 7)},${extra.amount ?? 13500},0,${extra.lateFee ?? 0},${extra.appliedAt ?? null},${extra.exemptAt ?? null},${extra.voidedAt ?? null},${extra.stripeId ?? null},${sql.json([{ description: 'Monthly Bill', amount: extra.amount ?? 13500 }])},${due},${extra.status ?? 'emailed'},now(),now())`;
  return id;
};
const invRow = async id => (await sweepSql`select * from market.vendor_invoices where id=${id}`)[0];
const feeAudits = async id => sweepSql`select * from market.audit where action='late fee applied' and detail->>'invoice_id'=${id}`;

const SF = {};
test.before(async () => {
  installFetchStub();
  sweep = await buildSweep(await readFile(join(root, 'netlify/functions/maintenance.mjs'), 'utf8'));
  sweepSql = await freshSweepDb();
  globalThis.__sweepSql = sweepSql;
  globalThis.__queued = []; globalThis.__audits = []; globalThis.__scans = []; globalThis.__flushed = 0;

  await appVendor(sweepSql, 'Fee Fay', 'fay@example.com');
  // Due 3 days ago (today is the 4th) → the fee lands.
  SF.invFeeDay = await sInvoice(sweepSql, 'fay@example.com', 'Fee Fay', addDays(T, -3));
  // Due 2 days ago (today is the 3rd) → still inside the grace window.
  SF.invDay3 = await sInvoice(sweepSql, 'fay@example.com', 'Fee Fay', addDays(T, -2));
  // The January 2027 bills: due 2027-01-01 — cannot fee before Jan 4, 2027.
  SF.invJan2027 = await sInvoice(sweepSql, 'fay@example.com', 'Fee Fay', '2027-01-01');
  // A bill due well in the future → nothing.
  SF.invFuture = await sInvoice(sweepSql, 'fay@example.com', 'Fee Fay', addDays(T, 30));
  // Partially paid — a balance still owing does not dodge the fee.
  SF.invPartial = await sInvoice(sweepSql, 'fay@example.com', 'Fee Fay', addDays(T, -3));
  await sweepSql`insert into market.vendor_payments(monthly_invoice_id,amount,payment_method,paid_at) values(${SF.invPartial},4500,'Cash',now())`;
  // Paid / cancelled → skipped entirely.
  SF.invPaid = await sInvoice(sweepSql, 'fay@example.com', 'Fee Fay', addDays(T, -3), { status: 'paid' });
  SF.invCancelled = await sInvoice(sweepSql, 'fay@example.com', 'Fee Fay', addDays(T, -3), { status: 'cancelled' });
  // Exempt (Scott approved an extension) → the fee never applies.
  SF.invExempt = await sInvoice(sweepSql, 'fay@example.com', 'Fee Fay', addDays(T, -3), { exemptAt: new Date().toISOString() });
  // Voided earlier (fee removed as an error) → never re-applied.
  SF.invVoided = await sInvoice(sweepSql, 'fay@example.com', 'Fee Fay', addDays(T, -3), { appliedAt: new Date().toISOString(), voidedAt: new Date().toISOString() });
  // A fee Scott set by hand ($5, no stamps) → already-feed; never stomped.
  SF.invManual = await sInvoice(sweepSql, 'fay@example.com', 'Fee Fay', addDays(T, -3), { lateFee: 500 });
  // Open Stripe invoice → fee lands AND the invoice is resent at the new total.
  stripeState.invoices.set('in_fee144', { id: 'in_fee144', status: 'open', amount_due: 13500 });
  SF.invStripe = await sInvoice(sweepSql, 'fay@example.com', 'Fee Fay', addDays(T, -3), { stripeId: 'in_fee144' });
  // Open Stripe invoice whose void FAILS → the fee still lands.
  stripeState.invoices.set('in_fail144', { id: 'in_fail144', status: 'open', amount_due: 13500 });
  stripeState.failVoidFor = 'in_fail144';
  SF.invStripeFail = await sInvoice(sweepSql, 'fay@example.com', 'Fee Fay', addDays(T, -3), { stripeId: 'in_fail144' });

  await sweep();
});

test('§144 (sweep): the fee lands on the 4th — $10, once, stamped and audited', async () => {
  const row = await invRow(SF.invFeeDay);
  assert.equal(Number(row.late_fee), 1000, 'the fee is $10');
  assert.ok(row.late_fee_applied_at, 'the applied stamp is set');
  const audits = await feeAudits(SF.invFeeDay);
  assert.equal(audits.length, 1, 'exactly one fee audit');
  assert.equal(audits[0].detail.amount, 1000);
  await sweep();
  assert.equal(Number((await invRow(SF.invFeeDay)).late_fee), 1000, 'a second sweep never stacks the fee');
  assert.equal((await feeAudits(SF.invFeeDay)).length, 1, 'and never re-audits it');
});

test('§144 (sweep): no fee on the 3rd, none before the due date + 3 — the January 2027 bills are safe', async () => {
  assert.equal(Number((await invRow(SF.invDay3)).late_fee), 0, 'due + 2 days (the 3rd) is still grace');
  assert.equal((await invRow(SF.invDay3)).late_fee_applied_at, null);
  assert.equal(Number((await invRow(SF.invJan2027)).late_fee), 0, 'a bill due Jan 1, 2027 cannot fee before Jan 4, 2027');
  assert.equal(Number((await invRow(SF.invFuture)).late_fee), 0, 'a future due date never fees early');
});

test('§144 (sweep): a partial payment does not dodge the fee; paid and cancelled bills are skipped', async () => {
  assert.equal(Number((await invRow(SF.invPartial)).late_fee), 1000, 'the fee lands on the remaining balance');
  assert.equal(Number((await invRow(SF.invPaid)).late_fee), 0, 'a paid bill takes no fee');
  assert.equal(Number((await invRow(SF.invCancelled)).late_fee), 0, 'a cancelled bill takes no fee');
});

test('§144 (sweep): exempt and voided bills are never feed; a hand-set fee is never stomped', async () => {
  assert.equal(Number((await invRow(SF.invExempt)).late_fee), 0, 'an exempt bill takes no fee');
  assert.equal((await feeAudits(SF.invExempt)).length, 0);
  assert.equal(Number((await invRow(SF.invVoided)).late_fee), 0, 'a voided fee is not re-applied');
  assert.equal((await feeAudits(SF.invVoided)).length, 0);
  const manual = await invRow(SF.invManual);
  assert.equal(Number(manual.late_fee), 500, 'the hand-set $5 fee stands untouched');
  assert.equal(manual.late_fee_applied_at, null, 'the automation did not claim the bill');
  assert.equal((await feeAudits(SF.invManual)).length, 0, 'no auto-fee audit for a hand-set fee');
});

test('§144 (sweep): an open Stripe invoice is void-and-resent at the corrected total when the fee lands', async () => {
  const row = await invRow(SF.invStripe);
  assert.equal(Number(row.late_fee), 1000, 'the fee landed');
  assert.equal(voidCallsFor('in_fee144').length, 1, 'the old Stripe invoice was voided');
  assert.ok(itemAmounts().includes('14500'), 'the resent invoice charges amount + $10 fee (14500)');
  assert.ok(row.stripe_invoice_id && row.stripe_invoice_id !== 'in_fee144', 'the bill now points at the resent invoice');
  assert.equal(stripeState.invoices.get(row.stripe_invoice_id)?.status, 'open', 'the resent invoice is open and payable');
  const resends = await sweepSql`select * from market.audit where action='stripe invoice resent for late fee' and detail->>'invoice_id'=${SF.invStripe}`;
  assert.equal(resends.length, 1, 'the resend audits');
  assert.equal(resends[0].detail.trigger, 'applied');
});

test('§144 (sweep): a Stripe resend failure never blocks the fee', async () => {
  const row = await invRow(SF.invStripeFail);
  assert.equal(Number(row.late_fee), 1000, 'the fee stands in the app');
  assert.ok(row.late_fee_applied_at, 'the applied stamp is set');
  assert.equal(row.stripe_invoice_id, 'in_fail144', 'the Stripe link is left as it was');
  const fails = await sweepSql`select * from market.audit where action='stripe invoice resend failed' and detail->>'invoice_id'=${SF.invStripeFail}`;
  assert.equal(fails.length, 1, 'the failure is audited');
});

// ---------------------------------------------------------------- handler harness (real stripe.mjs)
let handler, hSql, hDb, hSeq = 0;
const nid = () => '00000000-0000-4000-8000-' + String(++hSeq).padStart(12, '0');

test.before(async () => {
  installFetchStub();
  let source = await readFile(join(root, 'netlify/functions/monthly-invoices.mjs'), 'utf8');
  source = source.replace(/^import .*;\n/gm, '');
  const mock = `
const db=()=>globalThis.__sql;
const identity=async()=>globalThis.__who;
const queue=async(tx,to,subject,body,htmlBody=null)=>{const id=globalThis.__uuid();await globalThis.__db.query('insert into market.outbox(id,recipient,subject,body,html_body) values($1,$2,$3,$4,$5)',[id,to,subject,body,htmlBody]);return {id};};
const flushMail=async()=>{await globalThis.__db.query('update market.outbox set sent_at=now() where sent_at is null and error is null');};
const audit=async(tx,u,action,detail)=>{globalThis.__audits.push([action,detail]);};
const isRegularVendor=async()=>false;
const regularIndoorPriceFor=async()=>null;
const stripeConfigured=globalThis.__stripe.stripeConfigured;
const createAndSendStripeInvoiceMonthly=globalThis.__stripe.createAndSendStripeInvoiceMonthly;
const refreshMonthlyStripeInvoice=globalThis.__stripe.refreshMonthlyStripeInvoice;
const voidStripeInvoiceOnCancel=globalThis.__stripe.voidStripeInvoiceOnCancel;
const SEASTIDE_NOTE=globalThis.__stripe.SEASTIDE_NOTE;
`;
  ({ default: handler } = await import('data:text/javascript;base64,' + Buffer.from(mock + source).toString('base64')));
  hDb = new PGlite();
  await hDb.exec(`create schema market;
    create table market.audit(id uuid primary key default gen_random_uuid(), actor text, action text, detail jsonb, created_at timestamptz not null default now());
    create table market.vendors(id uuid primary key, email text);
    create table market.applications(id uuid primary key, name text, business text, email text, billing_day integer, billing_notes text, monthly_billing_active boolean not null default false, stripe_customer_id text);
    create table market.locations(id uuid primary key, name text not null, address text);
    create table market.events(id uuid primary key, location_id uuid not null, date date not null, start_time time, end_time time);
    create table market.bookings(id uuid primary key, application_id uuid, event_id uuid, status text, price integer, space text, comped_at timestamptz);
    create table market.imported_attendees(id uuid primary key, stripe_invoice_id text);
    create table market.vendor_invoices(
      id uuid primary key default gen_random_uuid(), vendor_id uuid, vendor_email text, vendor_name text, business text,
      billing_period text, amount integer not null default 0, discount integer not null default 0, discount_reason text, discount_note text,
      late_fee integer not null default 0, late_fee_applied_at timestamptz, late_fee_waived_at timestamptz, late_fee_exempt_at timestamptz, late_fee_voided_at timestamptz,
      items jsonb, due_date date, status text not null default 'draft',
      payment_method text, payment_reference text, payment_comment text, cancel_reason text,
      cancelled_at timestamptz, paid_at timestamptz, sent_at timestamptz, due_email_sent_at timestamptz, promised_pay_date date, monthly_bookings_cancelled_at timestamptz,
      stripe_invoice_id text,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now());
    create unique index vendor_invoices_email_period_key on market.vendor_invoices(lower(vendor_email),billing_period);
    create table market.vendor_payments(
      id uuid primary key default gen_random_uuid(), monthly_invoice_id uuid, vendor_id uuid,
      application_id uuid, booking_id uuid, imported_attendee_id uuid, amount integer not null,
      payment_method text, paid_at timestamptz, note text, recorded_by text,
      receipt_sent_at timestamptz, created_at timestamptz not null default now());
    create table market.outbox(
      id uuid primary key, recipient text, subject text, body text, html_body text,
      attachments jsonb, sent_at timestamptz, error text, created_at timestamptz not null default now());`);
  hSql = pgliteSql(hDb);
  globalThis.__sql = hSql;
  globalThis.__db = hDb;
  globalThis.__who = { admin: true, email: 'organizer@test' };
  globalThis.__uuid = nid;
  globalThis.__audits = [];
});

const post = (action, body) => handler(new Request('https://market.test/.netlify/functions/monthly-invoices?action=' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
const hInv = async id => (await hSql`select * from market.vendor_invoices where id=${id}`)[0];
const ymdOf = v => { if (!v) return ''; if (v instanceof Date) return v.toISOString().slice(0, 10); const m = String(v).match(/\d{4}-\d{2}-\d{2}/); return m ? m[0] : ''; };
const hAudits = action => globalThis.__audits.filter(([a]) => a === action);
let seedCtr = 0;
async function seedBill(extra = {}) {
  const id = nid();
  await hSql`insert into market.vendor_invoices(id,vendor_email,vendor_name,business,billing_period,amount,late_fee,late_fee_applied_at,stripe_invoice_id,items,status,due_date,sent_at)
    values(${id},${extra.email || ('seed' + (++seedCtr) + '@example.com')},'Fee Fay','Fay Crafts',${extra.period || '2026-12'},${extra.amount ?? 13500},${extra.lateFee ?? 0},${extra.appliedAt ?? null},${extra.stripeId ?? null},${hSql.json([{ description: 'Monthly Bill', amount: extra.amount ?? 13500 }])},${extra.status || 'emailed'},${extra.due || '2026-12-01'},now())`;
  return id;
}

test('§144 (handler): add-bill defaults the due date to the 1st of the billing period; an explicit due date wins', async () => {
  let res = await post('add-bill', { vendor_email: 'new1@example.com', vendor_name: 'New One', billing_period: '2027-01', description: 'January markets', amount: 80 });
  assert.equal(res.status, 200, await res.clone().text());
  let body = await res.json();
  assert.equal(ymdOf(body.invoice.due_date), '2027-01-01', 'no due date given → the 1st of the period');
  res = await post('add-bill', { vendor_email: 'new2@example.com', vendor_name: 'New Two', billing_period: '2027-01', description: 'January markets', amount: 80, due_date: '2027-01-15' });
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(ymdOf(body.invoice.due_date), '2027-01-15', 'an explicit due date wins');
  // Bill All posts due_date:'' for every vendor — the server default covers it.
  res = await post('add-bill', { vendor_email: 'new3@example.com', vendor_name: 'New Three', billing_period: '2027-02', description: 'February markets', amount: 40, due_date: '' });
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(ymdOf(body.invoice.due_date), '2027-02-01', 'the Bill All empty due date defaults to the 1st');
});

test('§144 (handler): the monthly create action defaults the due date to the 1st', async () => {
  const appId = nid(), evId = nid(), bkId = nid();
  await hSql`insert into market.applications(id,name,business,email,monthly_billing_active,stripe_customer_id) values(${appId},'Create Carla','Carla Crafts','carla@example.com',true,'cus_144')`;
  await hSql`insert into market.locations(id,name) values(${LOC},'Hampton Inn Odessa Trinity')`;
  await hSql`insert into market.events(id,location_id,date) values(${evId},${LOC},'2027-03-13')`;
  await hSql`insert into market.bookings(id,application_id,event_id,status,price,space) values(${bkId},${appId},${evId},'approved',4500,'indoor')`;
  const res = await post('create', { vendor_id: appId, billing_period: '2027-03' });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.equal(ymdOf(body.invoice.due_date), '2027-03-01', 'create defaults due_date to the period 1st');
});

test('§144 (handler): exempt BEFORE the fee — the stamp lands, no fee, no Stripe traffic', async () => {
  const id = await seedBill();
  const callsBefore = stripeCalls.length;
  const res = await post('exempt-late-fee', { id });
  assert.equal(res.status, 200, await res.clone().text());
  const row = await hInv(id);
  assert.ok(row.late_fee_exempt_at, 'the exemption stamp is set');
  assert.equal(Number(row.late_fee), 0);
  assert.equal(stripeCalls.length, callsBefore, 'no Stripe calls when there was no fee to clear');
  assert.equal(hAudits('late fee exempted').length, 1, 'the exemption audits');
  assert.equal(hAudits('late fee exempted')[0][1].fee_cleared, 0);
  const again = await post('exempt-late-fee', { id });
  assert.equal(again.status, 200, 'exempting twice is a no-op, not an error');
});

test('§144 (handler): exempt AFTER the fee clears it as a waiver and resends Stripe at the lower total', async () => {
  stripeState.invoices.set('in_exempt144', { id: 'in_exempt144', status: 'open', amount_due: 14500 });
  const id = await seedBill({ lateFee: 1000, appliedAt: new Date().toISOString(), stripeId: 'in_exempt144' });
  const res = await post('exempt-late-fee', { id, promised_pay_date: '2026-12-20' });
  assert.equal(res.status, 200, await res.clone().text());
  const row = await hInv(id);
  assert.equal(Number(row.late_fee), 0, 'the fee is cleared');
  assert.ok(row.late_fee_exempt_at, 'the exemption stamp is set');
  assert.ok(row.late_fee_waived_at, 'clearing an applied fee records the waiver');
  assert.ok(row.late_fee_applied_at, 'the applied stamp stays as history');
  assert.equal(ymdOf(row.promised_pay_date), '2026-12-20', 'the promised pay date rides along');
  assert.equal(voidCallsFor('in_exempt144').length, 1, 'the old Stripe invoice was voided');
  assert.ok(itemAmounts().includes('13500'), 'the resent invoice is back at the fee-free total');
  assert.ok(row.stripe_invoice_id && row.stripe_invoice_id !== 'in_exempt144', 'the bill points at the resent invoice');
  const audit = hAudits('late fee exempted').at(-1);
  assert.equal(audit[1].fee_cleared, 1000, 'the audit records the cleared fee');
  assert.equal(audit[1].promised_pay_date, '2026-12-20');
  const resends = hAudits('stripe invoice resent for late fee').filter(([, d]) => d.invoice_id === id);
  assert.equal(resends.length, 1, 'the resend audits');
  assert.equal(resends[0][1].trigger, 'exempt');
});

test('§144 (handler): void removes a fee charged in error, stamps the void, resends Stripe lower', async () => {
  stripeState.invoices.set('in_void144', { id: 'in_void144', status: 'open', amount_due: 14500 });
  const id = await seedBill({ lateFee: 1000, appliedAt: new Date().toISOString(), stripeId: 'in_void144' });
  const res = await post('void-late-fee', { id });
  assert.equal(res.status, 200, await res.clone().text());
  const row = await hInv(id);
  assert.equal(Number(row.late_fee), 0, 'the fee is gone');
  assert.ok(row.late_fee_voided_at, 'the void stamp is set (the sweep will not re-apply it)');
  assert.ok(row.late_fee_applied_at, 'the applied stamp stays — history lives in the audit');
  assert.equal(row.late_fee_exempt_at, null, 'void is NOT an exemption — different stamp, different audit');
  assert.equal(voidCallsFor('in_void144').length, 1, 'the old Stripe invoice was voided');
  assert.ok(row.stripe_invoice_id && row.stripe_invoice_id !== 'in_void144', 'the bill points at the resent invoice');
  const audit = hAudits('late fee voided').at(-1);
  assert.equal(audit[1].amount, 1000, 'the void audits the removed amount');
  const noFee = await seedBill();
  const refused = await post('void-late-fee', { id: noFee });
  assert.equal(refused.status, 400, 'voiding a bill with no fee is refused');
});

test('§144 (handler): Paid cash — record-payment with method Cash settles the full balance and flips status', async () => {
  const id = await seedBill({ lateFee: 1000, appliedAt: new Date().toISOString() });
  // Exactly what the Paid cash button sends: the full balance (amount + fee), method Cash.
  const res = await post('record-payment', { id, amount: 145, payment_method: 'Cash' });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.equal(body.invoice.status, 'paid', 'the bill flips to paid');
  assert.equal(Number(body.invoice.paid_total), 14500, 'paid_total covers amount + fee');
  const [pay] = await hSql`select * from market.vendor_payments where monthly_invoice_id=${id}`;
  assert.equal(Number(pay.amount), 14500, 'the ledger row is the full balance in cents');
  assert.equal(pay.payment_method, 'Cash', 'the ledger row is Cash');
  // A partial cash payment leaves the bill partial (existing reconcile semantics).
  const id2 = await seedBill({ email: 'partial@example.com' });
  const res2 = await post('record-payment', { id: id2, amount: 45, payment_method: 'Cash' });
  const body2 = await res2.json();
  assert.equal(body2.invoice.status, 'partial', 'a partial cash payment leaves a partial bill');
  assert.equal(Number(body2.invoice.paid_total), 4500);
});
