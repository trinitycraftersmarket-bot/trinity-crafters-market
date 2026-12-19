// §138 — void the Stripe invoice on any cancellation (Scott, Dec 17,
// 2026: "Fix it — void the Stripe invoice on any cancellation").
// §137 left a gap: cancellations did not void the linked Stripe
// invoice, so a vendor could still pay an invoice for a cancelled
// booking. Now every cancellation point voids it — organiser cancel,
// imported/manual-booking remove, mass no-show, ban, the 24-hour
// payment-hold auto-cancel, the monthly-billing bookings auto-cancel,
// and the monthly-invoice row cancel — while voiding NEVER blocks the
// cancellation itself: success, already-paid skip and failure are all
// audited ('stripe invoice voided on cancel' / 'stripe invoice void
// skipped' / 'stripe invoice void failed').
//
// The wait-list path is unchanged: there voiding stays a precondition
// (voidStripeInvoiceForWaitlist still throws on a paid invoice).
// Expiry is deliberately NOT a void point: an expired booking can be
// re-approved and its invoice can still settle (settleStripeInvoicePaid
// accepts 'expired').
//
// §145 (Scott, Dec 19, 2026) supersedes the interactive half of this:
// an ORGANIZER cancelling interactively (booking action, imported
// remove, mass no-show, ban) is now ASKED about a live open invoice
// first — void (the default) or keep it open (audited 'stripe invoice
// kept open on cancel'). The pins below cover the §145 wiring: the
// void still runs whenever the choice is void or absent, and the
// automated paths (24h auto-cancel, monthly auto-cancel) plus the
// monthly-invoice cancels still void unconditionally, exactly as
// §138 built them.
//
// Behavioral tests stub fetch at the Stripe API boundary and run the
// real server/stripe.mjs against PGlite, like §137.
import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');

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

test('void-on-cancel is wired at every cancellation point', () => {
  const stripe = read('server/stripe.mjs');
  assert.ok(stripe.includes('export async function voidStripeInvoice('), 'stripe.mjs exports the non-throwing void');
  assert.ok(stripe.includes('export async function voidStripeInvoiceOnCancel('), 'stripe.mjs exports the audited void-on-cancel wrapper');
  assert.ok(stripe.includes("'stripe invoice voided on cancel'"), 'success audit action exists');
  assert.ok(stripe.includes("'stripe invoice void failed'"), 'failure audit action exists');
  assert.ok(stripe.includes("'stripe invoice void skipped'"), 'already-paid skip audit action exists');
  assert.ok(stripe.includes('export async function voidStripeInvoiceForWaitlist('), 'the wait-list void is kept');
  assert.ok(stripe.includes("if(status==='paid')throw Error('The linked Stripe invoice is already paid."), 'the wait-list void still blocks on a paid invoice');

  const api = read('netlify/functions/api.mjs');
  assert.ok(api.includes('voidStripeInvoiceOnCancel'), 'api.mjs imports the void-on-cancel helper');
  assert.ok(api.includes("if(cancelInvoiceChoice==='keep')await keepStripeInvoiceOnCancel(sql,u,cancelStripeRef,{id:p.id});else await voidStripeInvoiceOnCancel(sql,u,cancelStripeRef,{id:p.id});"),
    'the booking action voids the invoice when a booking is cancelled (§145: unless the organizer chose keep)');
  assert.ok(api.includes('cancelStripeRef=x.stripe_invoice_id||null;'),
    'the imported-attendance remove captures the Stripe invoice id');
  assert.ok(api.includes("if(invoiceChoice==='keep')await keepStripeInvoiceOnCancel(sql,u,cancelStripeRef,{id:p.id,imported:true});"),
    'the imported-attendance remove keeps the invoice when the organizer chose keep (§145)');
  assert.ok(api.includes('else await voidStripeInvoiceOnCancel(sql,u,cancelStripeRef,{id:p.id,imported:true});'),
    'the imported-attendance remove voids the invoice after cancelling (§145: the default choice)');
  assert.ok(api.includes('await voidStripeInvoiceOnCancel(sql,u,v.invoice_reference,{id:v.id,no_show:true});'),
    'the mass no-show cancel voids held bookings\u2019 invoices');
  assert.ok(api.includes('await voidStripeInvoiceOnCancel(sql,u,r.invoice,{id:r.id,'),
    'ban-vendor voids the invoices of the bookings it cancels');
  assert.ok(api.includes('await voidStripeInvoiceForWaitlist(pre.invoice_reference);'),
    'the wait-list move still uses the blocking void');

  const maint = read('netlify/functions/maintenance.mjs');
  assert.ok(maint.includes("await voidStripeInvoiceOnCancel(sql,'system',b.invoice_reference,{id:b.id,auto_cancel:true});"),
    'the 24-hour payment-hold auto-cancel voids the invoice');
  assert.ok(maint.includes('monthly_invoice_id:vi.id,auto_cancel:true'),
    'the monthly-billing bookings auto-cancel voids the cancelled records\u2019 invoices');

  const monthly = read('netlify/functions/monthly-invoices.mjs');
  assert.ok(monthly.includes('await voidStripeInvoiceOnCancel(sql,u,cur.stripe_invoice_id,{monthly_invoice_id:id});'),
    'cancelling a monthly invoice row voids its Stripe invoice');
  assert.ok(monthly.includes("if(status==='cancelled')await voidStripeInvoiceOnCancel(sql,u,i.stripe_invoice_id,{monthly_invoice_id:id});"),
    'setting a monthly invoice to cancelled via update voids its Stripe invoice too');
});

test('expiry is not a void point: an expired booking can still settle as paid', () => {
  const stripe = read('server/stripe.mjs');
  assert.ok(stripe.includes("['approved','held','expired'].includes(b.status)"),
    'settleStripeInvoicePaid still accepts expired bookings');
});

// A tiny fake Stripe: invoice statuses by id, a call log, and an
// optional failure mode. Mirrors the endpoints the void flow uses.
function stubStripe(invoices, { fail = false } = {}) {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url), method = opts.method || 'GET';
    calls.push({ url: u, method });
    if (fail) throw Error('network down');
    const reply = v => ({ ok: true, status: 200, json: async () => v });
    const m = u.match(/\/v1\/invoices\/(in_[a-z0-9]+)(\/void)?$/i);
    if (!m) throw Error('unexpected Stripe call: ' + u);
    const [, id, voidPath] = m;
    if (!(id in invoices)) return { ok: false, status: 404, json: async () => ({ error: { message: 'No such invoice' } }) };
    if (method === 'GET') return reply({ id, status: invoices[id] });
    if (method === 'DELETE') { invoices[id] = 'deleted'; return reply({ id, status: 'draft', deleted: true }); }
    if (method === 'POST' && voidPath) { invoices[id] = 'void'; return reply({ id, status: 'void' }); }
    throw Error('unexpected Stripe call: ' + method + ' ' + u);
  };
  return { calls, restore: () => { globalThis.fetch = realFetch; } };
}

async function withKey(fn) {
  process.env.STRIPE_SECRET_KEY = 'sk_test_stub';
  try { return await fn(); }
  finally { delete process.env.STRIPE_SECRET_KEY; }
}

test('voidStripeInvoice: open voids, draft deletes, paid skips, manual refs ignored', async () => {
  const { voidStripeInvoice } = await import('../server/stripe.mjs');
  await withKey(async () => {
    const invoices = { in_open1: 'open', in_draft1: 'draft', in_paid1: 'paid', in_void1: 'void' };
    const stub = stubStripe(invoices);
    try {
      assert.deepEqual(await voidStripeInvoice('in_open1'), { handled: true, status: 'void' });
      assert.equal(invoices.in_open1, 'void');
      assert.deepEqual(await voidStripeInvoice('in_draft1'), { handled: true, status: 'deleted' });
      assert.deepEqual(await voidStripeInvoice('in_paid1'), { handled: false, skipped: 'paid', status: 'paid' });
      assert.equal(invoices.in_paid1, 'paid', 'a paid invoice is never voided');
      assert.deepEqual(await voidStripeInvoice('in_void1'), { handled: true, status: 'void' }, 'an already-void invoice is a no-op success');
      const before = stub.calls.length;
      assert.deepEqual(await voidStripeInvoice('GD-12345'), { handled: false }, 'a manual reference is left alone');
      assert.deepEqual(await voidStripeInvoice(null), { handled: false });
      assert.equal(stub.calls.length, before, 'manual refs never reach Stripe');
    } finally { stub.restore(); }
  });
  assert.deepEqual(await voidStripeInvoice('in_open1'), { handled: false, skipped: 'not-configured' },
    'without the key the void reports not-configured instead of throwing');
});

test('voidStripeInvoiceForWaitlist keeps its blocking semantics', async () => {
  const { voidStripeInvoiceForWaitlist } = await import('../server/stripe.mjs');
  await withKey(async () => {
    const invoices = { in_open2: 'open', in_paid2: 'paid' };
    const stub = stubStripe(invoices);
    try {
      assert.deepEqual(await voidStripeInvoiceForWaitlist('in_open2'), { handled: true, status: 'void' });
      await assert.rejects(voidStripeInvoiceForWaitlist('in_paid2'), /already paid/,
        'a paid invoice still blocks a wait-list move');
    } finally { stub.restore(); }
  });
});

async function seededDb() {
  const db = new PGlite();
  await db.exec(`create schema market;
    create table market.applications(id uuid primary key, name text, email text, business text, billing_address text, stripe_customer_id text);
    create table market.locations(id uuid primary key, name text, address text);
    create table market.events(id uuid primary key, location_id uuid, date date);
    create table market.bookings(id uuid primary key, application_id uuid, event_id uuid, space text, price integer, status text, invoice_reference text, payment_reference text, payment_method text, paid_at timestamptz, hold_until timestamptz);
    create table market.imported_attendees(id uuid primary key, event_id uuid, name text, business text, email text, space text, invoice_amount integer, payment_status text, payment_method text, payment_reference text, paid_at timestamptz, payment_recorded_at timestamptz, payment_recorded_by text, cancelled boolean default false, stripe_invoice_id text);
    create table market.vendor_invoices(id uuid primary key, vendor_id uuid, vendor_email text, vendor_name text, business text, billing_period text, amount integer, discount integer default 0, late_fee integer default 0, status text, stripe_invoice_id text, paid_at timestamptz, updated_at timestamptz, sent_at timestamptz);
    create table market.vendor_payments(id uuid primary key default gen_random_uuid(), monthly_invoice_id uuid, vendor_id uuid, amount integer, payment_method text, paid_at timestamptz, note text, recorded_by text);
    create table market.vendors(id uuid primary key, email text);
    create table market.audit(id uuid primary key default gen_random_uuid(), actor text, action text, detail jsonb, created_at timestamptz default now());`);
  return { db, sql: pgliteSql(db) };
}

test('voidStripeInvoiceOnCancel audits success, paid skip and failure — and never throws', async () => {
  const { sql } = await seededDb();
  const { voidStripeInvoiceOnCancel } = await import('../server/stripe.mjs');
  const actor = { email: 'org@example.com' };
  await withKey(async () => {
    const invoices = { in_c1: 'open', in_c2: 'paid' };
    const stub = stubStripe(invoices);
    try {
      const r = await voidStripeInvoiceOnCancel(sql, actor, 'in_c1', { id: 'booking-1' });
      assert.deepEqual(r, { handled: true, status: 'void' });
      await voidStripeInvoiceOnCancel(sql, actor, 'in_c2', { id: 'booking-2' });
    } finally { stub.restore(); }
    const failing = stubStripe({}, { fail: true });
    try {
      const r = await voidStripeInvoiceOnCancel(sql, actor, 'in_c3', { id: 'booking-3' });
      assert.equal(r, null, 'a Stripe failure returns null instead of throwing — the cancellation stands');
    } finally { failing.restore(); }
    assert.equal(await voidStripeInvoiceOnCancel(sql, actor, null, { id: 'booking-4' }), null);
    assert.equal(await voidStripeInvoiceOnCancel(sql, actor, 'GD-999', { id: 'booking-5' }), null, 'manual references are ignored silently');

    const rows = await sql`select action,detail from market.audit order by created_at,action`;
    const byAction = a => rows.filter(r => r.action === a);
    assert.equal(byAction('stripe invoice voided on cancel').length, 1);
    assert.equal(byAction('stripe invoice voided on cancel')[0].detail.stripe_invoice_id, 'in_c1');
    assert.equal(byAction('stripe invoice voided on cancel')[0].detail.id, 'booking-1');
    assert.equal(byAction('stripe invoice void skipped').length, 1, 'the paid invoice lands as a skip, not a void');
    assert.equal(byAction('stripe invoice void skipped')[0].detail.stripe_invoice_id, 'in_c2');
    assert.equal(byAction('stripe invoice void failed').length, 1, 'the Stripe failure is audited, not swallowed');
    assert.equal(byAction('stripe invoice void failed')[0].detail.stripe_invoice_id, 'in_c3');
    assert.ok(String(byAction('stripe invoice void failed')[0].detail.error).includes('network down'));
  });
});

test('settle never resurrects a cancelled imported attendee', async () => {
  const { sql } = await seededDb();
  const { settleStripeInvoicePaid } = await import('../server/stripe.mjs');
  const impId = crypto.randomUUID(), evId = crypto.randomUUID();
  await sql`insert into market.imported_attendees(id,event_id,name,business,email,space,invoice_amount,payment_status,cancelled,stripe_invoice_id) values(${impId},${evId},'Vendor','Crafts','v@example.com','Inside',3000,'unpaid',true,'in_cancelled1')`;
  const r = await settleStripeInvoicePaid(sql, { email: 'stripe-webhook' }, { id: 'in_cancelled1', status: 'paid', amount_paid: 3000 });
  assert.equal(r.kind, 'imported');
  assert.equal(r.cancelled, true, 'the settle reports the record as cancelled');
  const [i] = await sql`select * from market.imported_attendees where id=${impId}`;
  assert.equal(i.payment_status, 'unpaid', 'a cancelled record does not flip to paid');
  const audits = await sql`select * from market.audit where action='stripe payment received'`;
  assert.equal(audits.length, 0, 'no settle audit is written for the cancelled record');
});
