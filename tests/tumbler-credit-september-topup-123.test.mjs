import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { logTumblerCredits, fixTumblerCreditEntries, topUpSeptemberTumblerCredits, TUMBLER_FIX_PLAN } from '../server/tumbler-credit.mjs';

// Same postgres.js tagged-template adapter as tests/tumbler-credit-log-120.test.mjs.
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

// Mirrors the live app: Sep 19 + Sep 26 events exist, Sep 12 has NO
// event row (the seed calendar started Sep 26; Sep 12 was never
// re-created). Events for the §120 plan dates + Jan 9 (wrong rows).
async function seededDb({ septemberAtSecondLocation = false } = {}) {
  const db = new PGlite();
  await db.exec('create role anon; create role authenticated; create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);');
  await db.exec(await readFile('database/setup.sql', 'utf8'));
  await db.exec(await readFile('database/codify-live-schema.sql', 'utf8'));
  await db.exec(await readFile('database/tumbler-expense-reconciliation.sql', 'utf8'));
  const sql = pgliteSql(db);
  const [loc] = await sql`insert into market.locations(name,address,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values('Hampton Inn Odessa Trinity','11780 State Rd 54',9,3,4500,3500) returning id`;
  const [loc2] = await sql`insert into market.locations(name,address,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values('Trinity Crafters Market (legacy)','11780 State Rd 54',9,3,4500,3500) returning id`;
  const events = {};
  const planDates = [...TUMBLER_FIX_PLAN.map(([day]) => day), '2027-01-09'];
  for (const day of planDates) {
    const [e] = await sql`insert into market.events(location_id,date,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values(${loc.id},${day},9,3,4500,3500) returning id, date`;
    events[day] = e;
  }
  const sepLoc = septemberAtSecondLocation ? loc2 : loc;
  // The base schema seeds its own Sep 26 event at the default
  // location; for the different-location scenario September must
  // exist ONLY at the second location, so remove that seeded row.
  if (septemberAtSecondLocation)
    await sql`delete from market.events where date = '2026-09-26' and location_id = '11111111-1111-4111-8111-111111111111'`;
  for (const day of ['2026-09-19', '2026-09-26']) {
    const [e] = await sql`insert into market.events(location_id,date,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values(${sepLoc.id},${day},9,3,4500,3500) returning id, date`;
    events[day] = e;
  }
  return { db, sql, events, loc, loc2 };
}

async function seedWrongRows(sql, events) {
  const wrong = [
    ['2026-10-10', 4000, 2],
    ['2026-11-28', 2000, 1],
    ['2026-12-05', 4000, 2],
    ['2027-01-09', 2000, 1]
  ];
  for (const [day, amount, qty] of wrong)
    await sql`insert into market.expenses(expense_date,event_id,description,category,amount,notes,payee,tumbler_quantity) values('2026-10-20',${events[day].id},'Tumbler Credit','Tumbler Credit',${amount},'lumped',${'Ashley / Salty Luna Co'},${qty})`;
}

async function totals(sql) {
  const rows = await sql`select amount, tumbler_quantity, expense_date::text as expense_date, event_id from market.expenses`;
  return { rows, n: rows.length, total: rows.reduce((n, r) => n + r.amount, 0), qty: rows.reduce((n, r) => n + r.tumbler_quantity, 0) };
}

test('§123 recreates the missing Sep 12 market day and tops up all of September: $380 / 19', async () => {
  const { sql, events, loc } = await seededDb();
  await seedWrongRows(sql, events);
  await fixTumblerCreditEntries(sql);
  const r = await topUpSeptemberTumblerCredits(sql);
  assert.equal(r.added, true);
  assert.equal(r.createdEvent, true);
  const t = await totals(sql);
  assert.equal(t.n, 19);
  assert.equal(t.total, 38000);
  assert.equal(t.qty, 19);
  const [sep12] = await sql`select id, location_id from market.events where date = '2026-09-12'`;
  assert.ok(sep12, 'Sep 12 event now exists');
  assert.equal(sep12.location_id, loc.id, 'Sep 12 event copied from the Sep 19 setup');
  const mine = t.rows.filter(x => x.event_id === sep12.id);
  assert.equal(mine.length, 2);
  assert.ok(mine.every(x => x.expense_date === '2026-09-12'));
  const again = await topUpSeptemberTumblerCredits(sql);
  assert.equal(again.added, false);
  const after = await totals(sql);
  assert.equal(after.n, 19);
  const sep12All = await sql`select count(*)::int as n from market.events where date = '2026-09-12'`;
  assert.equal(sep12All[0].n, 1, 'still exactly one Sep 12 event');
});

test('§123 counts hand-logged rows toward a date and only adds what is missing', async () => {
  const { sql, events } = await seededDb();
  await seedWrongRows(sql, events);
  await fixTumblerCreditEntries(sql);
  await logTumblerCredits(sql, { eventId: events['2026-09-19'].id, amountCents: 4000 });
  await logTumblerCredits(sql, { eventId: events['2026-09-26'].id, amountCents: 2000 });
  const r = await topUpSeptemberTumblerCredits(sql);
  assert.equal(r.added, true);
  const t = await totals(sql);
  assert.equal(t.n, 19);
  assert.equal(t.total, 38000);
  const per = day => t.rows.filter(x => x.event_id === events[day].id).length;
  assert.equal(per('2026-09-19'), 2);
  assert.equal(per('2026-09-26'), 2);
});

test('§123 does nothing before the §120 fix has run', async () => {
  const { sql, events } = await seededDb();
  await seedWrongRows(sql, events);
  const r = await topUpSeptemberTumblerCredits(sql);
  assert.equal(r.added, false);
  const t = await totals(sql);
  assert.equal(t.n, 4);
  const sep12 = await sql`select count(*)::int as n from market.events where date = '2026-09-12'`;
  assert.equal(sep12[0].n, 0, 'no event created on a foreign state');
});

test('§123 resolves September events by date even at a different location than Oct 10', async () => {
  const { sql, events, loc2 } = await seededDb({ septemberAtSecondLocation: true });
  await seedWrongRows(sql, events);
  await fixTumblerCreditEntries(sql);
  const r = await topUpSeptemberTumblerCredits(sql);
  assert.equal(r.added, true);
  const [sep12] = await sql`select location_id from market.events where date = '2026-09-12'`;
  assert.equal(sep12.location_id, loc2.id, 'Sep 12 created at the September events location');
  const t = await totals(sql);
  assert.equal(t.n, 19);
  assert.equal(t.total, 38000);
});

test('§123 wiring: API hook runs after the §122 hook on admin load', async () => {
  const api = await readFile('netlify/functions/api.mjs', 'utf8');
  assert.ok(api.includes('topUpSeptemberTumblerCredits'));
  assert.ok(api.indexOf('addSeptember19TumblerCredit(sql)') < api.indexOf('topUpSeptemberTumblerCredits(sql)'));
});
