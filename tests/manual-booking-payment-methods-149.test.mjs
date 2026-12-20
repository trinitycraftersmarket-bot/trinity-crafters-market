// §149 — Manual booking payment methods: Comped + Trade/Barter
// (Scott, Dec 20, 2026). Scott books comped/trade vendors by hand;
// with no Stripe payment those bookings sat showing UNPAID. The
// manual booking form now offers Comped and Trade / Barter: the
// booking is saved PAID with the method on the record, a
// vendor_payments ledger row behind the stamp (§143's rule), and —
// for Comped / Trade-Barter — an offset row in the market.expenses
// book, the same non-cash offset ledger family as Ashley's tumbler
// credits (§120), so the trade/comp is reconciled where Scott
// reconciles trades. Cash also writes its ledger row now. Monthly
// Billing / Stripe invoice behavior is unchanged (start unpaid).
//
// The account walk-through below is Scott's acceptance example:
// Jackie-style — a vendor who already carries a barter/offset
// position gets a Trade manual booking for a 2027 date, and her
// Trinity-side account must show the charge, the offset, and the
// net. (Her travel-commission balance itself lives in the travel
// CRM's referral ledger — a different database this app cannot
// write to; these rows are Trinity's side of her account.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');
const strip = src => src.replace(/^import .*;\n/gm, '').replace(/^export /gm, '');

const MANUAL = read('netlify/functions/manual-booking.mjs');
const V2FORM = read('public/v2/js/manualbooking.js');
const CLASSICFORM = read('public/manual-booking.js');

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

// ------------------------------------------------------------ source pins
test('§149: both booking forms offer Comped and Trade / Barter', () => {
  for (const [name, src] of [['v2', V2FORM], ['classic', CLASSICFORM]]) {
    assert.ok(src.includes('<option value="comped">Comped</option>'), `${name} form must offer Comped`);
    assert.ok(src.includes('<option value="trade">Trade / Barter</option>'), `${name} form must offer Trade / Barter`);
    // the pre-existing methods stay, in the same select
    for (const v of ['cash', 'credit card', 'monthly billing', 'stripe invoice'])
      assert.ok(src.includes(`value="${v}"`), `${name} form must keep ${v}`);
  }
});

test('§149: the server accepts comped/trade and writes both ledgers', () => {
  assert.ok(MANUAL.includes("'comped','trade'"), 'validation must accept comped + trade');
  assert.ok(MANUAL.includes("insert into market.vendor_payments"), 'paid-at-creation methods write a ledger row');
  assert.ok(MANUAL.includes("insert into market.expenses"), 'comp/trade write the offset-book row');
  assert.ok(MANUAL.includes("'Trade Credit'"), 'trade offset uses the Trade Credit category');
  // the offset rows must never be written AS Tumbler Credit rows
  // (they would be swept into Ashley's dedicated report)
  assert.ok(MANUAL.includes("const offsetCategory=ledgerMethod==='Trade-Barter'?'Trade Credit':'Comped';"), 'offset category is Trade Credit / Comped only');
});

// ------------------------------------------------------------ behavioral
let handler, sql, db, seq = 0;
const nid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
const EV = {};

test.before(async () => {
  let source = await readFile(join(root, 'netlify/functions/manual-booking.mjs'), 'utf8');
  source = source.replace(/^import .*;\n/gm, '');
  const pricing = strip(await readFile(join(root, 'server/pricing.mjs'), 'utf8'));
  const hallway = strip(await readFile(join(root, 'server/hallway.mjs'), 'utf8'));
  const mock = `
const db=()=>globalThis.__tSql;
const identity=async()=>globalThis.__tWho;
const queue=async(tx,to,subject,body,htmlBody=null)=>{const id=globalThis.__tUuid();await globalThis.__tDb.query('insert into market.outbox(id,recipient,subject,body,html_body) values($1,$2,$3,$4,$5)',[id,to,subject,body,htmlBody]);return {id};};
const flushMail=async()=>{await globalThis.__tDb.query('update market.outbox set sent_at=now() where sent_at is null and error is null');};
const audit=async()=>{};
const stripeConfigured=()=>false;
const createAndSendStripeInvoiceImported=async()=>{throw Error('stripe not configured in tests');};
const SEASTIDE_NOTE='The invoice and card charge will show Seastide.';
`;
  ({ default: handler } = await import('data:text/javascript;base64,' + Buffer.from(mock + pricing + hallway + source).toString('base64')));
  db = new PGlite();
  await db.exec(`create schema market;
    create table market.locations(id uuid primary key default gen_random_uuid(), name text, market_name text, address text, indoor_capacity integer, outdoor_capacity integer, indoor_price integer, outdoor_price integer);
    create table market.events(id uuid primary key default gen_random_uuid(), location_id uuid, date date, title text, start_time time, end_time time, indoor_price integer, outdoor_price integer);
    create table market.categories(id uuid primary key default gen_random_uuid(), name text, active boolean not null default true);
    create table market.vendors(id uuid primary key default gen_random_uuid(), name text, business text, email text, phone text, description text, category_id uuid);
    create table market.applications(id uuid primary key default gen_random_uuid(), name text, business text, email text, phone text, description text, category_id uuid, created_at timestamptz not null default now(), regular_vendor boolean not null default false);
    create table market.bookings(id uuid primary key default gen_random_uuid(), application_id uuid, event_id uuid, status text, hold_until timestamptz);
    create table market.vendor_profiles(id uuid primary key default gen_random_uuid(), email text unique, regular_vendor boolean not null default false);
    create table market.imported_attendees(
      id uuid primary key default gen_random_uuid(), event_id uuid, name text, business text, email text, phone text,
      category text, category_id uuid, category_sold_out boolean, space text, source_file text, attendance_state text,
      payment_status text, invoice_amount integer, selling text, payment_method text, payment_reference text,
      approval_code text, card_brand text, card_last4 text, payment_processor_status text,
      paid_at timestamptz, payment_recorded_at timestamptz, payment_recorded_by text,
      vendor_id uuid, cancelled boolean not null default false, created_at timestamptz not null default now());
    create table market.vendor_payments(
      id uuid primary key default gen_random_uuid(), application_id uuid, imported_attendee_id uuid, booking_id uuid,
      monthly_invoice_id uuid, event_id uuid, amount integer, payment_method text, paid_at timestamptz, note text,
      vendor_id uuid, recorded_by text, manual_entry boolean not null default false, receipt_sent_at timestamptz,
      created_at timestamptz not null default now());
    create table market.expenses(
      id uuid primary key default gen_random_uuid(), expense_date date not null, event_id uuid,
      description text not null, category text not null default 'General', amount int not null check(amount>0),
      notes text not null default '', created_at timestamptz not null default now());
    create table market.outbox(
      id uuid primary key, recipient text, subject text, body text, html_body text,
      attachments jsonb, sent_at timestamptz, error text, created_at timestamptz not null default now());
    insert into market.categories(name) values('Other');`);
  sql = pgliteSql(db);
  globalThis.__tSql = sql;
  globalThis.__tDb = db;
  globalThis.__tWho = { admin: true, email: 'organizer@test' };
  globalThis.__tUuid = nid;
  const [hampton] = await sql`insert into market.locations(name, market_name, address, indoor_price, outdoor_price) values('Hampton Inn Odessa Trinity', 'Trinity Crafters Market', '11780 State Rd 54', 4500, 3000) returning id`;
  const ev = async (date) => (await sql`insert into market.events(location_id, date, title, indoor_price, outdoor_price) values(${hampton.id}, ${date}, 'Trinity Crafters Market', 4500, 3000) returning id`)[0];
  EV.jan = await ev('2027-01-09');
  EV.feb = await ev('2027-02-20');
  EV.mar = await ev('2027-03-20');
  EV.apr = await ev('2027-04-17');
  EV.may = await ev('2027-05-15');
  // Ashley-style existing barter position (§120 shape): two $20
  // Tumbler Credit rows already in the expenses book for an earlier
  // date — the new trade wiring must not disturb or double-count her
  // dedicated rows.
  const [past] = await sql`insert into market.events(location_id, date, title, indoor_price, outdoor_price) values(${hampton.id}, '2026-12-05', 'Trinity Crafters Market', 4500, 3000) returning id`;
  await sql`alter table market.expenses add column if not exists payee text not null default '', add column if not exists tumbler_quantity integer, add column if not exists tumbler_source_type text, add column if not exists tumbler_source_id uuid`;
  for (let i = 0; i < 2; i++)
    await sql`insert into market.expenses(expense_date, event_id, description, category, amount, notes, payee, tumbler_quantity) values('2026-12-05', ${past.id}, 'Tumbler Credit', 'Tumbler Credit', 2000, '1 tumbler at $20; $20 non-cash credit against Salty Luna Co invoice.', 'Ashley / Salty Luna Co', 1)`;
  // Jackie-style existing position: an earlier trade booking already
  // settled $20 on her account (a vendor_payments 'Trade-Barter'
  // row + its 'Trade Credit' offset row) before the new booking.
  const [prior] = await sql`insert into market.imported_attendees(event_id, name, business, email, phone, category, space, invoice_amount, payment_status, payment_method, selling) values(${past.id}, 'Jackie Haley', 'Jackie Haley', 'jackie@test.com', '7275550111', 'Other', 'Inside', 2000, 'paid', 'Trade-Barter', 'Cruise nights') returning id`;
  await sql`insert into market.vendor_payments(imported_attendee_id, amount, payment_method, paid_at, note, recorded_by) values(${prior.id}, 2000, 'Trade-Barter', now(), 'Manual booking', 'organizer@test')`;
  await sql`insert into market.expenses(expense_date, event_id, description, category, amount, notes, payee, tumbler_source_type, tumbler_source_id) values('2026-12-05', ${past.id}, 'Trade Credit', 'Trade Credit', 2000, 'Trade/Barter settlement for a manual booking.', 'Jackie Haley', 'manual-booking', ${prior.id})`;
});

const post = body => handler(new Request('https://market.test/.netlify/functions/manual-booking', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
const book = (eventId, email, extra = {}) => post({ name: 'Test Vendor', business: 'Test Co', email, phone: '7275550199', selling: 'Tumblers', event_id: eventId, space: 'Inside', payment_method: 'cash', ...extra });

test('§149 (behavioral): the Jackie walk-through — Trade booking posts charge, offset and net on her account', async () => {
  // Her existing position before the new booking: $20 settled by trade.
  const before = await sql`select coalesce(sum(amount),0)::int total from market.expenses where payee = 'Jackie Haley' and category in ('Trade Credit','Comped')`;
  assert.equal(before[0].total, 2000, 'fixture: her account already carries a $20 trade offset');

  const res = await book(EV.jan.id, 'jackie@test.com', { name: 'Jackie Haley', business: 'Jackie Haley', payment_method: 'trade' });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.amount, 4500, 'the 2027 date prices at the $45 standard Inside rate');

  // The charge: her booking for the date, PAID, method on the record.
  const [booking] = await sql`select * from market.imported_attendees where id = ${body.id}`;
  assert.equal(booking.payment_status, 'paid', 'the booking shows PAID, not unpaid');
  assert.equal(booking.payment_method, 'Trade-Barter', 'the settling method is recorded on the booking');
  assert.equal(booking.invoice_amount, 4500, 'the charge side carries the booth fee');
  assert.ok(booking.paid_at, 'paid_at is stamped');
  assert.equal(booking.payment_recorded_by, 'organizer@test');

  // The settlement side: a vendor_payments ledger row for the fee.
  const pays = await sql`select * from market.vendor_payments where imported_attendee_id = ${body.id}`;
  assert.equal(pays.length, 1, 'exactly one ledger row behind the paid stamp');
  assert.equal(pays[0].amount, 4500);
  assert.equal(pays[0].payment_method, 'Trade-Barter');

  // The offset side: a Trade Credit row in the expenses book, dated
  // on the market date, traced back to this booking.
  const offs = await sql`select * from market.expenses where tumbler_source_id = ${body.id}`;
  assert.equal(offs.length, 1, 'exactly one offset row for this booking');
  assert.equal(offs[0].category, 'Trade Credit');
  assert.equal(offs[0].amount, 4500);
  assert.equal(offs[0].payee, 'Jackie Haley');
  const offDay = offs[0].expense_date instanceof Date ? offs[0].expense_date.toISOString().slice(0, 10) : String(offs[0].expense_date).slice(0, 10);
  assert.equal(offDay, '2027-01-09', 'the offset is dated on the market date (§120 pattern)');
  assert.equal(offs[0].tumbler_source_type, 'manual-booking');

  // The net: charge − settlement = nothing outstanding on the
  // booking, and her account's offset position grew by exactly the
  // new fee ($20 prior + $45 new = $65 reconciled in the book).
  const [settled] = await sql`select coalesce(sum(amount),0)::int total from market.vendor_payments where imported_attendee_id = ${body.id}`;
  assert.equal(booking.invoice_amount - settled.total, 0, 'net outstanding on the booking is $0');
  const after = await sql`select coalesce(sum(amount),0)::int total from market.expenses where payee = 'Jackie Haley' and category in ('Trade Credit','Comped')`;
  assert.equal(after[0].total, 6500, 'her offset position in the book is $20 + $45 = $65');

  // Only the booking confirmation was emailed — no invoice, nothing else.
  const mail = await sql`select subject from market.outbox where recipient = 'jackie@test.com'`;
  assert.equal(mail.length, 1, 'one confirmation email only');
  assert.ok(mail[0].subject.includes('Booking Confirmation'));
});

test('§149 (behavioral): Comped books paid with Comped rows in both ledgers and no tumbler pollution', async () => {
  const res = await book(EV.feb.id, 'comped@test.com', { payment_method: 'comped' });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  const [booking] = await sql`select * from market.imported_attendees where id = ${body.id}`;
  assert.equal(booking.payment_status, 'paid');
  assert.equal(booking.payment_method, 'Comped');
  const pays = await sql`select * from market.vendor_payments where imported_attendee_id = ${body.id}`;
  assert.equal(pays.length, 1);
  assert.equal(pays[0].payment_method, 'Comped');
  assert.equal(pays[0].amount, 4500);
  const offs = await sql`select * from market.expenses where tumbler_source_id = ${body.id}`;
  assert.equal(offs.length, 1);
  assert.equal(offs[0].category, 'Comped');
  // Ashley's dedicated report detector must not see ANY §149 row.
  const swept = await sql`select count(*)::int n from market.expenses where lower(trim(category)) = 'tumbler credit' or lower(description) like '%tumbler credit%'`;
  assert.equal(swept[0].n, 2, 'only her two original tumbler rows match the detector — §149 rows stay out');
});

test('§149 (behavioral): Cash books paid with a Cash ledger row and NO offset row', async () => {
  const res = await book(EV.mar.id, 'cash@test.com', { payment_method: 'cash' });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  const [booking] = await sql`select * from market.imported_attendees where id = ${body.id}`;
  assert.equal(booking.payment_status, 'paid');
  const pays = await sql`select * from market.vendor_payments where imported_attendee_id = ${body.id}`;
  assert.equal(pays.length, 1, 'cash now writes its ledger row (§143 rule)');
  assert.equal(pays[0].payment_method, 'Cash');
  const offs = await sql`select * from market.expenses where tumbler_source_id = ${body.id}`;
  assert.equal(offs.length, 0, 'cash is money in — no offset row');
});

test('§149 (behavioral): Monthly Billing is unchanged — unpaid, no ledger row, no offset row', async () => {
  const res = await book(EV.apr.id, 'monthly@test.com', { payment_method: 'monthly billing' });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  const [booking] = await sql`select * from market.imported_attendees where id = ${body.id}`;
  assert.equal(booking.payment_status, 'unpaid', 'monthly billing still starts unpaid');
  assert.equal(booking.paid_at, null);
  const pays = await sql`select * from market.vendor_payments where imported_attendee_id = ${body.id}`;
  assert.equal(pays.length, 0, 'no ledger row for an unpaid booking');
  const offs = await sql`select * from market.expenses where tumbler_source_id = ${body.id}`;
  assert.equal(offs.length, 0, 'no offset row for an unpaid booking');
});

test('§149 (behavioral): an unknown payment method is still refused', async () => {
  const res = await book(EV.may.id, 'bogus@test.com', { payment_method: 'barter' });
  assert.equal(res.status, 400);
  const rows = await sql`select count(*)::int n from market.imported_attendees where email = 'bogus@test.com'`;
  assert.equal(rows[0].n, 0, 'nothing was booked');
});
