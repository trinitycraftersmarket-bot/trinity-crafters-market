import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { logTumblerCredits, fixTumblerCreditEntries, TUMBLER_FIX_PLAN } from '../server/tumbler-credit.mjs';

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

const PLAN_DATES = TUMBLER_FIX_PLAN.map(([day]) => day);

async function seededDb() {
  const db = new PGlite();
  await db.exec('create role anon; create role authenticated; create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);');
  await db.exec(await readFile('database/setup.sql', 'utf8'));
  await db.exec(await readFile('database/codify-live-schema.sql', 'utf8'));
  await db.exec(await readFile('database/tumbler-expense-reconciliation.sql', 'utf8'));
  const sql = pgliteSql(db);
  const [loc] = await sql`insert into market.locations(name,address,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values('Hampton Inn Odessa Trinity','11780 State Rd 54',9,3,4500,3500) returning id`;
  const events = {};
  for (const day of [...PLAN_DATES, '2027-01-09']) {
    const [e] = await sql`insert into market.events(location_id,date,indoor_capacity,outdoor_capacity,indoor_price,outdoor_price) values(${loc.id},${day},9,3,4500,3500) returning id, date`;
    events[day] = e;
  }
  return { db, sql, events };
}

// The exact wrong state from Scott's Nov 29, 2026 screenshot: four
// lumped rows, all expense-dated Oct 20, 2026, $120 / 6 tumblers.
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

test('§120 logTumblerCredits writes one $20 row per tumbler, dated on the market date', async () => {
  const { sql, events } = await seededDb();
  const r = await logTumblerCredits(sql, { eventId: events['2026-11-28'].id, amountCents: 6000 });
  assert.equal(r.count, 3);
  assert.equal(r.total, 6000);
  assert.equal(r.expense_date, '2026-11-28');
  const rows = await sql`select amount, tumbler_quantity, category, payee, expense_date::text as expense_date from market.expenses order by created_at`;
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.amount, 2000);
    assert.equal(row.tumbler_quantity, 1);
    assert.equal(row.category, 'Tumbler Credit');
    assert.equal(row.payee, 'Ashley / Salty Luna Co');
    assert.equal(row.expense_date, '2026-11-28');
  }
  const r2 = await logTumblerCredits(sql, { eventId: events['2026-10-10'].id, amountCents: 4000 });
  assert.equal(r2.count, 2);
});

test('§120 logTumblerCredits rejects non-$20 amounts, zero, and unknown dates', async () => {
  const { sql, events } = await seededDb();
  await assert.rejects(() => logTumblerCredits(sql, { eventId: events['2026-10-10'].id, amountCents: 3000 }), /multiple of \$20/);
  await assert.rejects(() => logTumblerCredits(sql, { eventId: events['2026-10-10'].id, amountCents: 0 }), /would have paid/);
  await assert.rejects(() => logTumblerCredits(sql, { eventId: '', amountCents: 4000 }), /market date/);
  await assert.rejects(() => logTumblerCredits(sql, { eventId: crypto.randomUUID(), amountCents: 4000 }), /market date/);
  const rows = await sql`select count(*)::int as n from market.expenses`;
  assert.equal(rows[0].n, 0);
});

test('§120 fix replaces the exact wrong state with $260 / 13 tumblers, then never runs again', async () => {
  const { sql, events } = await seededDb();
  await seedWrongRows(sql, events);
  const first = await fixTumblerCreditEntries(sql);
  assert.equal(first.fixed, true);
  const rows = await sql`select amount, tumbler_quantity, expense_date::text as expense_date, event_id from market.expenses`;
  assert.equal(rows.length, 13);
  assert.equal(rows.reduce((n, r) => n + r.amount, 0), 26000);
  assert.equal(rows.reduce((n, r) => n + r.tumbler_quantity, 0), 13);
  const perDate = {};
  for (const [day, cents] of TUMBLER_FIX_PLAN) {
    const mine = rows.filter(r => r.event_id === events[day].id);
    assert.equal(mine.length, cents / 2000, day);
    assert.ok(mine.every(r => r.expense_date === day), day + ' rows dated on the market date');
  }
  assert.equal(rows.filter(r => r.event_id === events['2027-01-09'].id).length, 0);
  const second = await fixTumblerCreditEntries(sql);
  assert.equal(second.fixed, false);
  const after = await sql`select count(*)::int as n from market.expenses`;
  assert.equal(after[0].n, 13);
});

test('§120 fix does nothing when the live state deviates from the known wrong state', async () => {
  const { sql, events } = await seededDb();
  // Only three of the four wrong rows — not the documented state.
  const wrong = [['2026-10-10', 4000, 2], ['2026-11-28', 2000, 1], ['2026-12-05', 4000, 2]];
  for (const [day, amount, qty] of wrong)
    await sql`insert into market.expenses(expense_date,event_id,description,category,amount,notes,payee,tumbler_quantity) values('2026-10-20',${events[day].id},'Tumbler Credit','Tumbler Credit',${amount},'lumped',${'Ashley / Salty Luna Co'},${qty})`;
  const r = await fixTumblerCreditEntries(sql);
  assert.equal(r.fixed, false);
  const rows = await sql`select count(*)::int as n from market.expenses`;
  assert.equal(rows[0].n, 3);
});

test('§120 wiring: API branch, admin-load fix hook, and the Expenses form', async () => {
  const api = await readFile('netlify/functions/api.mjs', 'utf8');
  assert.ok(api.includes("p.tumbler_credit"));
  assert.ok(api.includes('logTumblerCredits'));
  assert.ok(api.includes('fixTumblerCreditEntries'));
  const ui = await readFile('public/v2/js/expenses.js', 'utf8');
  assert.ok(ui.includes('v2-exp-tumbler-form'));
  assert.ok(ui.includes('Log a tumbler credit'));
  assert.ok(ui.includes('tumblerByDate'));
});
