// §140 — Monthly Billing: cancelled-bill resurrection, hard delete of
// cancelled invoices, and Add Bill confirm-and-send (Scott, Dec 17,
// 2026).
//
// BUG: add-bill looked up the vendor's row for the period with no
// status filter. Scott cancelled Verde Soap & Candle Co's January
// 2027 bill, re-added it, and the new charge was stapled onto the
// CANCELLED row — status untouched, so the roster (which counts only
// non-cancelled rows) still read "not billed" and the tap looked like
// a no-op. Now a cancelled row starts FRESH on add-bill: items
// replaced with the new submission (the corrected complete bill),
// status back to draft, every accumulated field cleared — unless the
// cancelled row carries recorded payments, which are never silently
// orphaned (refuse with a clear error).
//
// DELETE: Scott — "just totally delete both cxl invoices and I will
// redo it." There was no way to remove a monthly invoice row at all.
// The new 'delete' action is cancelled-only, refuses rows with
// payments, voids a still-linked Stripe invoice via the §138 helper,
// deletes, and audits.
//
// AUTO-SEND: Scott approved the design ("Yup that works") — the v2
// Add Bill submit now opens a confirm sheet: Add & Send (add-bill,
// then stripe-send, the returned row painted already-sent) or Save as
// draft (the old behavior). A failed send never loses the bill. The
// classic panel got the same flow in its native confirm() idiom.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');
const MI = read('netlify/functions/monthly-invoices.mjs');
const BILLING = read('public/v2/js/billing.js');
const CLASSIC = read('public/organizer-tools.js');
const STRIPE = read('server/stripe.mjs');

// ---------------------------------------------------------------- static pins
test('§140 server: add-bill resurrects a cancelled row fresh instead of appending to it', () => {
  assert.ok(MI.includes("'monthly bill re-added after cancel'"), 'the resurrection has its own audit action');
  assert.ok(MI.includes("String(i.status||'').toLowerCase()==='cancelled'"), 'the cancelled branch keys on the existing row status');
  assert.ok(MI.includes("items=${sql.json([item])},due_date=${dueNew},status='draft'"), 'items are REPLACED with just the new item and status returns to draft (§144: the fresh bill defaults its due date to the period 1st via dueNew)');
  assert.ok(MI.includes('late_fee_exempt_at=null,late_fee_voided_at=null'), 'the §144 fee stamps are cleared too — a resurrected bill starts with a clean fee state');
  assert.ok(MI.includes('cancelled_at=null,cancel_reason=null'), 'the cancel stamps are cleared');
  assert.ok(MI.includes('monthly_bookings_cancelled_at=null'), "the ladder's claim stamp is cleared so the new bill can be laddered again");
  assert.ok(MI.includes('stripe_invoice_id=null'), 'the stale Stripe id is cleared (cancel already voided it, §138)');
  assert.ok(MI.includes('discount=0'), 'a stale discount does not leak into the corrected bill');
  assert.ok(MI.includes('late_fee=0'), 'a stale late fee does not leak into the corrected bill');
  assert.ok(MI.includes('promised_pay_date=null'), 'a stale promised date does not leak into the corrected bill');
  assert.ok(MI.includes('with recorded payments, so a new bill cannot reuse it'), 'a cancelled row with payments refuses, with the way out named');
  // The live-row append path is untouched.
  assert.ok(MI.includes('const items=[...(i.items||[]),item],total=items.reduce((a,x)=>a+Number(x.amount||0),0)'), 'non-cancelled rows still append exactly as before');
});

test('§140 server: delete action is cancelled-only, payment-guarded, voids Stripe first, audits', () => {
  assert.ok(MI.includes("action==='delete'"), 'the delete action exists');
  assert.ok(MI.includes("Only cancelled invoices can be deleted. Cancel the invoice first."), 'non-cancelled rows are refused');
  assert.ok(MI.includes("This invoice has recorded payments and cannot be deleted."), 'rows with payments are refused');
  assert.ok(MI.includes("'monthly invoice deleted'"), 'the delete audits');
  assert.ok(MI.includes('vendor_email:cur.vendor_email,billing_period:cur.billing_period'), 'the audit carries vendor email, period and amount');
  const del = MI.slice(MI.indexOf("action==='delete'"), MI.indexOf("action==='stripe-send'"));
  assert.ok(del.indexOf('voidStripeInvoiceOnCancel') >= 0, 'delete voids via the §138 helper');
  assert.ok(del.indexOf('voidStripeInvoiceOnCancel') < del.indexOf('delete from market.vendor_invoices'), 'the void happens before the row is deleted');
});

test('§140 server: stripe-send leaves the row marked sent (draft → emailed)', () => {
  // createAndSendStripeInvoiceMonthly advances a draft row to the
  // existing 'emailed' status when the Stripe invoice goes out, so
  // the Status dropdown and the outstanding filters read it as sent.
  const fn = STRIPE.slice(STRIPE.indexOf('export async function createAndSendStripeInvoiceMonthly'));
  assert.ok(fn.includes("status=case when status='draft' then 'emailed' else status end"), 'a sent monthly bill reads Emailed / Outstanding');
  assert.ok(MI.includes("action==='stripe-send'"), 'the monthly stripe-send action is the send path');
});

test('§140 v2: Add Bill opens a confirm sheet — Add & Send, or Save as draft', () => {
  assert.ok(BILLING.includes('function addBillSheet(payload, info)'), 'the confirm sheet exists');
  assert.ok(BILLING.includes('Add & Send'), 'the primary send action is offered');
  assert.ok(BILLING.includes('Save as draft'), 'the draft fallback is offered');
  assert.ok(BILLING.includes('Add & Send emails the vendor a Stripe invoice now.'), 'the sheet says what sending does');
  assert.ok(BILLING.includes('will show Seastide'), 'the Seastide line is on the sheet');
  assert.ok(BILLING.includes('Covers: '), 'the sheet lists the checked market dates');
  assert.ok(BILLING.includes("Stripe is not connected yet, so this bill will be saved as a draft"), 'Stripe-off degrades to a plain Add Bill, never a dead end');
  // The form submit routes through the sheet — the roster prefill
  // fills this same form, so it inherits the flow.
  const submit = BILLING.slice(BILLING.indexOf("querySelector('#v2-bill-add-form').onsubmit"), BILLING.indexOf('// §48 — Monthly billing roster'));
  assert.ok(submit.includes('addBillSheet(payload, {'), 'submit opens the confirm sheet');
  assert.ok(!submit.includes("miCall('add-bill'"), 'submit no longer fires add-bill directly');
});

test('§140 v2: Add & Send runs add-bill then stripe-send, paints the row, and a failed send keeps the bill', () => {
  const sheet = BILLING.slice(BILLING.indexOf('function addBillSheet'), BILLING.indexOf('function shownInvoices()'));
  const addIx = sheet.indexOf("miCall('add-bill', payload)");
  const sendIx = sheet.indexOf("miCall('stripe-send', { id: added?.invoice?.id })");
  assert.ok(addIx >= 0 && sendIx > addIx, 'add-bill runs before stripe-send, against the returned invoice id');
  assert.ok(sheet.includes('applyInvoiceRow(added?.invoice)'), 'the added row is painted immediately');
  assert.ok(sheet.includes('applyInvoiceRow(sent?.invoice)'), 'the sent row is painted already-sent');
  assert.ok(sheet.includes("ctx.toast('Bill added — Stripe invoice sent.')"), 'success toasts the send');
  assert.ok(sheet.includes('"Bill added, but the Stripe invoice didn\'t send: " + e2.message'), 'a failed send says the bill survived, with the error');
});

test('§140 v2: cancelled cards carry Delete invoice behind a permanent-delete confirm', () => {
  assert.ok(BILLING.includes('data-bill-act="delete"'), 'the Delete invoice button renders');
  assert.ok(BILLING.includes("i.status === 'cancelled' ? '<button class=\"btn small danger\" data-bill-act=\"delete\">Delete invoice</button>'"), 'only cancelled cards get it, in danger styling');
  assert.ok(BILLING.includes('function deleteSheet(i)'), 'the confirm sheet exists');
  assert.ok(BILLING.includes('This permanently deletes the cancelled invoice'), 'the sheet says it is permanent');
  assert.ok(BILLING.includes("miCall('delete', { id: i.id })"), 'the sheet calls the delete action');
  assert.ok(BILLING.includes('removeInvoiceRow'), 'the card is removed in place (§139 pattern extended)');
  assert.ok(BILLING.includes("else if (act === 'delete') deleteSheet(inv);"), 'the button is wired');
});

test('§140 classic: same delete button and add → confirm → send flow, classic idioms', () => {
  assert.ok(CLASSIC.includes('data-delete-invoice'), 'cancelled classic cards get Delete Invoice');
  assert.ok(CLASSIC.includes("action=delete"), 'the classic delete calls the delete action');
  assert.ok(CLASSIC.includes('This permanently deletes it and cannot be undone.'), 'the classic confirm says permanent');
  assert.ok(CLASSIC.includes('Add this bill and email '), 'the classic add confirms before sending');
  assert.ok(CLASSIC.includes('Save the bill as a draft instead?'), 'declining the send offers the draft');
  assert.ok(CLASSIC.includes('"Bill added, but the Stripe invoice didn\'t send: "'), 'a failed classic send keeps the bill and says so');
  const addIx = CLASSIC.indexOf("action=add-bill");
  const sendIx = CLASSIC.indexOf("action=stripe-send");
  assert.ok(addIx >= 0 && sendIx > addIx, 'classic add-bill precedes its stripe-send');
});

test('§140: v2 cache stamp is 20261220-149', () => {
  assert.ok(BILLING.includes('?v=20261220-149'), 'billing.js imports carry the §140 stamp');
  assert.ok(read('public/v2/js/version.js').includes("VERSION = '20261220-149'"), 'version.js carries the §140 stamp');
});

// ------------------------------------------------- behavioral harness
// monthly-invoices.mjs through its real default handler (the §41
// harness): imports stripped, core mocked — audit and the Stripe
// void-on-cancel helper record their calls for assertion.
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

let handler, db, sql, seq = 0;
const nid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');

test.before(async () => {
  let source = await readFile(join(root, 'netlify/functions/monthly-invoices.mjs'), 'utf8');
  source = source.replace(/^import .*;\n/gm, '');
  const mock = `
const db=()=>globalThis.__sql;
const identity=async()=>globalThis.__who;
const queue=async()=>{throw Error('no mail in §140 tests');};
const flushMail=async()=>{};
const audit=async(tx,u,action,detail)=>{globalThis.__audits.push([action,detail]);};
const stripeConfigured=()=>false;
const createAndSendStripeInvoiceMonthly=async()=>{throw Error('Stripe is not connected yet.');};
const voidStripeInvoiceOnCancel=async(sql2,actor,invoiceId,detail)=>{globalThis.__voids.push([invoiceId,detail]);return {handled:true,status:'void'};};
const SEASTIDE_NOTE='Trinity Crafters Market is a Seastide Co. — your invoice and card charge will show Seastide.';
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
    create unique index vendor_invoices_email_period_key on market.vendor_invoices(lower(vendor_email), billing_period);
    create table market.vendor_payments(
      id uuid primary key default gen_random_uuid(), monthly_invoice_id uuid, vendor_id uuid,
      amount integer not null, payment_method text, paid_at timestamptz, note text, recorded_by text,
      receipt_sent_at timestamptz, created_at timestamptz not null default now());
    create table market.outbox(id uuid primary key, recipient text, subject text, body text, html_body text, sent_at timestamptz, error text, created_at timestamptz not null default now());
    create table market.applications(id uuid primary key, name text, business text, email text, billing_day integer, billing_notes text, monthly_billing_active boolean not null default false, regular_vendor boolean not null default false);
    create table market.vendor_profiles(id uuid primary key default gen_random_uuid(), email text unique, regular_vendor boolean not null default false);
    create table market.locations(id uuid primary key, name text, market_name text);
    create table market.events(id uuid primary key, date date, location_id uuid);
    create table market.bookings(id uuid primary key, application_id uuid, event_id uuid, space text, price integer not null default 0, status text not null default 'approved');`);
  sql = pgliteSql(db);
  globalThis.__sql = sql;
  globalThis.__db = db;
  globalThis.__who = { admin: true, email: 'organizer@test' };
  globalThis.__audits = [];
  globalThis.__voids = [];
});

const post = async (action, body) => {
  const res = await handler(new Request('https://market.test/.netlify/functions/monthly-invoices?action=' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
};
const rowById = async id => (await sql`select * from market.vendor_invoices where id=${id}`)[0];
const auditsFor = action => globalThis.__audits.filter(a => a[0] === action);

// Verde-shaped: a cancelled January 2027 bill carrying everything a
// lived-then-cancelled row accumulates.
async function seedCancelled({ withPayment = false, stripeId = null } = {}) {
  const id = nid();
  const email = 'verde' + seq + '@test';
  await sql`insert into market.vendor_invoices(id,vendor_email,vendor_name,business,billing_period,amount,discount,late_fee,items,due_date,status,cancel_reason,cancelled_at,stripe_invoice_id,promised_pay_date,monthly_bookings_cancelled_at)
    values(${id},${email},'Joe Meunier','Verde Soap & Candle Co','2027-01',4000,500,2500,${sql.json([{ type: 'manual', description: 'Old wrong bill', amount: 2000 }, { type: 'manual', description: 'Old wrong bill 2', amount: 2000 }])},null,'cancelled','Amount was wrong',now(),${stripeId},'2027-01-15',now())`;
  if (withPayment) await sql`insert into market.vendor_payments(monthly_invoice_id,amount,payment_method,paid_at) values(${id},1000,'Cash',now())`;
  return { id, email };
}

test('§140 (behavioral): add-bill on a cancelled row resurrects it fresh — items replaced, status draft, stale fields cleared', async () => {
  const { id, email } = await seedCancelled({ stripeId: 'in_oldverde' });
  globalThis.__audits = [];
  const res = await post('add-bill', { vendor_email: email, vendor_name: 'Joe Meunier', business: 'Verde Soap & Candle Co', description: 'January markets', amount: '45.00', billing_period: '2027-01', due_date: '2027-01-01', event_ids: [] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const row = await rowById(id);
  assert.equal(row.status, 'draft', 'the row is a live draft again');
  assert.equal(row.amount, 4500, 'the amount is the NEW bill only — nothing stapled on');
  assert.equal(row.items.length, 1, 'items were replaced, not appended');
  assert.equal(row.items[0].description, 'January markets');
  assert.equal(row.discount, 0, 'the old discount is gone');
  assert.equal(row.late_fee, 0, 'the old late fee is gone');
  assert.equal(row.promised_pay_date, null, 'the old promised date is gone');
  assert.equal(row.monthly_bookings_cancelled_at, null, "the ladder's claim stamp is cleared");
  assert.equal(row.cancelled_at, null, 'cancelled_at cleared');
  assert.equal(row.cancel_reason, null, 'cancel_reason cleared');
  assert.equal(row.stripe_invoice_id, null, 'the stale Stripe id is cleared');
  assert.equal(row.due_date instanceof Date ? row.due_date.toISOString().slice(0, 10) : String(row.due_date).slice(0, 10), '2027-01-01', 'the new due date is the submitted one');
  assert.equal(auditsFor('monthly bill re-added after cancel').length, 1, 'the resurrection audits distinctly');
  assert.equal(auditsFor('monthly bill added').length, 0, 'the plain append audit does not fire for a resurrection');
});

test('§140 (behavioral): add-bill on the resurrected (live) row still appends, as before', async () => {
  const { email } = await seedCancelled({});
  await post('add-bill', { vendor_email: email, description: 'First', amount: '40.00', billing_period: '2027-01', event_ids: [] });
  globalThis.__audits = [];
  const res = await post('add-bill', { vendor_email: email, description: 'Second charge', amount: '10.00', billing_period: '2027-01', event_ids: [] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.invoice.items.length, 2, 'a live row gains the extra charge line');
  assert.equal(res.body.invoice.amount, 5000, 'the total is the sum of both charges');
  assert.equal(auditsFor('monthly bill added').length, 1, 'the append audits as a plain add');
});

test('§140 (behavioral): add-bill refuses a cancelled row that carries recorded payments', async () => {
  const { id, email } = await seedCancelled({ withPayment: true });
  const res = await post('add-bill', { vendor_email: email, description: 'Retry', amount: '45.00', billing_period: '2027-01', event_ids: [] });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /recorded payments/);
  const row = await rowById(id);
  assert.equal(row.status, 'cancelled', 'the row is untouched');
  assert.equal(row.items.length, 2, 'nothing was stapled on');
});

test('§140 (behavioral): delete refuses a non-cancelled invoice', async () => {
  const id = nid();
  await sql`insert into market.vendor_invoices(id,vendor_email,billing_period,amount,items,status) values(${id},${'live' + seq + '@test'},'2027-01',4000,${sql.json([])},'draft')`;
  const res = await post('delete', { id });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /Only cancelled invoices can be deleted/);
  assert.ok(await rowById(id), 'the row survives');
});

test('§140 (behavioral): delete refuses a cancelled invoice with recorded payments', async () => {
  const { id } = await seedCancelled({ withPayment: true });
  const res = await post('delete', { id });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /recorded payments/);
  assert.ok(await rowById(id), 'the row survives');
});

test('§140 (behavioral): delete removes a cancelled invoice, voiding its Stripe invoice first, and audits', async () => {
  const { id, email } = await seedCancelled({ stripeId: 'in_verde140' });
  globalThis.__audits = [];
  globalThis.__voids = [];
  const res = await post('delete', { id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.deleted, true);
  assert.equal(res.body.deleted_id, id);
  assert.equal(await rowById(id), undefined, 'the row is gone');
  assert.deepEqual(globalThis.__voids.map(v => v[0]), ['in_verde140'], 'the linked Stripe invoice was voided via the §138 helper');
  const del = auditsFor('monthly invoice deleted');
  assert.equal(del.length, 1, 'the delete audits');
  assert.equal(del[0][1].vendor_email, email, 'the audit carries the vendor email');
  assert.equal(del[0][1].billing_period, '2027-01', 'the audit carries the period');
  assert.equal(del[0][1].amount, 4000, 'the audit carries the final amount');
});

test('§140 (behavioral): delete of a cancelled invoice with no Stripe link voids nothing', async () => {
  const { id } = await seedCancelled({});
  globalThis.__voids = [];
  const res = await post('delete', { id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(globalThis.__voids.length, 0, 'no Stripe call without a Stripe id');
  assert.equal(await rowById(id), undefined, 'the row is gone');
});
