// §152 (Scott, Dec 30, 2026): "Add an option to close a category I feel
// needed to close." A per-date CLOSED state for a category
// (market.event_category_limits.closed): full at any count — even zero
// bookings — so no new vendor can book that category for that date,
// while the organizer can still approve an exception and can reopen
// the date any time. Before §152 the limit numbers alone could never
// express this (a limit only caps how many; an unbooked category
// always read open — which is how "Cookies, Cinnamon Rolls etc." sat
// open on all three of Kiss my Crumb's dates, and uncapped in June).
// The same change closes Cookies on Kiss my Crumb's three dates
// (Jun 12 / Jul 17 / Sep 11, 2027) via the audit-guarded
// ensureCookiesClosedForKissMyCrumb, riding publicData's ensure chain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { categoryFull, ensureCategoryClosedColumn, effectiveCategoryClosures, ensureCookiesClosedForKissMyCrumb } from '../server/counts.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('categoryFull: closed is full at any count, exception still bypasses', () => {
  assert.equal(categoryFull(0, 1, false, true), true, 'closed + empty = full');
  assert.equal(categoryFull(0, 0, false, true), true, 'closed beats the no-cap limit of 0');
  assert.equal(categoryFull(3, 1, false, true), true, 'closed + over count = full');
  assert.equal(categoryFull(0, 1, true, true), false, 'a category exception is never blocked');
  // Pre-§152 behavior is untouched when not closed:
  assert.equal(categoryFull(0, 1), false);
  assert.equal(categoryFull(1, 1), true);
  assert.equal(categoryFull(0, 0), false, 'limit 0 still means no cap');
  assert.equal(categoryFull(0, null), false);
});

// Same postgres.js tagged-template adapter as tests/counts.test.mjs,
// plus the .json / .begin surface the ensures use.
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

const COOKIES = '11111111-1111-1111-1111-111111111111';
const BREAD = '22222222-2222-2222-2222-222222222222';
const JUN = '33333333-3333-3333-3333-333333333333';
const JUL = '44444444-4444-4444-4444-444444444444';
const SEP = '55555555-5555-5555-5555-555555555555';
const AUG = '66666666-6666-6666-6666-666666666666';

async function seededDb() {
  const db = new PGlite();
  await db.exec(`
    create schema market;
    create table market.categories(id uuid primary key, name text, vendor_limit int not null default 1, active boolean not null default true);
    create table market.events(id uuid primary key, date date not null);
    create table market.event_category_limits(event_id uuid not null, category_id uuid not null, vendor_limit int not null, primary key(event_id, category_id));
    create table market.audit(id bigint generated always as identity primary key, actor text, action text, detail jsonb);
    insert into market.categories(id, name, vendor_limit) values
      ('${COOKIES}', 'Cookies, Cinnamon Rolls etc.', 1),
      ('${BREAD}', 'Bread Baked Goods', 1);
    insert into market.events(id, date) values
      ('${JUN}', '2027-06-12'), ('${JUL}', '2027-07-17'),
      ('${SEP}', '2027-09-11'), ('${AUG}', '2027-08-14');
    -- The live June leftover: Cookies override at limit 0 (NO CAP).
    insert into market.event_category_limits(event_id, category_id, vendor_limit) values ('${JUN}', '${COOKIES}', 0);
  `);
  return pgliteSql(db);
}

test('ensureCookiesClosedForKissMyCrumb closes Cookies on her 3 dates only, exactly once', async () => {
  const sql = await seededDb();
  await ensureCookiesClosedForKissMyCrumb(sql);
  const rows = await sql`select event_id, vendor_limit, closed from market.event_category_limits order by event_id`;
  const byEvent = new Map(rows.map(r => [String(r.event_id), r]));
  assert.equal(byEvent.size, 3, 'exactly the three dates get rows');
  for (const id of [JUN, JUL, SEP]) {
    assert.equal(byEvent.get(id)?.closed, true, 'closed on ' + id);
    assert.equal(byEvent.get(id)?.vendor_limit, 1, 'limit normalized to the default of 1 on ' + id);
  }
  assert.equal(byEvent.has(AUG), false, 'the August date is untouched');
  const closures = await effectiveCategoryClosures(sql, JUN);
  assert.deepEqual([...closures], [COOKIES], 'the closure set for June names Cookies only');
  // Exactly once: reopen July by hand, re-run — the audit guard keeps
  // the organizer's later change from being reverted.
  await sql`update market.event_category_limits set closed=false where event_id=${JUL}`;
  await ensureCookiesClosedForKissMyCrumb(sql);
  const [jul] = await sql`select closed from market.event_category_limits where event_id=${JUL}`;
  assert.equal(jul.closed, false, 'a hand reopening stays reopened');
});

test('ensureCategoryClosedColumn is idempotent and defaults existing rows to open', async () => {
  const sql = await seededDb();
  await ensureCategoryClosedColumn(sql);
  await ensureCategoryClosedColumn(sql);
  const [row] = await sql`select closed from market.event_category_limits where event_id=${JUN}`;
  assert.equal(row.closed, false, 'pre-existing override rows start open');
});

test('§152 wiring pins: organizer UI, API action, vendor form, public payload', async () => {
  const setup = await readFile(join(root, 'public/v2/js/setup.js'), 'utf8');
  assert.match(setup, /su-limit-closed/, 'Setup has the close-for-this-date checkbox');
  assert.match(setup, /Closed<\/span>/, 'Setup shows a Closed chip');
  const vendor = await readFile(join(root, 'public/v2/js/vendor.js'), 'utf8');
  assert.match(vendor, /closedFor/, 'the vendor application form honors closures');
  const api = await readFile(join(root, 'netlify/functions/api.mjs'), 'utf8');
  assert.match(api, /closedVal/, 'the event-category-limit action merges the closed flag');
  const core = await readFile(join(root, 'server/core.mjs'), 'utf8');
  assert.match(core, /vendor_limit,closed/, 'publicData ships the closed flag');
  assert.match(core, /ensureCookiesClosedForKissMyCrumb\(sql\)/, 'the one-time closure rides the ensure chain');
});
