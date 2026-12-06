// §133 (Scott, Dec 5, 2026): "Add to this who is selling what and why
// it's a conflict." The category flag on an application card named the
// filled category but not its holders whenever the full category was
// one the applicant's products FIT rather than the one they selected —
// the Firefly Fiber Studio case (selected "Crochet & Knit Goods (Not
// Plush Toys)", products fit the already-full "Crochet Plush Toys",
// flag showed no holder). §133: applicationConflicts also emits one
// via:'scan' entry per saved-scan conflict category for the booking's
// own date, holders assembled with the same counts.mjs counting as the
// selected-category entries; the client flag renders "Already booked
// in <Category>:" + one sells line per holder under each flagged
// category, keeping the §82 selected-category block for a full
// selected category the scan did not flag.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applicationConflicts } from '../netlify/functions/vendor-credit.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');
const APP = read('public/v2/js/applications.js');
const VC = read('netlify/functions/vendor-credit.mjs');

// ------------------------------------------------------------------ pins
test('§133: the server emits scan-conflict entries from the saved category scan', () => {
  assert.ok(VC.includes('a.agreements'), 'conflict query reads the saved scan off the application');
  assert.ok(VC.includes('category_scan?.conflicts'), 'scan conflicts are read from agreements.category_scan');
  assert.ok(VC.includes("via:'scan'"), 'scan entries are marked via scan so the client renders them per flagged category');
  assert.ok(VC.includes("String(sc.event_id||'')!==String(b.event_id)"), 'a scan conflict only attaches to the booking for its own date');
});

test('§133: the client flag names the holders of each flagged category', () => {
  assert.ok(APP.includes('const conflictEntries = b => conflictMap?.[b.id] || [];'), 'a booking reads a list of conflict entries');
  assert.ok(APP.includes("(m[c.booking_id] ||= []).push(c)"), 'the conflicts payload is kept as a list per booking, not last-one-wins');
  assert.ok(APP.includes('<strong>Already booked in ${esc(e.category)}:</strong>'), 'flag names the booked-in category before its holders');
  assert.ok(APP.includes("e.via !== 'scan' || !flagCats.has(e.category)"), 'scan holders render under the category the flag actually flagged');
  assert.ok(APP.includes("entries.find(e => e.via !== 'scan') || entries[0]"), 'the who-sells-what panel takes the selected entry first, else the first entry');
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

async function seededDb() {
  const db = new PGlite();
  await db.exec('create role anon; create role authenticated; create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);');
  await db.exec(await readFile(join(root, 'database/setup.sql'), 'utf8'));
  await db.exec(await readFile(join(root, 'database/codify-live-schema.sql'), 'utf8'));
  await db.exec(await readFile(join(root, 'database/vendor-credits.sql'), 'utf8'));
  await db.exec(await readFile(join(root, 'database/waitlist-offers.sql'), 'utf8'));
  await db.exec(await readFile(join(root, 'database/vendor-profiles.sql'), 'utf8'));
  const sql = pgliteSql(db);
  const [hampton] = await sql`insert into market.locations(name,address,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values('Hampton Inn Odessa Trinity','11780 State Rd 54',9,3,4500,3500) returning id`;
  await sql`update market.categories set vendor_limit = 10 where name = 'Bags'`;
  const cats = {};
  for (const row of await sql`select id,name from market.categories where name in ('Bags','Candles')`) cats[row.name] = row.id;
  async function event(date) {
    const [e] = await sql`insert into market.events(location_id,date,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values(${hampton.id},${date},2,1,4500,3500) returning *`;
    return e;
  }
  async function booking({ event: ev, email, business, category, status = 'paid', description = 'Goods', agreements = {} }) {
    const userId = crypto.randomUUID();
    const [app] = await sql`insert into market.applications(user_id,name,email,phone,business,description,category_id,photos,agreements) values(${userId},'Vendor',${email},'7275550100',${business},${description},${category},'{}',${JSON.stringify(agreements)}) returning id`;
    const [b] = await sql`insert into market.bookings(application_id,event_id,space,price,status) values(${app.id},${ev.id},'indoor',4500,${status}) returning *`;
    return b;
  }
  return { sql, cats, event, booking };
}

test('§133: a fit-category conflict names its holder (the Firefly shape)', async () => {
  const { sql, cats, event, booking } = await seededDb();
  const E = await event('2027-01-09');
  // Candles (limit 1 in the seed) is held by a paid booking.
  await booking({ event: E, email: 'holder@example.com', business: 'Plush Palace', category: cats.Candles, description: 'Crochet plush toys and amigurumi' });
  // The applicant selected Bags (room to spare) but the saved scan says
  // the products fit Candles and Candles was already full on this date.
  const applicant = await booking({
    event: E, email: 'firefly@example.com', business: 'Firefly Fiber Studio', category: cats.Bags, status: 'pending', description: 'Crochet amigurumi and home decor',
    agreements: { category_scan: { matched_categories: ['Candles'], selected_category: 'Bags', selected_category_match: false, requires_review: true, conflicts: [{ event_id: E.id, category: 'Candles', used: 1, limit: 1, reason: 'Category limit is already reached' }] } }
  });
  const conflicts = await applicationConflicts(sql);
  const mine = conflicts.filter(x => x.booking_id === applicant.id);
  assert.equal(mine.length, 1, 'exactly one entry: the scan conflict (Bags has room, so no selected-category entry)');
  assert.equal(mine[0].via, 'scan');
  assert.equal(mine[0].category, 'Candles');
  assert.deepEqual(mine[0].vendors, [{ business: 'Plush Palace', sells: 'Crochet plush toys and amigurumi' }], 'the holder and what they sell are named');
  assert.deepEqual(mine[0].applicant, { business: 'Firefly Fiber Studio', sells: 'Crochet amigurumi and home decor' });
});

test('§133: a scan conflict for a different date does not attach, and a holder-less scan category emits nothing', async () => {
  const { sql, cats, event, booking } = await seededDb();
  const E = await event('2027-01-09');
  const F = await event('2027-01-23');
  await booking({ event: E, email: 'holder@example.com', business: 'Plush Palace', category: cats.Candles, description: 'Crochet plush toys' });
  // Scan conflict points at date F (where Candles has no holder) — the
  // booking on date E must not inherit it.
  const applicant = await booking({
    event: E, email: 'firefly@example.com', business: 'Firefly Fiber Studio', category: cats.Bags, status: 'pending', description: 'Crochet amigurumi',
    agreements: { category_scan: { matched_categories: ['Candles'], selected_category: 'Bags', selected_category_match: false, requires_review: true, conflicts: [{ event_id: F.id, category: 'Candles', used: 1, limit: 1, reason: 'Category limit is already reached' }] } }
  });
  const conflicts = await applicationConflicts(sql);
  assert.equal(conflicts.find(x => x.booking_id === applicant.id), undefined, 'no entry: the only scan conflict belongs to another date');
});
