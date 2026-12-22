import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFile} from 'node:fs/promises';
import {loadMoveSource, organizerMoveWaitlisted, waitlistMoveTargets} from '../server/moves.mjs';

// §150 (Scott, Dec 22, 2026): "On the wait-list section add a button to
// move them to another date and off the wait-list." Same PGlite seed
// helpers as tests/organizer-move.test.mjs.
function pgliteSql(db) {
  const sql = async (strings, ...values) => {
    let text = '', params = [];
    strings.forEach((s, i) => { text += s; if (i < values.length) { params.push(values[i]); text += '$' + params.length; } });
    return (await db.query(text, params)).rows;
  };
  sql.json = v => JSON.stringify(v);
  return sql;
}

async function seededDb() {
  const db = new PGlite();
  await db.exec('create role anon; create role authenticated; create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);');
  await db.exec(await readFile('database/setup.sql', 'utf8'));
  await db.exec(await readFile('database/codify-live-schema.sql', 'utf8'));
  await db.exec(await readFile('database/move-requests.sql', 'utf8'));
  await db.exec(await readFile('database/waitlist-offers.sql', 'utf8'));
  const sql = pgliteSql(db);
  const [loc] = await sql`insert into market.locations(name,address,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values('Test Hall','1 Test Way',2,1,4500,3500) returning id`;
  await sql`update market.categories set vendor_limit = 10 where name = 'Bags'`;
  await sql`update market.categories set vendor_limit = 1 where name = 'Candles'`;
  const cats = {};
  for (const row of await sql`select id,name from market.categories where name in ('Bags','Candles')`) cats[row.name] = row.id;
  async function event(date, indoor = 2, outdoor = 1, locationId = null) {
    const [e] = await sql`insert into market.events(location_id,date,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values(${locationId || loc.id},${date},${indoor},${outdoor},4500,3500) returning *`;
    return e;
  }
  async function booking({event: ev, email, business, category, status, space = 'indoor', waitlistedAt = null, reason = null}) {
    const userId = crypto.randomUUID();
    const [app] = await sql`insert into market.applications(user_id,name,email,phone,business,description,category_id,photos,agreements) values(${userId},'Vendor',${email},'7275550100',${business},'Goods',${category},'{}','{}') returning id`;
    const [b] = await sql`insert into market.bookings(application_id,event_id,space,price,status,waitlisted_at,decision_reason) values(${app.id},${ev.id},${space},4500,${status},${waitlistedAt},${reason}) returning *`;
    return {...b, user: {id: userId, email}};
  }
  return {db, sql, loc, cats, event, booking};
}

const ORG = {email: 'org@example.com'};
const waitlisted = (s, ev, extra = {}) => s.booking({event: ev, email: 'w@example.com', business: 'Waiting Crafts', category: s.cats.Bags, status: 'waitlist', waitlistedAt: new Date(), reason: 'We already have a vendor with your product', ...extra});

test('§150: wait-listed booking moves to a new date and lands approved, wait-list state cleared, vendor emailed', async () => {
  const s = await seededDb();
  const A = await s.event('2027-03-06'), C = await s.event('2027-03-20');
  const v = await waitlisted(s, A);
  await s.sql`insert into market.waitlist_offers(booking_id,event_id,expires_at,state) values(${v.id},${A.id},now() + interval '12 hours','offered')`;
  await s.sql`update market.bookings set waitlist_offered_at = now() where id = ${v.id}`;
  const out = await organizerMoveWaitlisted(s.sql, {sourceId: v.id, targetEventId: C.id, actor: ORG});
  assert.equal(out.status, 'approved');
  assert.deepEqual(out.warnings, []);
  const [moved] = await s.sql`select * from market.bookings where id = ${v.id}`;
  assert.equal(moved.event_id, C.id);
  assert.equal(moved.status, 'approved');
  assert.equal(moved.price, 4500);
  assert.equal(moved.waitlisted_at, null);
  assert.equal(moved.waitlist_offered_at, null);
  assert.equal(moved.decision_reason, null);
  const [offer] = await s.sql`select state from market.waitlist_offers where booking_id = ${v.id}`;
  assert.equal(offer.state, 'accepted');
  const mail = await s.sql`select recipient,subject,body from market.outbox where subject like 'Date changed%'`;
  assert.equal(mail.length, 1);
  assert.equal(mail[0].recipient, 'w@example.com');
  assert.match(mail[0].body, /moved you off the wait-list/);
  const [entry] = await s.sql`select detail from market.audit where action = 'waitlist booking moved to new date (organizer)'`;
  assert.ok(entry);
  assert.equal(entry.detail.from_waitlist, true);
});

test('§150: sold-out target is a warning, not a block — the move still lands', async () => {
  const s = await seededDb();
  const A = await s.event('2027-03-06'), C = await s.event('2027-03-20');
  await s.sql`update market.events set sold_out = true where id = ${C.id}`;
  const v = await waitlisted(s, A);
  const source = await loadMoveSource(s.sql, 'booking', v.id);
  const {targets, excluded} = await waitlistMoveTargets(s.sql, source);
  const cT = targets.find(t => t.event.id === C.id);
  assert.ok(cT, 'sold-out date is still offered as a target');
  assert.match(cT.warnings.join(' '), /marked sold out/);
  assert.equal(excluded.find(x => x.event.id === C.id), undefined);
  const out = await organizerMoveWaitlisted(s.sql, {sourceId: v.id, targetEventId: C.id, actor: ORG});
  assert.match(out.warnings.join(' '), /marked sold out/);
  const [moved] = await s.sql`select event_id, status from market.bookings where id = ${v.id}`;
  assert.equal(moved.event_id, C.id);
  assert.equal(moved.status, 'approved');
});

test('§150: full space and full category warn and proceed; category override is recorded as an exception', async () => {
  const s = await seededDb();
  const A = await s.event('2027-03-06');
  const B = await s.event('2027-03-13', 1, 1); // indoor cap 1
  await s.booking({event: B, email: 'f@example.com', business: 'Filler', category: s.cats.Bags, status: 'approved'});
  const v = await waitlisted(s, A);
  const out = await organizerMoveWaitlisted(s.sql, {sourceId: v.id, targetEventId: B.id, actor: ORG});
  assert.match(out.warnings.join(' '), /Indoor is full for that date/);
  const [moved] = await s.sql`select event_id, status, category_exception from market.bookings where id = ${v.id}`;
  assert.equal(moved.event_id, B.id);
  assert.equal(moved.status, 'approved');
  // Candles: category limit 1, already held on the target date.
  const D = await s.event('2027-03-27', 2, 1);
  await s.booking({event: D, email: 'c1@example.com', business: 'Candle One', category: s.cats.Candles, status: 'approved'});
  const candle = await s.booking({event: A, email: 'c2@example.com', business: 'Candle Two', category: s.cats.Candles, status: 'waitlist', waitlistedAt: new Date(), reason: 'Category full'});
  const out2 = await organizerMoveWaitlisted(s.sql, {sourceId: candle.id, targetEventId: D.id, actor: ORG});
  assert.match(out2.warnings.join(' '), /category is full/i);
  const [moved2] = await s.sql`select event_id, status, category_exception from market.bookings where id = ${candle.id}`;
  assert.equal(moved2.event_id, D.id);
  assert.equal(moved2.status, 'approved');
  assert.equal(moved2.category_exception, true);
});

test('§150: hard blocks stay hard — duplicate spot on target, past target, non-waitlist source', async () => {
  const s = await seededDb();
  const A = await s.event('2027-03-06'), C = await s.event('2027-03-20'), P = await s.event('2026-01-10');
  const v = await waitlisted(s, A);
  // Same vendor already holds an approved booking on the target date.
  await s.booking({event: C, email: 'w@example.com', business: 'Waiting Crafts', category: s.cats.Bags, status: 'approved'});
  await assert.rejects(() => organizerMoveWaitlisted(s.sql, {sourceId: v.id, targetEventId: C.id, actor: ORG}), /already have a spot on that date/);
  await assert.rejects(() => organizerMoveWaitlisted(s.sql, {sourceId: v.id, targetEventId: P.id, actor: ORG}), /already ended/);
  const approved = await s.booking({event: A, email: 'a@example.com', business: 'Approved', category: s.cats.Bags, status: 'approved'});
  await assert.rejects(() => organizerMoveWaitlisted(s.sql, {sourceId: approved.id, targetEventId: C.id, actor: ORG}), /not on the wait-list/);
  // Nothing changed for the refused moves.
  const [row] = await s.sql`select event_id, status from market.bookings where id = ${v.id}`;
  assert.equal(row.event_id, A.id);
  assert.equal(row.status, 'waitlist');
});

test('§150: the button + sheet are wired on BOTH wait-list surfaces (Applications closed list and Wait List screen)', async () => {
  const appSrc = await readFile('public/v2/js/applications.js', 'utf8');
  assert.ok(appSrc.includes('data-act="move-date"'), 'applications card renders the Move to another date button');
  assert.ok(appSrc.includes('Move to another date'), 'applications button is labeled');
  assert.ok(appSrc.includes("action: 'organizer-waitlist-options'"), 'applications sheet loads wait-list move options');
  assert.ok(appSrc.includes("action: 'organizer-waitlist-move'"), 'applications sheet performs the wait-list move');
  assert.ok(appSrc.includes("act === 'move-date'"), 'applications card action is bound to the sheet');
  const waitSrc = await readFile('public/v2/js/waitlist.js', 'utf8');
  assert.ok(waitSrc.includes('data-act="move-date"'), 'wait list card renders the Move to another date button');
  assert.ok(waitSrc.includes('Move to another date'), 'wait list button is labeled');
  assert.ok(waitSrc.includes("action: 'organizer-waitlist-options'"), 'wait list sheet loads wait-list move options');
  assert.ok(waitSrc.includes("action: 'organizer-waitlist-move'"), 'wait list sheet performs the wait-list move');
  assert.ok(waitSrc.includes("btn.dataset.act === 'move-date'"), 'wait list card action is bound to the sheet');
  const fnSrc = await readFile('netlify/functions/move-requests.mjs', 'utf8');
  assert.ok(fnSrc.includes("p.action === 'organizer-waitlist-options'"), 'endpoint serves wait-list move options');
  assert.ok(fnSrc.includes("p.action === 'organizer-waitlist-move'"), 'endpoint performs the wait-list move');
});
