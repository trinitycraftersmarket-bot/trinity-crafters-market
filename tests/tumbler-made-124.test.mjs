import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { logTumblerMade, deleteTumblerMade, listTumblerMade } from '../server/tumbler-credit.mjs';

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

async function seededDb() {
  const db = new PGlite();
  await db.exec('create role anon; create role authenticated; create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);');
  await db.exec(await readFile('database/setup.sql', 'utf8'));
  await db.exec(await readFile('database/codify-live-schema.sql', 'utf8'));
  await db.exec(await readFile('database/tumbler-expense-reconciliation.sql', 'utf8'));
  return { db, sql: pgliteSql(db) };
}

test('§124 logTumblerMade records entries and listTumblerMade returns them in date order', async () => {
  const { sql } = await seededDb();
  const r1 = await logTumblerMade(sql, { date: '2026-11-20', quantity: 6, description: 'Icon client gifts' });
  assert.equal(r1.made_date, '2026-11-20');
  assert.equal(r1.quantity, 6);
  assert.equal(r1.description, 'Icon client gifts');
  await logTumblerMade(sql, { date: '2026-11-10', quantity: 2, description: '' });
  const rows = await listTumblerMade(sql);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].made_date, '2026-11-10');
  assert.equal(rows[1].made_date, '2026-11-20');
  const madeCount = rows.reduce((n, r) => n + r.quantity, 0);
  assert.equal(madeCount, 8);
  // The final-total math the Expenses screen performs: credits (19)
  // minus made (8) at $20 each.
  assert.equal(19 - madeCount, 11);
  assert.equal((19 - madeCount) * 2000, 22000);
});

test('§124 logTumblerMade rejects bad dates and quantities', async () => {
  const { sql } = await seededDb();
  await assert.rejects(() => logTumblerMade(sql, { date: '', quantity: 1 }), /date/);
  await assert.rejects(() => logTumblerMade(sql, { date: 'Nov 20', quantity: 1 }), /date/);
  await assert.rejects(() => logTumblerMade(sql, { date: '2026-11-20', quantity: 0 }), /1–100/);
  await assert.rejects(() => logTumblerMade(sql, { date: '2026-11-20', quantity: 2.5 }), /1–100/);
  await assert.rejects(() => logTumblerMade(sql, { date: '2026-11-20', quantity: 101 }), /1–100/);
  const rows = await listTumblerMade(sql);
  assert.equal(rows.length, 0);
});

test('§124 deleteTumblerMade removes an entry and refuses a second delete', async () => {
  const { sql } = await seededDb();
  const r = await logTumblerMade(sql, { date: '2026-11-20', quantity: 3, description: 'test' });
  const del = await deleteTumblerMade(sql, { id: r.id });
  assert.equal(del.ok, true);
  assert.equal((await listTumblerMade(sql)).length, 0);
  await assert.rejects(() => deleteTumblerMade(sql, { id: r.id }), /already gone/);
  await assert.rejects(() => deleteTumblerMade(sql, { id: '' }), /Choose an entry/);
});

test('§124 made entries never land in market.expenses (expense reports stay clean)', async () => {
  const { sql } = await seededDb();
  await logTumblerMade(sql, { date: '2026-11-20', quantity: 4, description: 'gifts' });
  const rows = await sql`select count(*)::int as n from market.expenses`;
  assert.equal(rows[0].n, 0);
});

test('§124 wiring: API branches, admin-load payload, Expenses section, print summary', async () => {
  const api = await readFile('netlify/functions/api.mjs', 'utf8');
  assert.ok(api.includes('p.tumbler_made'));
  assert.ok(api.includes('p.tumbler_made_delete'));
  assert.ok(api.includes('tumblerMade:await listTumblerMade(sql)'));
  const ui = await readFile('public/v2/js/expenses.js', 'utf8');
  assert.ok(ui.includes('Tumblers Ashley has made'));
  assert.ok(ui.includes('v2-exp-made-form'));
  assert.ok(ui.includes('Final total still to make'));
  assert.ok(ui.includes('data-del-made'));
  const print = await readFile('public/v2/js/print.js', 'utf8');
  assert.ok(print.includes('extraSummary'));
});
