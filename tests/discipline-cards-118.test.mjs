// §118 (Scott, Nov 28, 2026): "Add both buttons we just did to those
// cards, I did say every vendor card" — the Archived Events vendor
// cards carry the same Pack-up warning / Ban vendor / Unban actions
// as the Attendees card, via the shared discipline.js sheets, with
// the banned/warnings chips on the card face and the warning history
// (with the why) in the card's More sheet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const setup = readFileSync(new URL('../public/v2/js/setup.js', import.meta.url), 'utf8');
const arch = setup.slice(setup.indexOf('export function renderArchive'), setup.indexOf('// --- Organizer Tools'));
const disc = readFileSync(new URL('../public/v2/js/discipline.js', import.meta.url), 'utf8');
const att = readFileSync(new URL('../public/v2/js/attendees.js', import.meta.url), 'utf8');

test('§118: the warn/ban/unban sheets live in one shared module both screens import', () => {
  assert.ok(setup.includes("from './discipline.js"), 'the archive imports the shared sheets');
  assert.ok(att.includes("from './discipline.js"), 'attendees imports the shared sheets');
  assert.ok(disc.includes('export function warnSheet'), 'warn sheet is shared');
  assert.ok(disc.includes('export function banSheet'), 'ban sheet is shared');
  assert.ok(disc.includes('export function unbanSheet'), 'unban sheet is shared');
  assert.ok(!att.includes('function warnSheet(r)'), 'no private copy of the warn sheet remains in attendees');
});

test('§118: archived cards carry the More sheet with both buttons and the history', () => {
  assert.ok(arch.includes('data-arch-more'), 'each archived card has a More button');
  assert.ok(arch.includes('disciplineSheet'), 'the More button opens the discipline sheet');
  assert.ok(arch.includes('<b>Pack-up warning</b>'), 'the sheet offers the pack-up warning');
  assert.ok(arch.includes('<b>Ban vendor</b>'), 'the sheet offers the ban');
  assert.ok(arch.includes('<b>Unban vendor</b>'), 'the sheet offers unban when banned');
  assert.ok(arch.includes('warningsHistoryHtml(warns)'), 'the sheet shows the warning history with the why');
});

test('§118: archived cards show banned and warnings chips on their face', () => {
  assert.ok(arch.includes('🚫 Banned</span>'), 'banned chip renders');
  assert.ok(arch.includes('on account</span>'), 'warnings chip renders');
  assert.ok(arch.includes('warningsFor(a, b)'), 'chips resolve from the admin payload');
});
