// §143 — false-paid trace + repair, unpaid-card buttons, and comps
// (Scott, Dec 17, 2026).
//
// ITEM 1 — THE TRACE. Verde Soap & Candle Co's BOOKING showed
// "Paid · $55" though she never paid. Every code path that can stamp
// a booking paid was traced: vendor-payment (ledger row first),
// the booking action's held→paid (payment reference required),
// reinstate-booking (reference required), Stripe settle (a Stripe
// invoice Stripe reports paid), $0-coupon settle, vendor-credit
// (Scott-issued credit) — all money-backed, all audited. The
// monthly-billing paths the hypothesis blamed NEVER write bookings
// at all (create / add-bill / stripe-send / record-payment /
// reconcileStatus touch vendor_invoices + the ledger only; the
// monthly settle stamps the monthly invoice, not its bookings) —
// pinned below. The false-paid disease that DOES exist in code is
// on the imported side: the PDF import inserted attendees with
// payment_status NULL and every roster read defaulted NULL to
// 'paid' (v2 data.js, v2 setup.js, server moves, api setup rows,
// classic app ×3) while the Invoice Center defaulted the same NULL
// to 'unpaid' — an imported vendor was "paid" on the roster and
// "unpaid" in the Invoice Center simultaneously, with no money
// anywhere. §143 makes the import write 'unpaid' explicitly and
// flips every NULL default to 'unpaid'. For a BOOKING stamped paid
// with nothing behind it, the new organizer-only 'mark-unpaid'
// correction (server/payment-state.mjs) restores approved/unpaid —
// refusing when a ledger payment exists or Stripe reports the
// linked invoice paid — and audits 'payment stamp corrected'.
//
// ITEM 2 — unpaid cards (Event Day + Attendees) gain Resend invoice
// (api 'stripe-resend': re-sends the SAME Stripe invoice via
// /v1/invoices/{id}/send, falling back to create-and-send when none
// exists; hidden when Stripe is off) and a Paid button opening the
// record-payment sheet (no 'GoDaddy Invoice' method, §141).
//
// ITEM 3 — comps. Bookings: a flag (comped_at + comp_reason) —
// booking status is a workflow state, not a payment state.
// Imported: payment_status='comped' with comp_prev_status kept for
// an exact undo — every existing consumer compares payment_status
// to 'paid'/'unpaid', so 'comped' fails safe. Comped records render
// a neutral Comped chip, leave invoiceRows()/Bill All/monthly
// create, and are skipped by the §45 ladder, the 24h hold rule and
// the §46 ladder's cancel rung. Comping voids a live Stripe invoice
// (§138 helper) and refuses records with real payments.
import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');
const API = read('netlify/functions/api.mjs');
const MI = read('netlify/functions/monthly-invoices.mjs');
const MAINT = read('netlify/functions/maintenance.mjs');
const ORGTOOLS = read('netlify/functions/organizer-tools.mjs');
const STRIPE = read('server/stripe.mjs');
const PAYSTATE = read('server/payment-state.mjs');
const DATA = read('public/v2/js/data.js');
const SETUP = read('public/v2/js/setup.js');
const MOVES = read('server/moves.mjs');
const CLASSIC = read('public/app.js');
const EVENTDAY = read('public/v2/js/eventday.js');
const ATTENDEES = read('public/v2/js/attendees.js');
const MONEY = read('public/v2/js/money.js');
const BILLING = read('public/v2/js/billing.js');

// ---------------------------------------------------------- Item 1 pins
test('§143 item 1: monthly billing never stamps bookings — the coverage paths do not write bookings at all', () => {
  assert.ok(!MI.includes('update market.bookings'), 'monthly-invoices.mjs contains no booking update of any kind');
  assert.ok(!MI.includes('bookings set status'), 'monthly-invoices.mjs never writes a booking status');
  assert.ok(MI.includes("update market.vendor_invoices set status='paid'"), 'its only paid write is the monthly invoice row itself (reconcileStatus, from ledger payments)');
  const settle = STRIPE.slice(STRIPE.indexOf('export async function settleStripeInvoicePaid'));
  assert.ok(settle.includes("update market.vendor_invoices set status='paid'"), 'monthly settle stamps the monthly invoice');
  assert.ok(settle.includes("update market.bookings set status='paid',payment_reference=${invoice.id}"),
    'booking settle only fires for the invoice id matched on the booking itself (a paid Stripe invoice)');
});

test('§143 item 1: the import writes a payment status, and no read path defaults a missing one to paid anymore', () => {
  assert.ok(API.includes("const payStatus=['paid','unpaid','monthly'].includes(String(row.payment_status||'').toLowerCase())?String(row.payment_status).toLowerCase():'unpaid';"),
    'import-attendees stores an explicit status, defaulting to unpaid');
  assert.ok(API.includes('attendance_state,payment_status)'), 'the import insert carries payment_status');
  assert.ok(API.includes("coalesce(nullif(i.payment_status,''),'unpaid') status"), 'api setup rows default a missing status to unpaid');
  assert.ok(DATA.includes("i.payment_status || 'unpaid'"), 'v2 data.js defaults a missing imported status to unpaid');
  assert.ok(!DATA.includes("payment_status || 'paid'"), 'v2 data.js no longer defaults to paid');
  assert.ok(SETUP.includes("(i.payment_status || 'unpaid')"), 'v2 setup.js defaults to unpaid');
  assert.ok(MOVES.includes("(r.payment_status || 'unpaid')"), 'server moves default to unpaid');
  assert.ok(!CLASSIC.includes("payment_status||'paid'"), 'classic app no longer defaults to paid anywhere');
});

test('§143 item 1: mark-unpaid is a guarded, audited correction', () => {
  assert.ok(API.includes("if(action==='mark-unpaid')"), 'the api action exists');
  assert.ok(PAYSTATE.includes("'payment stamp corrected'"), 'the correction audits as payment stamp corrected');
  assert.ok(PAYSTATE.includes('has payments recorded in the Payment Log'), 'a booking with ledger payments is refused');
  assert.ok(PAYSTATE.includes("status='approved',paid_at=null,payment_reference=null,payment_method=null"),
    'the stamp is fully cleared and the booking returns to approved');
  assert.ok(EVENTDAY.includes('data-more-act="mark-unpaid"'), 'Event Day More menu carries Mark unpaid for paid bookings');
  assert.ok(ATTENDEES.includes('data-more="mark-unpaid"'), 'Attendees More menu carries Mark unpaid for paid bookings');
});

// ---------------------------------------------------------- Item 2 pins
test('§143 item 2: stripe-resend re-sends the same invoice, with create-and-send fallback', () => {
  assert.ok(STRIPE.includes('export async function resendStripeInvoice('), 'stripe.mjs exports the resend helper');
  assert.ok(STRIPE.includes("'/send'"), 'the helper posts to the invoice send endpoint');
  assert.ok(STRIPE.includes("if(inv.status==='paid')throw Error('That invoice is already paid"), 'a paid invoice refuses the resend');
  assert.ok(STRIPE.includes("inv.status==='void'||inv.status==='uncollectible'"), 'a void invoice refuses the resend');
  assert.ok(API.includes("if(action==='stripe-resend')"), 'the api action exists');
  assert.ok(API.includes("'stripe invoice resent'"), 'the resend is audited');
  assert.ok(API.includes('await createAndSendStripeInvoiceImported(sql,u,p.id)'), 'imported fallback is the existing create-and-send');
  assert.ok(API.includes('const invoice=await createAndSendStripeInvoice(sql,u,p.id)'), 'booking fallback is the existing create-and-send');
  assert.ok(API.includes('not a Stripe invoice, so there is nothing to resend in Stripe'), 'a manual reference is reported, not faked');
});

test('§143 item 2: unpaid cards carry Resend invoice + Paid; the sheet has no GoDaddy Invoice method', () => {
  for (const [name, src] of [['eventday', EVENTDAY], ['attendees', ATTENDEES]]) {
    assert.ok(src.includes('data-act="resend"'), name + ': Resend invoice button is wired');
    assert.ok(src.includes('>Resend invoice</button>'), name + ': the button is labelled Resend invoice');
    assert.ok(src.includes("api('stripe-resend'"), name + ': the button calls stripe-resend');
    assert.ok(src.includes('Invoice re-sent to '), name + ': the toast names the recipient');
    assert.ok(!src.includes('<option>GoDaddy Invoice</option>'), name + ': no GoDaddy Invoice payment method (§141)');
  }
  assert.ok(EVENTDAY.includes('data-act="pay"'), 'eventday: the Paid button is wired');
  assert.ok(EVENTDAY.includes('>Paid</button>'), 'eventday: the button is labelled Paid');
  assert.ok(EVENTDAY.includes("api('vendor-payment'"), 'eventday: Paid opens the vendor-payment record sheet');
  assert.ok(ATTENDEES.includes('data-act="pay"'), 'attendees: the record-payment button stays wired');
});

// ---------------------------------------------------------- Item 3 pins
test('§143 item 3: comp actions, audits and menu wiring', () => {
  assert.ok(API.includes("if(action==='mark-comped')") && API.includes("if(action==='undo-comp')"), 'both api actions exist');
  assert.ok(PAYSTATE.includes("'marked comped'") && PAYSTATE.includes("'comp undone'"), 'both directions audit');
  assert.ok(PAYSTATE.includes("payment_status='comped'"), 'imported comp is a payment_status value');
  assert.ok(PAYSTATE.includes('comp_prev_status'), 'the prior imported status is kept for undo');
  assert.ok(PAYSTATE.includes('comped_at=now(),comp_reason='), 'booking comp is the comped_at flag + reason');
  assert.ok(PAYSTATE.includes('voidStripeInvoiceOnCancel'), 'comping voids a live Stripe invoice via the §138 helper');
  assert.ok(PAYSTATE.includes('has recorded payments and cannot be comped'), 'records with real payments refuse the comp');
  for (const [name, src] of [['eventday', EVENTDAY], ['attendees', ATTENDEES]]) {
    assert.ok(src.includes('Mark as comped'), name + ': the More menu offers Mark as comped');
    assert.ok(src.includes('Undo comp'), name + ': the More menu offers Undo comp');
    assert.ok(src.includes("api('mark-comped'") && src.includes("api('undo-comp'"), name + ': the menu calls the comp actions');
    assert.ok(src.includes("r.payStatus === 'comped'"), name + ': the card renders a Comped chip');
  }
});

test('§143 item 3: every consumer treats comped as owes-nothing', () => {
  assert.ok(MONEY.includes('!x.comped_at'), 'invoiceRows drops comped bookings');
  assert.ok(MONEY.includes("x.payment_status !== 'comped'"), 'invoiceRows drops comped imported rows');
  assert.ok(BILLING.includes('if (b.comped_at) continue;'), 'Bill All booked-date derivation skips comped bookings');
  assert.ok(MI.includes("b.status in ('approved','held') and b.comped_at is null"), 'monthly create-from-bookings skips comped bookings');
  assert.ok((MAINT.match(/b\.comped_at is null/g) || []).length >= 3, 'maintenance skips comped bookings in the §45 ladder, the 24h hold rule and the §46 cancel rung');
  assert.ok(MAINT.includes("coalesce(i.payment_status,'')<>'comped'"), 'the §46 cancel rung skips comped imported records');
  assert.ok(ORGTOOLS.includes("coalesce(payment_status,'')<>'comped'"), 'mark-monthly-paid cannot flip a comped record to paid');
  assert.ok(DATA.includes("b.comped_at ? 'comped'"), 'data.js shapes a comped booking as its own pay state');
  assert.ok(DATA.includes("i.payment_status === 'comped' ? 'comped'"), 'data.js shapes a comped imported record as its own pay state');
});

// ---------------------------------------------------------- behavioral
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

async function seededDb() {
  const db = new PGlite();
  await db.exec(`create schema market;
    create table market.applications(id uuid primary key, name text, email text, business text, stripe_customer_id text);
    create table market.locations(id uuid primary key, name text, address text);
    create table market.events(id uuid primary key, location_id uuid, date date);
    create table market.bookings(id uuid primary key, application_id uuid, event_id uuid, space text, price integer, status text, invoice_reference text, payment_reference text, payment_method text, paid_at timestamptz, hold_until timestamptz, comped_at timestamptz, comp_reason text);
    create table market.imported_attendees(id uuid primary key, event_id uuid, name text, business text, email text, space text, invoice_amount integer, payment_status text, payment_method text, payment_reference text, paid_at timestamptz, cancelled boolean default false, stripe_invoice_id text, comp_reason text, comp_prev_status text);
    create table market.vendor_invoices(id uuid primary key, vendor_id uuid, vendor_email text, vendor_name text, business text, billing_period text, amount integer, discount integer default 0, late_fee integer default 0, status text, stripe_invoice_id text, paid_at timestamptz, updated_at timestamptz, sent_at timestamptz);
    create table market.vendor_payments(id uuid primary key default gen_random_uuid(), booking_id uuid, imported_attendee_id uuid, monthly_invoice_id uuid, vendor_id uuid, amount integer, payment_method text, paid_at timestamptz, note text, recorded_by text);
    create table market.vendors(id uuid primary key, email text);
    create table market.audit(id uuid primary key default gen_random_uuid(), actor text, action text, detail jsonb, created_at timestamptz default now());`);
  return { db, sql: pgliteSql(db) };
}

function stubStripe(invoices) {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url), method = opts.method || 'GET';
    calls.push({ url: u, method });
    const reply = v => ({ ok: true, status: 200, json: async () => v });
    const m = u.match(/\/v1\/invoices\/(in_[a-z0-9]+)(\/void|\/send|\/finalize)?$/i);
    if (!m) throw Error('unexpected Stripe call: ' + u);
    const [, id, path] = m;
    if (!(id in invoices)) return { ok: false, status: 404, json: async () => ({ error: { message: 'No such invoice' } }) };
    if (method === 'GET') return reply({ id, status: invoices[id] });
    if (method === 'DELETE') { invoices[id] = 'deleted'; return reply({ id, status: 'draft', deleted: true }); }
    if (method === 'POST' && path === '/void') { invoices[id] = 'void'; return reply({ id, status: 'void' }); }
    if (method === 'POST' && path === '/finalize') { invoices[id] = 'open'; return reply({ id, status: 'open' }); }
    if (method === 'POST' && path === '/send') return reply({ id, status: invoices[id] });
    throw Error('unexpected Stripe call: ' + method + ' ' + u);
  };
  return { calls, restore: () => { globalThis.fetch = realFetch; } };
}

async function withKey(fn) {
  process.env.STRIPE_SECRET_KEY = 'sk_test_stub';
  try { return await fn(); }
  finally { delete process.env.STRIPE_SECRET_KEY; }
}
const actor = { email: 'org@example.com' };

test('§143 behavioral: resendStripeInvoice sends the same invoice; paid and void refuse', async () => {
  const { resendStripeInvoice } = await import('../server/stripe.mjs');
  await withKey(async () => {
    const invoices = { in_open9: 'open', in_draft9: 'draft', in_paid9: 'paid', in_void9: 'void' };
    const stub = stubStripe(invoices);
    try {
      const r = await resendStripeInvoice('in_open9');
      assert.equal(r.id, 'in_open9');
      assert.ok(stub.calls.some(c => c.method === 'POST' && c.url.endsWith('/v1/invoices/in_open9/send')), 'the open invoice is re-sent in place');
      assert.ok(!stub.calls.some(c => c.url.endsWith('/v1/invoices') && c.method === 'POST'), 'no new invoice is created');
      await resendStripeInvoice('in_draft9');
      assert.ok(stub.calls.some(c => c.url.endsWith('/v1/invoices/in_draft9/finalize')), 'a draft is finalized before sending');
      await assert.rejects(resendStripeInvoice('in_paid9'), /already paid/);
      await assert.rejects(resendStripeInvoice('in_void9'), /voided/);
      await assert.rejects(resendStripeInvoice('GD-123'), /no Stripe invoice/);
    } finally { stub.restore(); }
  });
  await assert.rejects(resendStripeInvoice('in_open9'), /not connected/, 'unconfigured Stripe refuses plainly');
});

test('§143 behavioral: mark-unpaid restores an unpaid booking only when no money is recorded', async () => {
  const { sql } = await seededDb();
  const { markBookingUnpaid } = await import('../server/payment-state.mjs');
  const appId = crypto.randomUUID(), evId = crypto.randomUUID();
  const mk = async (over = {}) => {
    const id = crypto.randomUUID();
    await sql`insert into market.bookings(id,application_id,event_id,space,price,status,payment_reference,payment_method,paid_at) values(${id},${appId},${evId},'indoor',5500,${over.status || 'paid'},${over.ref ?? 'GD-778'},${over.method ?? 'GoDaddy Payments'},now())`;
    return id;
  };
  // The Verde shape: paid stamp, manual reference, no ledger rows.
  const verde = await mk();
  const r = await markBookingUnpaid(sql, actor, verde);
  assert.equal(r.status, 'approved');
  const [b] = await sql`select * from market.bookings where id=${verde}`;
  assert.equal(b.status, 'approved');
  assert.equal(b.paid_at, null);
  assert.equal(b.payment_reference, null);
  assert.equal(b.payment_method, null);
  const audits = await sql`select * from market.audit where action='payment stamp corrected'`;
  assert.equal(audits.length, 1);
  assert.equal(audits[0].detail.id, verde);
  // A ledger payment blocks the correction.
  const withPay = await mk();
  await sql`insert into market.vendor_payments(booking_id,amount,payment_method,paid_at,recorded_by) values(${withPay},5500,'Cash',now(),${actor.email})`;
  await assert.rejects(markBookingUnpaid(sql, actor, withPay), /Payment Log/);
  const [b2] = await sql`select status from market.bookings where id=${withPay}`;
  assert.equal(b2.status, 'paid', 'a booking with recorded money stays paid');
  // A Stripe-paid invoice blocks it; a Stripe-open one does not.
  await withKey(async () => {
    const stub = stubStripe({ in_paid143: 'paid', in_open143: 'open' });
    try {
      const stripePaid = await mk({ ref: 'in_paid143', method: 'Stripe' });
      await assert.rejects(markBookingUnpaid(sql, actor, stripePaid), /already paid in Stripe/);
      const stripeOpen = await mk({ ref: 'in_open143', method: 'Stripe' });
      await markBookingUnpaid(sql, actor, stripeOpen);
      const [b3] = await sql`select status from market.bookings where id=${stripeOpen}`;
      assert.equal(b3.status, 'approved', 'an open Stripe invoice proves the stamp false and the correction lands');
    } finally { stub.restore(); }
  });
  // Not paid at all → nothing to correct.
  const approved = await mk({ status: 'approved' });
  await assert.rejects(markBookingUnpaid(sql, actor, approved), /not marked paid/);
});

test('§143 behavioral: comping a booking flags it, frees the hold and voids its Stripe invoice', async () => {
  const { sql } = await seededDb();
  const { markComped, undoComp } = await import('../server/payment-state.mjs');
  const appId = crypto.randomUUID(), evId = crypto.randomUUID();
  const heldId = crypto.randomUUID(), okId = crypto.randomUUID(), paidId = crypto.randomUUID(), ledgerId = crypto.randomUUID();
  await sql`insert into market.bookings(id,application_id,event_id,space,price,status,invoice_reference,hold_until) values(${heldId},${appId},${evId},'indoor',5500,'held','in_held143',now()+interval '24 hours')`;
  await sql`insert into market.bookings(id,application_id,event_id,space,price,status) values(${okId},${appId},${evId},'indoor',4000,'approved')`;
  await sql`insert into market.bookings(id,application_id,event_id,space,price,status,paid_at) values(${paidId},${appId},${evId},'indoor',4000,'paid',now())`;
  await sql`insert into market.bookings(id,application_id,event_id,space,price,status) values(${ledgerId},${appId},${evId},'indoor',4000,'approved')`;
  await sql`insert into market.vendor_payments(booking_id,amount,payment_method,paid_at,recorded_by) values(${ledgerId},4000,'Cash',now(),${actor.email})`;
  await withKey(async () => {
    const invoices = { in_held143: 'open' };
    const stub = stubStripe(invoices);
    try {
      await assert.rejects(markComped(sql, actor, { kind: 'booking', id: okId, reason: ' ' }), /reason/, 'a reason is required');
      await markComped(sql, actor, { kind: 'booking', id: heldId, reason: 'Moved from a rained-out date' });
      const [b] = await sql`select * from market.bookings where id=${heldId}`;
      assert.ok(b.comped_at, 'the comp flag is set');
      assert.equal(b.comp_reason, 'Moved from a rained-out date');
      assert.equal(b.status, 'approved', 'a held booking comes off hold — nothing left to pay');
      assert.equal(b.hold_until, null);
      assert.equal(invoices.in_held143, 'void', 'the live Stripe invoice was voided');
      await assert.rejects(markComped(sql, actor, { kind: 'booking', id: paidId, reason: 'x' }), /marked paid/);
      await assert.rejects(markComped(sql, actor, { kind: 'booking', id: ledgerId, reason: 'x' }), /recorded payments/);
      await undoComp(sql, actor, { kind: 'booking', id: heldId });
      const [b2] = await sql`select * from market.bookings where id=${heldId}`;
      assert.equal(b2.comped_at, null);
      assert.equal(b2.comp_reason, null);
    } finally { stub.restore(); }
  });
  const actions = (await sql`select action from market.audit order by created_at`).map(r => r.action);
  assert.ok(actions.includes('marked comped') && actions.includes('comp undone'), 'both directions are audited');
});

test('§143 behavioral: comping an imported record stores comped + prior status; undo restores it exactly', async () => {
  const { sql } = await seededDb();
  const { markComped, undoComp } = await import('../server/payment-state.mjs');
  const evId = crypto.randomUUID();
  const mkImp = async (ps) => {
    const id = crypto.randomUUID();
    await sql`insert into market.imported_attendees(id,event_id,name,business,email,space,invoice_amount,payment_status) values(${id},${evId},'Vendor','Crafts','v@example.com','Inside',3000,${ps})`;
    return id;
  };
  const unpaid = await mkImp('unpaid');
  await markComped(sql, actor, { kind: 'imported', id: unpaid, reason: 'On the house' });
  let [i] = await sql`select * from market.imported_attendees where id=${unpaid}`;
  assert.equal(i.payment_status, 'comped');
  assert.equal(i.comp_prev_status, 'unpaid');
  assert.equal(i.comp_reason, 'On the house');
  const out = await undoComp(sql, actor, { kind: 'imported', id: unpaid });
  assert.equal(out.restored, 'unpaid');
  [i] = await sql`select * from market.imported_attendees where id=${unpaid}`;
  assert.equal(i.payment_status, 'unpaid');
  assert.equal(i.comp_reason, null);
  const monthly = await mkImp('monthly');
  await markComped(sql, actor, { kind: 'imported', id: monthly, reason: 'Covered by Scott' });
  const out2 = await undoComp(sql, actor, { kind: 'imported', id: monthly });
  assert.equal(out2.restored, 'monthly', 'a monthly-billing record returns to monthly, not unpaid');
  const paid = await mkImp('paid');
  await assert.rejects(markComped(sql, actor, { kind: 'imported', id: paid, reason: 'x' }), /marked paid/);
  const legacy = await mkImp(null);
  await markComped(sql, actor, { kind: 'imported', id: legacy, reason: 'Legacy row' });
  const out3 = await undoComp(sql, actor, { kind: 'imported', id: legacy });
  assert.equal(out3.restored, 'unpaid', 'a record with no prior status restores to unpaid, never paid');
});

test('§143 behavioral: data.js shapes — missing imported status is unpaid, comped is its own state', async () => {
  const { attendeeRows, eventStats } = await import('../public/v2/js/data.js');
  const admin = {
    applications: [
      { id: 'bk-comped', event_id: 'ev1', status: 'approved', price: 5500, comped_at: '2026-12-17T00:00:00Z', comp_reason: 'Moved', email: 'verde@test', business: 'Verde' },
      { id: 'bk-paid', event_id: 'ev1', status: 'paid', price: 4000, email: 'paid@test', business: 'Paid Co' },
      { id: 'bk-due', event_id: 'ev1', status: 'approved', price: 3000, email: 'due@test', business: 'Due Co' }
    ],
    importedAttendees: [
      { id: 'im-null', event_id: 'ev1', payment_status: null, invoice_amount: 4500, email: 'null@test', business: 'Null Status Co' },
      { id: 'im-comped', event_id: 'ev1', payment_status: 'comped', comp_reason: 'On the house', invoice_amount: 4500, email: 'comp@test', business: 'Comped Co' }
    ],
    events: [{ id: 'ev1' }]
  };
  const rows = attendeeRows(admin, 'ev1');
  const byId = id => rows.find(r => r.id === id);
  assert.equal(byId('im-null').payStatus, 'unpaid', 'a missing imported payment status is unpaid — the false-paid default is gone');
  assert.equal(byId('im-comped').payStatus, 'comped');
  assert.equal(byId('bk-comped').payStatus, 'comped');
  assert.equal(byId('bk-paid').payStatus, 'paid');
  assert.equal(byId('bk-due').payStatus, 'unpaid');
  const stats = eventStats(admin, { id: 'ev1' });
  assert.equal(stats.unpaidCount, 2, 'only the genuinely unpaid count as unpaid (comped excluded)');
  assert.equal(stats.unpaidDue, 7500);
});

test('§143 behavioral: invoiceRows excludes comped records of both kinds', async () => {
  const { invoiceRows } = await import('../public/v2/js/money.js');
  const admin = {
    applications: [
      { id: 'bk-comped', event_id: 'ev1', status: 'approved', price: 5500, comped_at: '2026-12-17T00:00:00Z', email: 'verde@test', business: 'Verde' },
      { id: 'bk-due', event_id: 'ev1', status: 'approved', price: 3000, email: 'due@test', business: 'Due Co' }
    ],
    importedAttendees: [
      { id: 'im-comped', event_id: 'ev1', payment_status: 'comped', invoice_amount: 4500, email: 'comp@test', business: 'Comped Co' },
      { id: 'im-due', event_id: 'ev1', payment_status: 'unpaid', invoice_amount: 2000, email: 'idue@test', business: 'Imported Due' }
    ],
    monthlyInvoices: [], allEvents: [], events: []
  };
  const rows = invoiceRows(admin);
  assert.ok(!rows.some(x => x.id === 'bk-comped'), 'a comped booking is not a receivable');
  assert.ok(!rows.some(x => x.id === 'im-comped'), 'a comped imported record is not a receivable');
  assert.ok(rows.some(x => x.id === 'bk-due' && x.paystatus === 'unpaid'), 'a genuinely unpaid booking still lists');
  assert.ok(rows.some(x => x.id === 'im-due' && x.paystatus === 'unpaid'), 'a genuinely unpaid imported record still lists');
});
