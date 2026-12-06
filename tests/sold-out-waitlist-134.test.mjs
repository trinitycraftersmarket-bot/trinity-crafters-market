// §134 (Scott, Dec 5, 2026): "January 9 is sold out anyway so if no
// space is open mark it sold out and waitlist only." A market date
// with NO open spaces (the sold_out flag, or every inside and every
// outside spot taken — the home screen's sold-out test, used counts
// from server/counts.mjs) is wait-list only:
//  - a pending application on such a date moves to the real wait-list
//    status (sweepSoldOutWaitlist, run at the head of the admin
//    payload) instead of sitting in the review queue looking
//    bookable, with the reason on the booking and an audit row;
//  - a NEW application for a sold-out date already lands on the
//    wait-list at submit (the apply flow's spaceFull test — pinned
//    here so the behavior is on record);
//  - the Applications screen marks sold-out dates in its date-group
//    headers and date filter, and wait-list cards show their reason
//    (so the swept bookings read "Date sold out — wait-list only").
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sweepSoldOutWaitlist } from '../netlify/functions/api.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');
const API = read('netlify/functions/api.mjs');
const APP = read('public/v2/js/applications.js');

// ------------------------------------------------------------------ pins
test('§134: the admin payload runs the sold-out sweep before rendering', () => {
  assert.ok(API.includes('export async function sweepSoldOutWaitlist(sql,u)'), 'sweep exists and is exported for this test');
  assert.ok(API.includes('await sweepSoldOutWaitlist(sql,u);'), 'admin action runs the sweep at its head');
  assert.ok(API.includes("status='waitlist',waitlisted_at=now(),decision_reason='Date sold out — wait-list only'"), 'swept bookings take the real wait-list status with the reason on the row');
  assert.ok(API.includes("await tx`select pg_advisory_xact_lock(708821)`"), 'sweep takes the shared booking lock so it cannot race an approval');
});

test('§134: a new application for a sold-out date lands on the wait-list at submit', () => {
  assert.ok(API.includes('const waitlist=event.sold_out||areaClosed||categoryFull||spaceFull;'), 'apply flow: a full requested space (or the sold_out flag) means wait-list');
  assert.ok(API.includes("${effWaitlist?'waitlist':'pending'}"), 'the booking is inserted with the wait-list status, never a bookable pending');
});

test('§134: the Applications screen marks sold-out dates and shows wait-list reasons', () => {
  assert.ok(APP.includes("const soldOutEvent = e => e.sold_out || (spotsOpen(e, 'indoor') === 0 && spotsOpen(e, 'outdoor') === 0);"), 'sold-out test matches the home screen: flag, or no inside and no outside spots open');
  assert.ok(APP.includes('· <span class="status bad">Sold out</span>'), 'date-group headers carry the Sold out marker');
  assert.ok(APP.includes('groupedHtml(rows, cardHtml, dateBadge)'), 'active list groups get the marker');
  assert.ok(APP.includes('groupedHtml(closedRows, cardHtml, dateBadge)'), 'wait-list groups get the marker');
  assert.ok(APP.includes("' — Sold out'"), 'the date filter labels sold-out dates');
  assert.ok(APP.includes('<strong>Wait-list reason:</strong>'), 'wait-list cards show why they are on the wait-list');
});

// ------------------------------------------------------------- behaviour
// Same postgres.js tagged-template adapter as tests/vendor-credit.test.mjs.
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

const ORG = { email: 'org@example.com', admin: true };
// Far-future dates: the sweep only looks at dates that have not ended.
async function seededDb() {
  const db = new PGlite();
  await db.exec('create role anon; create role authenticated; create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);');
  await db.exec(await readFile(join(root, 'database/setup.sql'), 'utf8'));
  await db.exec(await readFile(join(root, 'database/codify-live-schema.sql'), 'utf8'));
  await db.exec(await readFile(join(root, 'database/waitlist-offers.sql'), 'utf8'));
  const sql = pgliteSql(db);
  const [loc] = await sql`insert into market.locations(name,address,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values('Hampton Inn Odessa Trinity','11780 State Rd 54',9,3,4500,3500) returning id`;
  const [cat] = await sql`select id from market.categories where name = 'Bags'`;
  async function event(date, indoorCap, outdoorCap, soldOut = false) {
    const [e] = await sql`insert into market.events(location_id,date,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price,sold_out) values(${loc.id},${date},${indoorCap},${outdoorCap},4500,3500,${soldOut}) returning *`;
    return e;
  }
  async function booking(ev, email, status, space = 'indoor') {
    const userId = crypto.randomUUID();
    const [app] = await sql`insert into market.applications(user_id,name,email,phone,business,description,category_id,photos,agreements) values(${userId},'Vendor',${email},'7275550100',${'Biz ' + email},'Goods',${cat.id},'{}','{}') returning id`;
    const [b] = await sql`insert into market.bookings(application_id,event_id,space,price,status) values(${app.id},${ev.id},${space},4500,${status}) returning *`;
    return b;
  }
  return { sql, event, booking };
}

test('§134: pending applications on a sold-out date move to the wait-list; dates with room are untouched', async () => {
  const { sql, event, booking } = await seededDb();
  // Sold out by count: 1 indoor spot, taken by a paid booking; no outdoor spots exist.
  const full = await event('2028-01-09', 1, 0);
  await booking(full, 'holder@example.com', 'paid');
  const pendingFull = await booking(full, 'pending@example.com', 'pending');
  // Room left: 2 indoor spots, one taken.
  const open = await event('2028-01-23', 2, 0);
  await booking(open, 'holder2@example.com', 'paid');
  const pendingOpen = await booking(open, 'pending2@example.com', 'pending');
  // Sold out by the organizer flag even though a spot is free.
  const flagged = await event('2028-02-06', 2, 0, true);
  const pendingFlagged = await booking(flagged, 'pending3@example.com', 'pending');

  await sweepSoldOutWaitlist(sql, ORG);

  const [a] = await sql`select status,decision_reason,waitlisted_at from market.bookings where id = ${pendingFull.id}`;
  assert.equal(a.status, 'waitlist', 'pending on a count-sold-out date is wait-listed');
  assert.equal(a.decision_reason, 'Date sold out — wait-list only');
  assert.ok(a.waitlisted_at, 'waitlisted_at is stamped');
  const [b] = await sql`select status from market.bookings where id = ${pendingOpen.id}`;
  assert.equal(b.status, 'pending', 'pending on a date with an open spot stays pending');
  const [c] = await sql`select status from market.bookings where id = ${pendingFlagged.id}`;
  assert.equal(c.status, 'waitlist', 'pending on a flag-sold-out date is wait-listed');
  const audits = await sql`select detail from market.audit where action = 'booking waitlist'`;
  assert.equal(audits.length, 2, 'each automatic move is audit-logged');
});

test('§134: the sweep is idempotent — a second run moves nothing new', async () => {
  const { sql, event, booking } = await seededDb();
  const full = await event('2028-01-09', 1, 0);
  await booking(full, 'holder@example.com', 'paid');
  await booking(full, 'pending@example.com', 'pending');
  await sweepSoldOutWaitlist(sql, ORG);
  await sweepSoldOutWaitlist(sql, ORG);
  const audits = await sql`select detail from market.audit where action = 'booking waitlist'`;
  assert.equal(audits.length, 1, 'already-wait-listed bookings are not re-moved or re-audited');
});
