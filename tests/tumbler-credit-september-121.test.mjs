import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { fixTumblerCreditEntries, addSeptemberTumblerCredits, TUMBLER_FIX_PLAN, TUMBLER_SEPTEMBER_PLAN } from '../server/tumbler-credit.mjs';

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

const ALL_DATES = [...TUMBLER_SEPTEMBER_PLAN.map(([day]) => day), ...TUMBLER_FIX_PLAN.map(([day]) => day), '2027-01-09'];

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

// The exact wrong state §120 corrects (Scott's Nov 29, 2026 screenshot).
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

test('§121 adds Sep 12 + 19 + 26 on top of the §120 result: $380 / 19 tumblers, then never again', async () => {
  const { sql, events } = await seededDb();
  await seedWrongRows(sql, events);
  const fix = await fixTumblerCreditEntries(sql);
  assert.equal(fix.fixed, true);
  const add = await addSeptemberTumblerCredits(sql);
  assert.equal(add.added, true);
  const t = await totals(sql);
  assert.equal(t.n, 19);
  assert.equal(t.total, 38000);
  assert.equal(t.qty, 19);
  for (const [day, cents] of TUMBLER_SEPTEMBER_PLAN) {
    const mine = t.rows.filter(r => r.event_id === events[day].id);
    assert.equal(mine.length, cents / 2000, day);
    assert.ok(mine.every(r => r.expense_date === day), day + ' rows dated on the market date');
    assert.ok(mine.every(r => r.amount === 2000 && r.tumbler_quantity === 1), day + ' rows are $20 / 1 tumbler');
  }
  const again = await addSeptemberTumblerCredits(sql);
  assert.equal(again.added, false);
  const after = await totals(sql);
  assert.equal(after.n, 19);
});

test('§121 does nothing before the §120 fix has run (wrong state untouched)', async () => {
  const { sql, events } = await seededDb();
  await seedWrongRows(sql, events);
  const add = await addSeptemberTumblerCredits(sql);
  assert.equal(add.added, false);
  const t = await totals(sql);
  assert.equal(t.n, 4);
  assert.equal(t.total, 12000);
});

test('§121 does nothing when the §120 result state deviates by even one extra row', async () => {
  const { sql, events } = await seededDb();
  await seedWrongRows(sql, events);
  await fixTumblerCreditEntries(sql);
  await sql`insert into market.expenses(expense_date,event_id,description,category,amount,notes,payee,tumbler_quantity) values('2026-10-10',${events['2026-10-10'].id},'Tumbler Credit','Tumbler Credit',2000,'extra',${'Ashley / Salty Luna Co'},1)`;
  const add = await addSeptemberTumblerCredits(sql);
  assert.equal(add.added, false);
  const t = await totals(sql);
  assert.equal(t.n, 14);
});

test('§121 does nothing when a September market date is missing from the calendar', async () => {
  const { sql, events } = await seededDb();
  await seedWrongRows(sql, events);
  await fixTumblerCreditEntries(sql);
  await sql`delete from market.events where id = ${events['2026-09-26'].id}`;
  const add = await addSeptemberTumblerCredits(sql);
  assert.equal(add.added, false);
  const t = await totals(sql);
  assert.equal(t.n, 13);
  assert.equal(t.total, 26000);
});

test('§121 wiring: API hook runs after the §120 fix on admin load', async () => {
  const api = await readFile('netlify/functions/api.mjs', 'utf8');
  assert.ok(api.includes('addSeptemberTumblerCredits'));
  assert.ok(api.indexOf('fixTumblerCreditEntries(sql)') < api.indexOf('addSeptemberTumblerCredits(sql)'));
});
