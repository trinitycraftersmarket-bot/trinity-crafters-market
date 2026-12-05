// §130 (Scott, Dec 4, 2026): flagged regulars are recorded for
// EVERY 2026 market date on their statements — app rows win,
// synthesized scott-ruled lines fill the dates the app has no row
// for (Trinity $40 / Lutz $60), with Scott's exceptions (Tanya out
// Aug/Sep + Oct 24; Sep 19 Holistic for Pat/Ashley/Michelle only;
// Ashley exactly one free day per month, recorded placements kept).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { regularYearRows2026, MARKET_DATES_2026 } from '../server/statements.mjs';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const row = (date, location, amountCents) => ({ id: 'x', source: 'imported', event_id: 'e', date, dateLabel: date, location, space: 'inside', amountCents, flipped: false });
const TRINITY = 'Hampton Inn Odessa Trinity';
const LUTZ = 'Hilton Garden Inn Lutz';
const ken = { business: "Ken's Wood shop", name: 'Ken Miller', email: 'ken@example.com', regular: true };

test('§130: frame is Scott list — 25 Trinity dates + 2 Lutz lines', () => {
  assert.equal(MARKET_DATES_2026.trinity.length, 25);
  assert.ok(MARKET_DATES_2026.trinity.includes('2026-09-26'), 'Sep 26 kept');
  assert.deepEqual(MARKET_DATES_2026.lutz, ['2026-07-11', '2026-11-28']);
});

test('§130: non-regular vendors are untouched', () => {
  const rows = [row('2026-11-07', TRINITY, 4500)];
  assert.deepEqual(regularYearRows2026(rows, { ...ken, regular: false }), rows);
  assert.deepEqual(regularYearRows2026(rows, null), rows);
});

test('§130: a regular with no app rows gets the full year at regular rates', () => {
  const out = regularYearRows2026([], ken);
  assert.equal(out.length, 27, '25 Trinity + 2 Lutz');
  assert.ok(out.every(r => r.source === 'scott-ruled'));
  assert.equal(out.filter(r => r.location === TRINITY).reduce((n, r) => n + r.amountCents, 0), 25 * 4000);
  assert.equal(out.filter(r => r.location === LUTZ).reduce((n, r) => n + r.amountCents, 0), 2 * 6000);
  assert.ok(!out.some(r => r.date === '2026-09-19'), 'Ken was not at the Holistic Event');
  assert.equal(out[0].date, '2026-01-03', 'sorted ascending');
});

test('§130: app rows win — recorded amounts and dates are never duplicated', () => {
  const rows = [row('2026-12-19', TRINITY, 4000), row('2026-11-28', LUTZ, 6000), row('2026-10-10', TRINITY, 3500)];
  const out = regularYearRows2026(rows, ken);
  assert.equal(out.filter(r => r.date === '2026-12-19').length, 1);
  assert.equal(out.filter(r => r.date === '2026-11-28').length, 1);
  assert.equal(out.find(r => r.date === '2026-10-10').amountCents, 3500, 'recorded exception amount kept');
  assert.equal(out.length, 27);
});

test('§130: Tanya is out for August, September and Oct 24 — Oct 10 stays', () => {
  const tanya = { business: 'Simply Shanka', name: 'Tanya Stead', email: 'simplyshanka@gmail.com', regular: true };
  const out = regularYearRows2026([], tanya);
  for (const d of ['2026-08-01', '2026-08-15', '2026-08-29', '2026-09-12', '2026-09-26', '2026-10-24', '2026-09-19']) {
    assert.ok(!out.some(r => r.date === d), d + ' excluded');
  }
  assert.ok(out.some(r => r.date === '2026-10-10'), 'Oct 10 attended');
  assert.equal(out.length, 27 - 6, 'six market dates skipped');
});

test('§131: Tanya app rows on skip dates are removed from her statement', () => {
  const tanya = { business: 'Simply Shanka', name: 'Tanya Stead', email: 'simplyshanka@gmail.com', regular: true };
  const withApp = regularYearRows2026([row('2026-09-26', TRINITY, 4000), row('2026-10-10', TRINITY, 4000)], tanya);
  assert.ok(!withApp.some(r => r.date === '2026-09-26'), 'her recorded Sep 26 row is off the statement per Scott ruling');
  assert.ok(withApp.some(r => r.date === '2026-10-10'), 'Oct 10 stays');
  assert.equal(withApp.length, 21, '27 frame lines minus her six skip dates');
});

test('§130: Sep 19 Holistic line for the trio only, at $40', () => {
  const pat = { business: "Pat's Potions", name: 'Pat Elalem', email: 'pat@example.com', regular: true };
  const michelle = { business: 'Verde Soap & Candle Co', name: 'Michelle Meunier', email: 'michelle@example.com', regular: true };
  const pam = { business: 'Handmade with Love by Pam', name: 'Pam Briscoe', email: 'pam@example.com', regular: true };
  for (const v of [pat, michelle]) {
    const line = regularYearRows2026([], v).find(r => r.date === '2026-09-19');
    assert.ok(line && line.amountCents === 4000, (v.business) + ' has the $40 Holistic line');
  }
  assert.ok(!regularYearRows2026([], pam).some(r => r.date === '2026-09-19'), 'Pam was not there');
  const withRow = regularYearRows2026([row('2026-09-19', 'Trinity Yoga Wellness Center', 3000)], pat);
  assert.equal(withRow.filter(r => r.date === '2026-09-19').length, 1, 'an app row that day is never duplicated');
  assert.equal(withRow.find(r => r.date === '2026-09-19').amountCents, 3000, 'recorded amount kept');
});

test('§130: Ashley — exactly one free day per month, recorded placement kept', () => {
  const ashley = { business: 'Salty Luna Co', name: 'Ashley Paige', email: 'saltylunaco@gmail.com', regular: true };
  // Her recorded app-era rows (the Dec 4 reconciliation): free days
  // already sit on Sep 26 / Oct 10 / Nov 7 / Dec 5.
  const appRows = [
    row('2026-09-26', TRINITY, 0), row('2026-10-10', TRINITY, 0), row('2026-10-24', TRINITY, 4000),
    row('2026-11-07', TRINITY, 0), row('2026-11-21', TRINITY, 4000), row('2026-11-28', LUTZ, 6000),
    row('2026-12-05', TRINITY, 0), row('2026-12-19', TRINITY, 4000),
  ];
  const out = regularYearRows2026(appRows, ashley);
  const byMonth = {};
  for (const r of out) (byMonth[r.date.slice(0, 7)] ||= []).push(r);
  for (const [m, rs] of Object.entries(byMonth)) {
    assert.equal(rs.filter(r => r.amountCents === 0).length, 1, m + ' has exactly one free day');
  }
  assert.equal(out.find(r => r.date === '2026-09-26').amountCents, 0, 'recorded Sep free day stands');
  assert.equal(out.find(r => r.date === '2026-09-12').amountCents, 4000, 'Sep 12 stays paid — September free day is Sep 26');
  assert.equal(out.find(r => r.date === '2026-01-03').amountCents, 0, 'January free day is the first date');
  assert.equal(out.find(r => r.date === '2026-07-11').amountCents, 0, 'July free day is her first July date (Lutz Jul 11)');
  assert.equal(out.find(r => r.date === '2026-07-18').amountCents, 4000);
  assert.equal(out.find(r => r.date === '2026-09-19').amountCents, 4000, 'Holistic line present and paid');
  assert.equal(out.length, 28, '27 frame lines + the Sep 19 Holistic line');
});

test('§130: api wiring — one finalize path on all three statement actions', () => {
  const api = read('netlify/functions/api.mjs');
  assert.match(api, /regularYearRows2026/);
  assert.equal((api.match(/finalizeStatementRows/g) || []).length >= 4, true, 'helper defined and used at data/pdf/email');
  assert.match(api, /year===2026&&vendor\.regular/);
});
