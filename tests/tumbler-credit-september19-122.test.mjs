import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { logTumblerCredits, fixTumblerCreditEntries, addSeptember19TumblerCredit, TUMBLER_FIX_PLAN } from '../server/tumbler-credit.mjs';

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

const ALL_DATES = ['2026-09-12', '2026-09-19', '2026-09-26', ...TUMBLER_FIX_PLAN.map(([day]) => day), '2027-01-09'];

async function seededDb() {
  const db = new PGlite();
  await db.exec('create role anon; create role authenticated; create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);');
  await db.exec(await readFile('database/setup.sql', 'utf8'));
  await db.exec(await readFile('database/codify-live-schema.sql', 'utf8'));
  await db.exec(await readFile('database/tumbler-expense-reconciliation.sql', 'utf8'));
  const sql = pgliteSql(db);
  const [loc] = await sql`insert into market.locations(name,address,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values('Hampton Inn Odessa Trinity','11780 State Rd 54',9,3,4500,3500) returning id`;
  const events = {};
  for (const day of ALL_DATES) {
    const [e] = await sql`insert into market.events(location_id,date,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values(${loc.id},${day},9,3,4500,3500) returning id, date`;
    events[day] = e;
  }
  return { db, sql, events };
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

// The intermediate state the original two-date §121 left behind:
// the §120 output plus Sep 12 + Sep 26 at $40 each (17 rows / $340).
async function seedTwoDateSeptemberState(sql, events) {
  await seedWrongRows(sql, events);
  await fixTumblerCreditEntries(sql);
  await logTumblerCredits(sql, { eventId: events['2026-09-12'].id, amountCents: 4000 });
  await logTumblerCredits(sql, { eventId: events['2026-09-26'].id, amountCents: 4000 });
}

async function totals(sql) {
  const rows = await sql`select amount, tumbler_quantity, expense_date::text as expense_date, event_id from market.expenses`;
  return { rows, n: rows.length, total: rows.reduce((n, r) => n + r.amount, 0), qty: rows.reduce((n, r) => n + r.tumbler_quantity, 0) };
}

test('§122 adds Sep 19 on the two-date §121 state: $380 / 19 tumblers, then never again', async () => {
  const { sql, events } = await seededDb();
  await seedTwoDateSeptemberState(sql, events);
  const before = await totals(sql);
  assert.equal(before.n, 17);
  assert.equal(before.total, 34000);
  const add = await addSeptember19TumblerCredit(sql);
  assert.equal(add.added, true);
  const t = await totals(sql);
  assert.equal(t.n, 19);
  assert.equal(t.total, 38000);
  assert.equal(t.qty, 19);
  const mine = t.rows.filter(r => r.event_id === events['2026-09-19'].id);
  assert.equal(mine.length, 2);
  assert.ok(mine.every(r => r.expense_date === '2026-09-19' && r.amount === 2000 && r.tumbler_quantity === 1));
  const again = await addSeptember19TumblerCredit(sql);
  assert.equal(again.added, false);
  const after = await totals(sql);
  assert.equal(after.n, 19);
});

test('§122 does nothing on the plain §120 state (September not started)', async () => {
  const { sql, events } = await seededDb();
  await seedWrongRows(sql, events);
  await fixTumblerCreditEntries(sql);
  const add = await addSeptember19TumblerCredit(sql);
  assert.equal(add.added, false);
  const t = await totals(sql);
  assert.equal(t.n, 13);
  assert.equal(t.total, 26000);
});

test('§122 does nothing when the Sep 19 market date is missing from the calendar', async () => {
  const { sql, events } = await seededDb();
  await seedTwoDateSeptemberState(sql, events);
  await sql`delete from market.events where id = ${events['2026-09-19'].id}`;
  const add = await addSeptember19TumblerCredit(sql);
  assert.equal(add.added, false);
  const t = await totals(sql);
  assert.equal(t.n, 17);
});

test('§122 wiring: API hook runs after the §121 September hook', async () => {
  const api = await readFile('netlify/functions/api.mjs', 'utf8');
  assert.ok(api.includes('addSeptember19TumblerCredit'));
  assert.ok(api.indexOf('addSeptemberTumblerCredits(sql)') < api.indexOf('addSeptember19TumblerCredit(sql)'));
});
