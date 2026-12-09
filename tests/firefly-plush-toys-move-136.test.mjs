// §136 (Scott, Dec 9, 2026): move Firefly Fiber Studio to Crochet
// Plush Toys for the May 15 / Jun 12 / Jul 17, 2027 dates — Toys reads
// sold out (1 of 1), Crochet & Knit Goods reopens. The move is scoped
// to those three dates: Firefly's shared application is cloned for the
// in-scope bookings (its December booking stays in Knit Goods), an
// imported twin moves per-date, another vendor's Knit Goods booking is
// untouched, and the May 15 Plush Toys no-cap override is deleted so
// the default cap of 1 applies that day. Audit-guarded: runs once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureFireflyPlushToysMove, eventInventory } from '../server/counts.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Same postgres.js tagged-template adapter as tests/counts.test.mjs,
// plus the .json / .begin surface the ensure uses.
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
  await db.exec('create role anon; create role authenticated; create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);');
  await db.exec(await readFile(join(root, 'database/setup.sql'), 'utf8'));
  await db.exec(await readFile(join(root, 'database/codify-live-schema.sql'), 'utf8'));
  const sql = pgliteSql(db);
  const cats = {};
  for (const row of await sql`select id,name from market.categories where name in ('Crochet & Knit Goods (Not Plush Toys)','Crochet Plush Toys')`) cats[row.name] = row.id;
  const knit = cats['Crochet & Knit Goods (Not Plush Toys)'], plush = cats['Crochet Plush Toys'];
  const [loc] = await sql`insert into market.locations(name,address) values('Hampton Inn Odessa Trinity','1 Test Way') returning id`;
  const events = {};
  for (const date of ['2027-05-15', '2027-06-12', '2027-07-17', '2026-12-19']) {
    const [e] = await sql`insert into market.events(location_id,date,indoor_capacity,outdoor_capacity,hallway_capacity) values(${loc.id},${date},10,10,10) returning id`;
    events[date] = e.id;
  }
  async function application({ business, email, category }) {
    const [app] = await sql`insert into market.applications(user_id,name,email,phone,business,description,category_id,photos,agreements) values(gen_random_uuid(),'Vendor',${email},'7275550100',${business},'Goods',${category},'{}','{}') returning id`;
    return app.id;
  }
  async function booking(appId, eventId) {
    const [b] = await sql`insert into market.bookings(application_id,event_id,space,price,status) values(${appId},${eventId},'hallway',3000,'paid') returning id`;
    return b.id;
  }
  // Firefly: ONE application covering all four dates (Dec out of scope).
  const fireflyApp = await application({ business: 'Firefly Fiber Studio', email: 'firefly@example.com', category: knit });
  const fireflyBookings = {};
  for (const date of Object.keys(events)) fireflyBookings[date] = await booking(fireflyApp, events[date]);
  // Firefly also exists as an imported attendee on May 15 (the twin).
  await sql`insert into market.imported_attendees(event_id,name,business,email,phone,category,category_id,space) values(${events['2027-05-15']},'Vendor','Firefly Fiber Studio','firefly@example.com','7275550100','Crochet & Knit Goods (Not Plush Toys)',${knit},'hallway')`;
  // Control vendor: someone else's Knit Goods booking on Jul 17.
  const otherApp = await application({ business: 'Someone Else', email: 'other@example.com', category: knit });
  await booking(otherApp, events['2027-07-17']);
  // The May 15 Plush Toys no-cap override that kept Toys open that day.
  await sql`insert into market.event_category_limits(event_id,category_id,vendor_limit) values(${events['2027-05-15']},${plush},0)`;
  return { sql, knit, plush, events, fireflyApp, fireflyBookings };
}

test('§136: in-scope bookings move to a Plush Toys clone; December stays in Knit Goods', async () => {
  const { sql, knit, plush, fireflyApp, fireflyBookings } = await seededDb();
  await ensureFireflyPlushToysMove(sql);
  for (const date of ['2027-05-15', '2027-06-12', '2027-07-17']) {
    const [b] = await sql`select a.category_id from market.bookings b join market.applications a on a.id = b.application_id where b.id = ${fireflyBookings[date]}`;
    assert.equal(b.category_id, plush, date + ' booking now counts under Plush Toys');
  }
  const [dec] = await sql`select application_id from market.bookings where id = ${fireflyBookings['2026-12-19']}`;
  assert.equal(dec.application_id, fireflyApp, 'December booking keeps the original application');
  const [orig] = await sql`select category_id from market.applications where id = ${fireflyApp}`;
  assert.equal(orig.category_id, knit, 'original application stays in Knit Goods');
});

test('§136: counts flip — Toys full, Knit Goods reopened, control vendor untouched', async () => {
  const { sql, knit, plush, events } = await seededDb();
  await ensureFireflyPlushToysMove(sql);
  const may = await eventInventory(sql, events['2027-05-15']);
  assert.equal(may.categories.get(String(plush)), 1, 'May: Plush Toys used 1 (booking + imported twin deduped)');
  assert.equal(may.categories.get(String(knit)) || 0, 0, 'May: Knit Goods empty again');
  const jun = await eventInventory(sql, events['2027-06-12']);
  assert.equal(jun.categories.get(String(plush)), 1, 'June: Plush Toys used 1');
  assert.equal(jun.categories.get(String(knit)) || 0, 0, 'June: Knit Goods reopened');
  const jul = await eventInventory(sql, events['2027-07-17']);
  assert.equal(jul.categories.get(String(plush)), 1, 'July: Plush Toys used 1');
  assert.equal(jul.categories.get(String(knit)), 1, 'July: the control vendor still holds Knit Goods');
  const dec = await eventInventory(sql, events['2026-12-19']);
  assert.equal(dec.categories.get(String(knit)), 1, 'December: Firefly still in Knit Goods');
});

test('§136: May 15 Plush Toys no-cap override deleted; run-once guard holds', async () => {
  const { sql, plush, events, fireflyApp, fireflyBookings } = await seededDb();
  await ensureFireflyPlushToysMove(sql);
  const overrides = await sql`select event_id from market.event_category_limits where event_id = ${events['2027-05-15']} and category_id = ${plush}`;
  assert.equal(overrides.length, 0, 'May 15 Plush Toys override removed');
  const [mark] = await sql`select detail from market.audit where action = 'firefly moved to crochet plush toys'`;
  assert.ok(mark, 'audit marker written');
  assert.equal(mark.detail.bookings_moved, 3, 'three bookings moved');
  assert.equal(mark.detail.applications_cloned, 1, 'one clone created');
  assert.equal(mark.detail.imported_moved, 1, 'imported twin moved');
  // A later hand correction is never reverted by a second run.
  await sql`update market.bookings set application_id = ${fireflyApp} where id = ${fireflyBookings['2027-06-12']}`;
  await ensureFireflyPlushToysMove(sql);
  const [jun] = await sql`select application_id from market.bookings where id = ${fireflyBookings['2027-06-12']}`;
  assert.equal(jun.application_id, fireflyApp, 'second run changed nothing');
});
