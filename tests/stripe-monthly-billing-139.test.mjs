// §139 — Monthly Billing catches up with §137 (Scott, Dec 17, 2026).
// The v2 Monthly Billing screen (billing.js) still carried the legacy
// GoDaddy invoice tracking — the "GoDaddy invoice: Not marked sent
// yet" line and the "Mark GoDaddy Invoice Sent" button — and had no
// way to send the bill via Stripe, even though the Invoice Center
// could (monthly-invoices 'stripe-send'). Now both the v2 screen and
// the classic Monthly Billing panel (organizer-tools.js) show a
// Stripe status line and a Send / Resend Stripe invoice button with
// the Seastide confirm wording, gated on the integrations.stripe flag
// exactly like invoices.js. The 'godaddy-sent' server action, the
// godaddy_invoice_* columns and the manual payment-method dropdowns
// (GoDaddy Payments / GoDaddy Invoice are still real ways a vendor can
// pay in person) are deliberately untouched.
//
// Re-send: createAndSendStripeInvoiceMonthly used to refuse outright
// when a Stripe invoice already existed. §139 makes resend work the
// safe way — the previous Stripe invoice is voided first (a paid one
// still refuses), so the vendor only ever has one payable invoice.
//
// Refresh: status-changing actions on the card (cancel, save, record
// payment, Stripe send) used to rely on mutate()'s full reload to
// show the new status, discarding the fresh invoice row every action
// returns — Scott cancelled Verde's January bill and the card kept
// its old status until a manual refresh. mutate() now patches the
// returned row into the local list and re-renders the cards at once
// (applyInvoiceRow), and load() carries a sequence stamp so a slower
// earlier load can't overwrite a newer one.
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

test('v2 billing.js: Stripe status line + send/resend replace the GoDaddy sent tracking', () => {
  const b = read('public/v2/js/billing.js');
  for (const s of ['<strong>Stripe invoice:</strong>', 'i.stripe_invoice_id', 'Not sent yet',
    'data-bill-act="stripe"', 'Send Stripe invoice', 'Resend Stripe invoice',
    "miCall('stripe-send'", 'will show Seastide', 'Stripe is not connected yet',
    "ctx.state.admin.integrations"])
    assert.ok(b.includes(s), `billing.js must include ${s}`);
  for (const s of ['Mark GoDaddy Invoice Sent', 'godaddySheet', "'godaddy-sent'", '<strong>GoDaddy invoice:</strong>'])
    assert.ok(!b.includes(s), `billing.js must not include ${s}`);
  // The manual payment-method dropdowns are NOT invoicing — untouched
  // in §139. (§141 later removed 'GoDaddy Invoice' from them as a
  // new-payment option; the stored-value fallback is pinned there.)
  assert.ok(b.includes("'GoDaddy Payments'"), 'record-payment method list keeps GoDaddy Payments');
});

test('v2 billing.js: status changes re-render in place (returned row patched, load sequenced)', () => {
  const b = read('public/v2/js/billing.js');
  assert.ok(b.includes('applyInvoiceRow'), 'the returned-row patch helper exists');
  assert.ok(b.includes('applyInvoiceRow(result?.invoice)'), 'mutate() patches the action response into the list before reloading');
  assert.ok(b.includes('drafts.delete(String(row.id))'), 'the patched row drops its stale draft entry');
  assert.ok(b.includes('let loadSeq = 0'), 'load() carries a sequence stamp');
  assert.ok(b.includes('if (seq !== loadSeq) return'), 'a superseded load cannot overwrite newer state');
});

test('classic Monthly Billing panel gets the same Stripe treatment', () => {
  const c = read('public/organizer-tools.js');
  for (const s of ['<strong>Stripe invoice:</strong>', 'data-stripe-send', 'action=stripe-send',
    'Send Stripe invoice', 'Resend Stripe invoice', 'Stripe is not connected yet', 'will show Seastide'])
    assert.ok(c.includes(s), `organizer-tools.js must include ${s}`);
  for (const s of ['Mark GoDaddy Invoice Sent', 'data-godaddy-sent', 'action=godaddy-sent', '<strong>GoDaddy invoice:</strong>'])
    assert.ok(!c.includes(s), `organizer-tools.js must not include ${s}`);
  assert.ok(c.includes('i.payment_method'), 'the classic payment-method dropdown still renders the stored method (its §141 stored-value fallback is pinned in the §141 file)');
  const f = read('netlify/functions/organizer-tools.mjs');
  assert.ok(f.includes('integrations:{stripe:!!process.env.STRIPE_SECRET_KEY}'),
    'the classic dashboard payload carries the integrations.stripe flag');
});

test('server: godaddy-sent action survives; monthly stripe-send is the send path', () => {
  const mi = read('netlify/functions/monthly-invoices.mjs');
  assert.ok(mi.includes("action==='godaddy-sent'"), 'the godaddy-sent server action is untouched (other clients may use it)');
  assert.ok(mi.includes("action==='stripe-send'"), 'monthly stripe-send action exists');
  assert.ok(mi.includes('createAndSendStripeInvoiceMonthly'), 'stripe-send goes through the monthly Stripe builder');
});

test('server: monthly resend voids the previous Stripe invoice first', () => {
  const stripe = read('server/stripe.mjs');
  const start = stripe.indexOf('export async function createAndSendStripeInvoiceMonthly');
  const fn = stripe.slice(start, stripe.indexOf('\n}\n', start));
  assert.ok(fn.includes('voidStripeInvoice(i.stripe_invoice_id)'), 'resend voids the previous invoice');
  assert.ok(fn.includes("skipped==='paid'"), 'a paid previous invoice refuses the resend');
  assert.ok(fn.includes('already has a paid Stripe invoice'), 'the refusal message is clear');
  assert.ok(fn.includes("'stripe invoice voided on resend'"), 'the void is audited');
  assert.ok(!fn.includes("throw Error('This invoice already has a Stripe invoice.')"), 'the old hard refusal is gone');
});

test('monthly send + resend (fetch stubbed): first send stores the id, resend voids the old invoice, paid old invoice refuses', async () => {
  const { sql } = await seededDb();
  process.env.STRIPE_SECRET_KEY = 'sk_test_stub';
  const calls = [];
  let created = 0;
  let oldStatus = 'open';
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url), method = opts.method || 'GET';
    calls.push({ url: u, method });
    const reply = v => ({ ok: true, status: 200, json: async () => v });
    if (u.includes('/v1/customers?')) return reply({ data: [{ id: 'cus_1' }] });
    if (u.endsWith('/v1/customers')) return reply({ id: 'cus_1' });
    if (u.endsWith('/v1/invoices/in_old') && method === 'GET') return reply({ id: 'in_old', status: oldStatus });
    if (u.endsWith('/v1/invoices/in_old/void')) return reply({ id: 'in_old', status: 'void' });
    if (u.endsWith('/v1/invoices')) { created++; return reply({ id: 'in_new' + created, status: 'draft' }); }
    if (u.endsWith('/v1/invoiceitems')) return reply({ id: 'ii_1' });
    if (u.endsWith('/finalize')) return reply({ status: 'open' });
    if (u.endsWith('/send')) return reply({ status: 'open' });
    throw Error('unexpected Stripe call: ' + method + ' ' + u);
  };
  try {
    const { createAndSendStripeInvoiceMonthly } = await import('../server/stripe.mjs');
    const org = { email: 'org@example.com' };

    // First send: no Stripe invoice yet.
    const miId = crypto.randomUUID();
    await sql`insert into market.vendor_invoices(id,vendor_email,vendor_name,business,billing_period,amount,status) values(${miId},'v@example.com','Vendor','Verde Soap & Candle Co','2027-01',4000,'draft')`;
    const inv1 = await createAndSendStripeInvoiceMonthly(sql, org, miId);
    assert.equal(inv1.id, 'in_new1');
    let [row] = await sql`select * from market.vendor_invoices where id=${miId}`;
    assert.equal(row.stripe_invoice_id, 'in_new1');
    assert.equal(row.status, 'emailed', 'a draft bill becomes emailed on send');
    assert.ok(!calls.some(c => c.url.endsWith('/void')), 'no void on a first send');

    // Resend: point the row at a still-open Stripe invoice — it must be
    // voided before the replacement is created (never two payable).
    await sql`update market.vendor_invoices set stripe_invoice_id='in_old' where id=${miId}`;
    calls.length = 0;
    const inv2 = await createAndSendStripeInvoiceMonthly(sql, org, miId);
    assert.equal(inv2.id, 'in_new2');
    const voidIx = calls.findIndex(c => c.url.endsWith('/v1/invoices/in_old/void'));
    const createIx = calls.findIndex(c => c.url.endsWith('/v1/invoices') && c.method === 'POST');
    assert.ok(voidIx >= 0, 'the previous open invoice was voided');
    assert.ok(createIx > voidIx, 'the void happens before the new invoice is created');
    [row] = await sql`select * from market.vendor_invoices where id=${miId}`;
    assert.equal(row.stripe_invoice_id, 'in_new2', 'the row now points at the replacement invoice');
    const audits = await sql`select * from market.audit where action='stripe invoice voided on resend'`;
    assert.equal(audits.length, 1, 'the resend void is audited');

    // Resend against a PAID Stripe invoice refuses and creates nothing.
    await sql`update market.vendor_invoices set stripe_invoice_id='in_old' where id=${miId}`;
    oldStatus = 'paid';
    calls.length = 0;
    await assert.rejects(() => createAndSendStripeInvoiceMonthly(sql, org, miId), /already has a paid Stripe invoice/);
    assert.ok(!calls.some(c => c.url.endsWith('/v1/invoices') && c.method === 'POST'), 'no replacement invoice was created');
    assert.ok(!calls.some(c => c.url.endsWith('/void')), 'a paid invoice is never voided');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.STRIPE_SECRET_KEY;
  }
});

test('v2 cache stamp is 20261217-144 across the billing screen imports', () => {
  const b = read('public/v2/js/billing.js');
  assert.ok(b.includes('?v=20261217-144'), 'billing.js imports carry the current stamp (§139 set 20261217-139; bumped by each later §)');
  assert.ok(!b.includes('20261217-137'), 'no stale §137 stamp remains in billing.js');
});
