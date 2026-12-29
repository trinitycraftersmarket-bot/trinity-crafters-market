// Stripe invoicing (Dec 17, 2026 — Scott: "take out the PayPal invoice
// thing first and replace it with the stripe"; same day: a paid Stripe
// invoice MUST flip the vendor's record to PAID automatically, and
// vendors must be told the invoice/charge shows Seastide because the
// market's Stripe account is the Seastide account).
//
// Pins: no PayPal invoicing API calls remain in the functions/server;
// the Stripe actions + webhook + env gate exist; the Seastide wording
// is on the vendor-facing surfaces and the site footers.
// Behavioral (PGlite): settleStripeInvoicePaid flips a held booking,
// an imported attendee and a monthly invoice to paid (idempotently),
// verifyStripeSignature accepts a correctly signed payload and rejects
// tampering, and createAndSendStripeInvoice (with fetch stubbed at the
// Stripe API boundary) holds the booking with the Stripe invoice id.
import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync, readdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHmac} from 'node:crypto';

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

test('no PayPal invoicing API remains in the functions or server modules', () => {
  const dirs = ['netlify/functions', 'server'];
  for (const d of dirs) for (const f of readdirSync(join(root, d))) {
    if (!f.endsWith('.mjs')) continue;
    const src = read(join(d, f));
    assert.ok(!src.includes('/v2/invoicing'), `${d}/${f} must not call the PayPal invoicing API`);
    assert.ok(!src.includes('paypalRequest'), `${d}/${f} must not carry the PayPal API client`);
    assert.ok(!src.includes('createAndSendPayPalInvoice'), `${d}/${f} must not carry the PayPal invoice flow`);
    assert.ok(!src.includes('PAYPAL_CLIENT_ID'), `${d}/${f} must not gate on PayPal credentials`);
  }
});

test('api.mjs wires the Stripe actions, webhook and env gate', () => {
  const api = read('netlify/functions/api.mjs');
  for (const s of ["action==='stripe-invoice'", "action==='stripe-sync'", "action==='stripe-test'",
    "action==='stripe-webhook'", 'verifyStripeSignature', 'settleStripeInvoicePaid',
    'stripe:!!process.env.STRIPE_SECRET_KEY', "createAndSendStripeInvoice(sql,u,p.id)"])
    assert.ok(api.includes(s), `api.mjs must include ${s}`);
  assert.ok(!api.includes("action==='paypal-invoice'"), 'the paypal-invoice action is gone');
  assert.ok(!api.includes("action==='paypal-sync'"), 'the paypal-sync action is gone');
  assert.ok(!api.includes("action==='paypal-test'"), 'the paypal-test action is gone');
});

test('vendor-facing copy carries the Seastide charge wording', () => {
  const stripe = read('server/stripe.mjs');
  assert.ok(stripe.includes("SEASTIDE_NOTE='Trinity Crafters Market is a Seastide Co. — your invoice and card charge will show Seastide.'"),
    'stripe.mjs carries the one Seastide wording source');
  assert.ok(read('server/notifications.mjs').includes('You will receive a Stripe invoice by email'),
    'the approval email promises a Stripe invoice');
  assert.ok(read('server/notifications.mjs').includes('your invoice and card charge will show Seastide'),
    'the approval email carries the Seastide charge note');
  for (const f of ['public/v2/js/applications.js', 'public/v2/js/invoices.js'])
    assert.ok(read(f).includes('will show Seastide'), `${f} invoice confirm copy carries the Seastide note`);
  for (const f of ['public/v2/index.html', 'public/index.html', 'public/classic/index.html'])
    assert.ok(read(f).includes('Trinity Crafters Market — a Seastide Co.'), `${f} footer carries the Seastide branding line`);
});

test('Invoice Center shows the Stripe-not-connected state instead of PayPal buttons', () => {
  const inv = read('public/v2/js/invoices.js');
  assert.ok(inv.includes('Stripe is not connected yet'), 'invoices.js shows the not-connected state');
  assert.ok(!inv.includes('data-act="pp-invoice"') && !inv.includes('paypal-invoice'), 'no PayPal invoice buttons remain');
  const setup = read('public/v2/js/setup.js');
  assert.ok(setup.includes('Stripe invoicing') && setup.includes("'stripe-test'"), 'connections screen tests Stripe, not PayPal');
  assert.ok(!setup.includes('su-test-paypal'), 'the Test PayPal button is gone');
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

test('webhook settle: invoice.paid flips booking, imported attendee and monthly invoice to PAID — idempotently', async () => {
  const { sql } = await seededDb();
  const { settleStripeInvoicePaid } = await import('../server/stripe.mjs');
  const actor = { email: 'stripe-webhook' };
  const appId = crypto.randomUUID(), evId = crypto.randomUUID(), bkId = crypto.randomUUID();
  await sql`insert into market.applications(id,name,email,business) values(${appId},'Vendor','v@example.com','Crafts')`;
  await sql`insert into market.bookings(id,application_id,event_id,space,price,status,invoice_reference,hold_until) values(${bkId},${appId},${evId},'indoor',4500,'held','in_book123',now()+interval '24 hours')`;
  const r1 = await settleStripeInvoicePaid(sql, actor, { id: 'in_book123', status: 'paid', amount_paid: 4500 });
  assert.equal(r1.kind, 'booking');
  const [b] = await sql`select * from market.bookings where id=${bkId}`;
  assert.equal(b.status, 'paid'); assert.equal(b.payment_method, 'Stripe'); assert.equal(b.payment_reference, 'in_book123'); assert.ok(b.paid_at); assert.equal(b.hold_until, null);
  const r1b = await settleStripeInvoicePaid(sql, actor, { id: 'in_book123', status: 'paid', amount_paid: 4500 });
  assert.equal(r1b.already, true, 'a duplicate delivery is a no-op');
  const audits = await sql`select * from market.audit where action='stripe payment received'`;
  assert.equal(audits.length, 1, 'exactly one settle audit for the booking');

  const impId = crypto.randomUUID();
  await sql`insert into market.imported_attendees(id,event_id,name,business,email,space,invoice_amount,payment_status,stripe_invoice_id) values(${impId},${evId},'Vendor','Crafts','v@example.com','Inside',3000,'unpaid','in_imp456')`;
  const r2 = await settleStripeInvoicePaid(sql, actor, { id: 'in_imp456', status: 'paid', amount_paid: 3000 });
  assert.equal(r2.kind, 'imported');
  const [i] = await sql`select * from market.imported_attendees where id=${impId}`;
  assert.equal(i.payment_status, 'paid'); assert.equal(i.payment_method, 'Stripe'); assert.equal(i.payment_reference, 'in_imp456');

  const miId = crypto.randomUUID();
  await sql`insert into market.vendor_invoices(id,vendor_email,vendor_name,business,billing_period,amount,status,stripe_invoice_id) values(${miId},'v@example.com','Vendor','Crafts','2026-12',9000,'emailed','in_mon789')`;
  const r3 = await settleStripeInvoicePaid(sql, actor, { id: 'in_mon789', status: 'paid', amount_paid: 9000 });
  assert.equal(r3.kind, 'monthly'); assert.equal(r3.settled, true);
  const [mi] = await sql`select * from market.vendor_invoices where id=${miId}`;
  assert.equal(mi.status, 'paid'); assert.ok(mi.paid_at);
  let pays = await sql`select * from market.vendor_payments where monthly_invoice_id=${miId}`;
  assert.equal(pays.length, 1); assert.equal(pays[0].amount, 9000); assert.equal(pays[0].payment_method, 'Stripe');
  await settleStripeInvoicePaid(sql, actor, { id: 'in_mon789', status: 'paid', amount_paid: 9000 });
  pays = await sql`select * from market.vendor_payments where monthly_invoice_id=${miId}`;
  assert.equal(pays.length, 1, 'a duplicate delivery writes no second ledger row');

  const none = await settleStripeInvoicePaid(sql, actor, { id: 'in_unknown', status: 'paid', amount_paid: 1 });
  assert.equal(none, null, 'an unknown invoice matches nothing');
});

test('webhook settle: monthly invoice matches via the metadata tag when the stored Stripe id is stale — and heals the link', async () => {
  const { sql } = await seededDb();
  const { settleStripeInvoicePaid } = await import('../server/stripe.mjs');
  const actor = { email: 'stripe-webhook' };
  const miId = crypto.randomUUID();
  await sql`insert into market.vendor_invoices(id,vendor_email,vendor_name,business,billing_period,amount,status,stripe_invoice_id) values(${miId},'v@example.com','Vendor','Crafts','2027-01',4000,'emailed','in_stale000')`;
  const r = await settleStripeInvoicePaid(sql, actor, { id: 'in_fresh111', status: 'paid', amount_paid: 4000, metadata: { kind: 'monthly', monthly_invoice_id: miId } });
  assert.equal(r.kind, 'monthly'); assert.equal(r.settled, true); assert.equal(r.relinked, true);
  const [mi] = await sql`select * from market.vendor_invoices where id=${miId}`;
  assert.equal(mi.status, 'paid'); assert.ok(mi.paid_at);
  assert.equal(mi.stripe_invoice_id, 'in_fresh111', 'the stored link is healed to the invoice actually paid');
  const pays = await sql`select * from market.vendor_payments where monthly_invoice_id=${miId}`;
  assert.equal(pays.length, 1); assert.equal(pays[0].amount, 4000);
  const none = await settleStripeInvoicePaid(sql, actor, { id: 'in_zzz999', status: 'paid', amount_paid: 1, metadata: { kind: 'monthly', monthly_invoice_id: crypto.randomUUID() } });
  assert.equal(none, null, 'a metadata tag pointing at no record matches nothing');
});

test('manual bookings get the same Stripe treatment (Scott, Dec 17, 2026)', () => {
  const mb = read('netlify/functions/manual-booking.mjs');
  for (const s of ["'stripe invoice'", 'createAndSendStripeInvoiceImported', 'SEASTIDE_NOTE', 'stripeConfigured()'])
    assert.ok(mb.includes(s), `manual-booking.mjs must include ${s}`);
  assert.ok(!mb.includes('paypal'), 'manual-booking.mjs has no PayPal path');
  for (const f of ['public/v2/js/manualbooking.js', 'public/manual-booking.js']) {
    assert.ok(read(f).includes('value="stripe invoice"'), `${f} offers the Stripe invoice payment method`);
    assert.ok(read(f).includes('will show Seastide'), `${f} carries the Seastide charge note`);
  }
});

test('webhook signature: valid signature passes, tampered body and wrong secret fail', async () => {
  const { verifyStripeSignature } = await import('../server/stripe.mjs');
  const secret = 'whsec_test_123';
  const body = JSON.stringify({ type: 'invoice.paid', data: { object: { id: 'in_x' } } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', secret).update(t + '.' + body).digest('hex');
  assert.equal(verifyStripeSignature(body, `t=${t},v1=${sig}`, secret), true);
  assert.equal(verifyStripeSignature(body + ' ', `t=${t},v1=${sig}`, secret), false, 'tampered body rejected');
  assert.equal(verifyStripeSignature(body, `t=${t},v1=${sig}`, 'whsec_other'), false, 'wrong secret rejected');
  assert.equal(verifyStripeSignature(body, `t=${t},v1=${sig}`, undefined), false, 'missing secret rejected');
  assert.equal(verifyStripeSignature(body, null, secret), false, 'missing header rejected');
});

test('create + send: approval invoice holds the booking with the Stripe invoice id (fetch stubbed)', async () => {
  const { sql } = await seededDb();
  process.env.STRIPE_SECRET_KEY = 'sk_test_stub';
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body || '' });
    const reply = v => ({ ok: true, status: 200, json: async () => v });
    if (String(url).includes('/v1/customers?')) return reply({ data: [] });
    if (String(url).endsWith('/v1/customers')) return reply({ id: 'cus_123' });
    if (String(url).endsWith('/v1/invoices')) return reply({ id: 'in_new1', status: 'draft' });
    if (String(url).endsWith('/v1/invoiceitems')) return reply({ id: 'ii_1' });
    if (String(url).endsWith('/finalize')) return reply({ id: 'in_new1', status: 'open' });
    if (String(url).endsWith('/send')) return reply({ id: 'in_new1', status: 'open' });
    throw Error('unexpected Stripe call: ' + url);
  };
  try {
    const { createAndSendStripeInvoice } = await import('../server/stripe.mjs');
    const locId = crypto.randomUUID(), evId = crypto.randomUUID(), appId = crypto.randomUUID(), bkId = crypto.randomUUID();
    await sql`insert into market.locations(id,name,address) values(${locId},'Hampton Inn Odessa Trinity','11780 State Rd 54')`;
    await sql`insert into market.events(id,location_id,date) values(${evId},${locId},'2026-12-19')`;
    await sql`insert into market.applications(id,name,email,business) values(${appId},'Vendor','v@example.com','Crafts')`;
    await sql`insert into market.bookings(id,application_id,event_id,space,price,status) values(${bkId},${appId},${evId},'indoor',4500,'approved')`;
    const inv = await createAndSendStripeInvoice(sql, { email: 'org@example.com' }, bkId);
    assert.equal(inv.id, 'in_new1');
    const [b] = await sql`select * from market.bookings where id=${bkId}`;
    assert.equal(b.status, 'held'); assert.equal(b.invoice_reference, 'in_new1'); assert.ok(b.hold_until);
    const [a] = await sql`select * from market.applications where id=${appId}`;
    assert.equal(a.stripe_customer_id, 'cus_123', 'the Stripe customer id is stored on the application');
    const item = calls.find(c => c.url.endsWith('/v1/invoiceitems'));
    assert.ok(item.body.includes('amount=4500'), 'the invoice item carries the booth price in cents');
    assert.ok(decodeURIComponent(item.body).includes('Seastide Co.'), 'the invoice line names Seastide');
    const audits = await sql`select * from market.audit where action='stripe invoice sent'`;
    assert.equal(audits.length, 1);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.STRIPE_SECRET_KEY;
  }
});
