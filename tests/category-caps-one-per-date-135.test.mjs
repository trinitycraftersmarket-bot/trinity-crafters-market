// §135 (Scott, Dec 9, 2026): "max vendors per category and date is 1."
// Most category defaults already sat at 1, but 13 active categories
// still had vendor_limit 0 — NO cap (§54 Holly-era ruling) — so any
// number of vendors in those categories could book the same date.
// ensureCategoryCapsOnePerDate (server/counts.mjs, riding publicData's
// ensure chain) sets every active default of 0 back to 1, exactly once:
// defaults already at a real cap (501c at 1, 'Other' at 4) and per-date
// overrides are untouched, and the audit marker keeps a limit Scott
// later changes by hand from being reverted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureCategoryCapsOnePerDate } from '../server/counts.mjs';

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
  // Live shape on Dec 9, 2026: Bags/Candles uncapped (0), 'Other' capped
  // at 4, the §63 '501c' category present at 1.
  await sql`update market.categories set vendor_limit = 0 where name in ('Bags','Candles')`;
  await sql`update market.categories set vendor_limit = 4 where name like 'Other%'`;
  await sql`insert into market.categories(name, active, vendor_limit) select '501c', true, 1 where not exists (select 1 from market.categories where lower(name) = '501c')`;
  return { db, sql };
}

const limitOf = async (sql, name) => {
  const [row] = await sql`select vendor_limit from market.categories where name = ${name}`;
  return row?.vendor_limit;
};

test('§135: uncapped active categories are set to 1 per date', async () => {
  const { sql } = await seededDb();
  assert.equal(await limitOf(sql, 'Bags'), 0);
  assert.equal(await limitOf(sql, 'Candles'), 0);
  await ensureCategoryCapsOnePerDate(sql);
  assert.equal(await limitOf(sql, 'Bags'), 1, 'Bags capped at 1');
  assert.equal(await limitOf(sql, 'Candles'), 1, 'Candles capped at 1');
});

test('§135: deliberate caps survive — 501c stays 1, Other stays 4', async () => {
  const { sql } = await seededDb();
  await ensureCategoryCapsOnePerDate(sql);
  assert.equal(await limitOf(sql, '501c'), 1);
  const [other] = await sql`select vendor_limit from market.categories where name like 'Other%'`;
  assert.equal(other.vendor_limit, 4);
});

test('§135: runs exactly once — a later hand-set limit is never reverted', async () => {
  const { sql } = await seededDb();
  await ensureCategoryCapsOnePerDate(sql);
  const [mark] = await sql`select detail from market.audit where action = 'category caps set to one per date'`;
  assert.ok(mark, 'audit marker written');
  assert.equal(mark.detail.count, 2, 'exactly the two uncapped categories changed');
  // Scott later lifts the cap on Bags by hand; the ensure must not undo it.
  await sql`update market.categories set vendor_limit = 0 where name = 'Bags'`;
  await ensureCategoryCapsOnePerDate(sql);
  assert.equal(await limitOf(sql, 'Bags'), 0, 'hand-set limit survives the second run');
});
