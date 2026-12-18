// §142 — the Monthly Billing screen load, third strike (Scott, Dec 17,
// 2026, ~11:00 PM: three Retry taps, all failed, after an evening of
// intermittent load failures — while the server answered unauthenticated
// calls in half a second). Diagnosis, in order:
//
// 1. REAL (server): the monthly-invoices list GET ran an 11-column
//    ALTER TABLE on EVERY request. ALTER takes an AccessExclusiveLock;
//    while one ALTER queues behind an open transaction (a Bill All run,
//    a stripe-send), Postgres lock fairness queues every later SELECT
//    behind it too — the read path stalled in a cascade. Fixed by the
//    invoiceColumnsEnsured once-per-instance guard (the paymentsEnsured
//    pattern), proven behaviorally below: two GETs, one ALTER.
// 2. CLEARED (server): the payments attach binds a JS array with
//    any(${ids}::uuid[]). core.mjs connects with prepare:false, under
//    which postgres.js serializes an array parameter as an array-literal
//    string and the explicit ::uuid[] cast parses it — and the identical
//    idiom carries heavily-used production paths (api.mjs bulk email +
//    outbox counts, server/vendor-payments.mjs ledger assembly). A
//    broken bind would fail those deterministically with a 400, not
//    intermittently with timeouts. The behavioral test below also runs
//    the attach through the real handler and asserts payments land.
// 3. EVALUATED (payload): select * up to 200 rows + payments is the
//    contract BOTH clients (v2 billing.js, classic organizer-tools)
//    consume — items JSON feeds Edit Charges, payments feed the
//    balances. No column is dead weight both clients ignore, so the
//    response shape is unchanged; weight was not the failure mode.
// 4. REAL (client): §141 let a vendor-list TIMEOUT kill the whole
//    screen (vendorList rethrew it into Promise.all) even though the
//    vendor data only feeds the Add Bill picker + roster prefill.
//    Now the load is split (invoices render alone; vendors patch in
//    when they land), vendorList never rejects, one silent auto-retry
//    precedes the error card, and the card shows the real error —
//    with session-expired wording for auth-shaped errors. The 20s
//    timeout stays: the failures were server stalls, not slow queries.
// 5. REAL (Bill All): the post-run backstop load() replaced the whole
//    screen with the hard error card when it failed, destroying the
//    run report (drawBillAll's slot no longer existed) — a successful
//    run read as failed. Backstop loads are now SOFT when a screen is
//    already drawn: the run report survives with a refresh note and
//    its own retry; mutate/delete/add-&-send backstops behave the same.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');
const BILLING = read('public/v2/js/billing.js');
const MONTHLY = read('netlify/functions/monthly-invoices.mjs');

const loadFn = BILLING.slice(BILLING.indexOf('const load = async'), BILLING.indexOf('const mutate = async'));
const showErr = BILLING.slice(BILLING.indexOf('const showLoadError'), BILLING.indexOf('const load = async'));
const runFn = BILLING.slice(BILLING.indexOf('async function runBillAll('), BILLING.indexOf('drawRoster();', BILLING.indexOf('async function runBillAll(')));

// ------------------------------------------------------------------- server
test('§142 server: the vendor_invoices ALTER is behind a once-per-instance guard and out of the list GET branch', () => {
  assert.ok(MONTHLY.includes('const invoiceColumnsEnsured=new WeakSet();'), 'the guard exists, mirroring paymentsEnsured');
  assert.ok(MONTHLY.includes('async function ensureInvoiceColumns(sql){if(invoiceColumnsEnsured.has(sql))return;'), 'the helper short-circuits on a warm instance');
  assert.ok(MONTHLY.includes('invoiceColumnsEnsured.add(sql);'), 'the helper records the instance after running');
  assert.ok(MONTHLY.includes("if(req.method==='GET'){await ensureInvoiceColumns(sql);"), 'the list GET calls the guarded helper instead of running DDL inline');
  const getBranch = MONTHLY.slice(MONTHLY.indexOf("if(req.method==='GET'){await ensureInvoiceColumns(sql);"), MONTHLY.indexOf('return json({invoices:rows});}'));
  assert.ok(!getBranch.includes('alter table'), 'the list GET branch itself contains no DDL — the read path is lock-free on a warm instance (write actions keep their own per-action ensures, out of §142 scope)');
});

// ------------------------------------------------------------------- client
test('§142 v2: vendorList never rejects — a vendor-list timeout degrades to empty like any other failure', () => {
  const vl = BILLING.slice(BILLING.indexOf('async function vendorList()'), BILLING.indexOf('const printUrl'));
  assert.ok(vl.includes('catch { return []; }'), 'every failure, timeout included, degrades to an empty list');
  assert.ok(!vl.includes('throw'), 'nothing in vendorList can reject into the load');
});

test('§142 v2: the load is split — invoices render alone, vendors patch in when they land', () => {
  assert.ok(loadFn.includes('const vendP = vendorList();'), 'the vendor fetch starts in parallel but is not awaited as a peer');
  assert.ok(!loadFn.includes('Promise.all'), 'the invoices no longer wait on the vendor list');
  assert.ok(loadFn.includes('Promise.race([vendP, sleep(2500)'), 'the shell draws after a short vendor grace, not after the vendor deadline');
  assert.ok(loadFn.includes('vendorsReadyHook()'), 'a late vendor arrival patches the picker/roster in');
  assert.ok(BILLING.includes("vendorsReadyHook = () => { fillVendors(''); drawRoster(); drawBillAll(); };"), 'drawShell registers the patch hook for exactly the vendor-fed pieces');
});

test('§142 v2: one silent auto-retry with backoff precedes any failure surface', () => {
  assert.ok(loadFn.includes('for (let attempt = 0; attempt < 2; attempt++)'), 'the fetch is attempted twice');
  assert.ok(loadFn.includes('await sleep(1500)'), 'a short backoff separates the attempts');
  assert.ok(loadFn.includes('one silent retry'), 'the retry is documented as silent — no card flashes between attempts');
});

test('§142 v2: the error card shows the real error, and auth errors read as an expired session', () => {
  assert.ok(showErr.includes('Details: ${esc(msg)}'), 'the actual error message renders, escaped, under the main line');
  assert.ok(showErr.includes('/sign in to continue|organizer access only/i'), 'auth-shaped errors are recognized');
  assert.ok(showErr.includes('Your session has expired'), 'an expired session says so — the fix is signing back in, not retrying');
  assert.ok(showErr.includes('sign out and back in, then tap Retry'), 'the auth card gives the way out');
});

test('§142 v2: backstop loads are soft — a refresh failure never nukes a drawn screen', () => {
  assert.ok(loadFn.includes('if (opts.soft && shellDrawn)'), 'soft failure requires an already-drawn screen');
  assert.ok(loadFn.includes('opts.onSoftFail'), 'soft failures report through the caller');
  const mutate = BILLING.slice(BILLING.indexOf('const mutate = async'), BILLING.indexOf('// §141 — Bill All'));
  assert.ok(mutate.includes('load({ soft: true })'), 'mutate\'s backstop refresh is soft');
  assert.ok(BILLING.includes("await load({ soft: true });\n          ctx.toast('Bill added — Stripe invoice sent.');"), 'the add-&-send backstop is soft');
});

test('§142 v2: the Bill All report survives a post-run refresh failure, with its own retry', () => {
  assert.ok(runFn.includes('const refreshed = await load({ soft: true });'), 'the closing refresh is soft');
  assert.ok(runFn.includes('refreshFailed: !refreshed'), 'the outcome is recorded on the report');
  const report = BILLING.slice(BILLING.indexOf('function billAllReportHtml('), BILLING.indexOf('function drawBillAll()'));
  assert.ok(report.includes('refreshFailed'), 'the report renders the refresh state');
  assert.ok(report.includes("The list couldn't refresh just now — the bills above stand as reported."), 'the note says the run stands — it does not read as a failed run');
  assert.ok(report.includes('id="v2-billall-refresh"'), 'the report carries its own retry button');
  assert.ok(BILLING.includes("querySelector('#v2-billall-refresh')"), 'drawBillAll wires the retry');
});

test('§142 v2: the fetch timeout stays 20s — the failure was server stalls, not slow queries', () => {
  assert.ok(BILLING.includes('const FETCH_TIMEOUT_MS = 20000;'), 'timeout unchanged');
});

test('§142: v2 cache stamp is 20261217-144', () => {
  assert.ok(BILLING.includes('?v=20261217-144'), 'billing.js imports carry the §142 stamp');
  assert.ok(read('public/v2/js/version.js').includes("VERSION = '20261217-144'"), 'version.js carries the §142 stamp');
});

// ------------------------------------------------- behavioral harness
// monthly-invoices.mjs through its real default handler (the §140
// harness): imports stripped, core mocked. The sql tag is wrapped in
// a recorder so the test can count the DDL the handler issues.
function pgliteSql(db) {
  const sql = async (strings, ...values) => {
    let text = '', params = [];
    strings.forEach((s, i) => { text += s; if (i < values.length) { params.push(values[i]); text += '$' + params.length; } });
    return (await db.query(text, params)).rows;
  };
  sql.json = v => JSON.stringify(v);
  sql.begin = async fn => {
    await db.exec('begin');
    try { const r = await fn(sql); await db.exec('commit'); return r; }
    catch (e) { await db.exec('rollback'); throw e; }
  };
  return sql;
}

let handler, db, sql;

test.before(async () => {
  let source = await readFile(join(root, 'netlify/functions/monthly-invoices.mjs'), 'utf8');
  source = source.replace(/^import .*;\n/gm, '');
  const mock = `
const db=()=>globalThis.__sql;
const identity=async()=>globalThis.__who;
const queue=async()=>{throw Error('no mail in §142 tests');};
const flushMail=async()=>{};
const audit=async()=>{};
const stripeConfigured=()=>false;
const createAndSendStripeInvoiceMonthly=async()=>{throw Error('Stripe is not connected yet.');};
const voidStripeInvoiceOnCancel=async()=>({handled:true,status:'void'});
const SEASTIDE_NOTE='Trinity Crafters Market is a Seastide Co.';
`;
  const pricing = (await readFile(join(root, 'server/pricing.mjs'), 'utf8')).replace(/^export /gm, '');
  ({ default: handler } = await import('data:text/javascript;base64,' + Buffer.from(mock + pricing + source).toString('base64')));

  db = new PGlite();
  await db.exec(`create schema market;
    create table market.vendors(id uuid primary key, email text);
    create table market.vendor_invoices(
      id uuid primary key default gen_random_uuid(), vendor_id uuid, vendor_email text, vendor_name text, business text,
      billing_period text, amount integer not null default 0, discount integer not null default 0,
      late_fee integer not null default 0, late_fee_applied_at timestamptz, late_fee_waived_at timestamptz,
      discount_reason text, discount_note text, items jsonb, due_date date, status text not null default 'draft',
      payment_method text, payment_reference text, payment_comment text, cancel_reason text,
      cancelled_at timestamptz, paid_at timestamptz, sent_at timestamptz, due_email_sent_at timestamptz,
      promised_pay_date date, monthly_bookings_cancelled_at timestamptz, stripe_invoice_id text,
      godaddy_invoice_first_sent_at timestamptz, godaddy_invoice_last_sent_at timestamptz,
      godaddy_invoice_sent_count integer not null default 0,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now());
    create table market.vendor_payments(
      id uuid primary key default gen_random_uuid(), monthly_invoice_id uuid, vendor_id uuid,
      amount integer not null, payment_method text, paid_at timestamptz, note text, recorded_by text,
      receipt_sent_at timestamptz, created_at timestamptz not null default now());`);
  sql = pgliteSql(db);
  const invId = '00000000-0000-4000-8000-000000000142';
  await sql`insert into market.vendor_invoices(id,vendor_email,vendor_name,business,billing_period,amount,items,status) values(${invId},'verde@test','Joe Meunier','Verde Soap & Candle Co','2027-01',8000,${sql.json([{ type: 'manual', description: 'January markets', amount: 8000 }])},'emailed')`;
  await sql`insert into market.vendor_payments(monthly_invoice_id,amount,payment_method,paid_at) values(${invId},3000,'Cash',now())`;
  globalThis.__who = { admin: true, email: 'organizer@test' };
  // The recorder stands in for the app's sql object from here on:
  // every query the handler issues is logged before it runs.
  globalThis.__queries = [];
  const inner = sql;
  const recorder = (strings, ...values) => { globalThis.__queries.push(strings.join(' ')); return inner(strings, ...values); };
  recorder.json = inner.json;
  recorder.begin = inner.begin;
  globalThis.__sql = recorder;
});

const get = async () => {
  const res = await handler(new Request('https://market.test/.netlify/functions/monthly-invoices', { method: 'GET' }));
  return { status: res.status, body: await res.json() };
};

test('§142 (behavioral): two list GETs run the vendor_invoices ALTER exactly once — and the payments attach lands', async () => {
  const first = await get();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.invoices.length, 1, 'the seeded invoice lists');
  const inv = first.body.invoices[0];
  assert.equal(inv.payments.length, 1, 'the any(::uuid[]) attach found the payment through the real handler');
  assert.equal(inv.paid_total, 3000, 'paid_total is the ledger sum');
  const altersAfterFirst = globalThis.__queries.filter(q => /alter table market\.vendor_invoices/i.test(q)).length;
  assert.equal(altersAfterFirst, 1, 'the first GET on a cold instance runs the guarded DDL once');

  const second = await get();
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.invoices.length, 1, 'the second GET still lists');
  const altersAfterSecond = globalThis.__queries.filter(q => /alter table market\.vendor_invoices/i.test(q)).length;
  assert.equal(altersAfterSecond, 1, 'the second GET on the warm instance runs NO DDL — the read path is lock-free');
});
