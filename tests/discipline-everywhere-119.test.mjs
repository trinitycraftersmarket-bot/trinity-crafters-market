// §119 (Scott, Nov 28, 2026): "No warning or banned area on the
// profile, every card, every where" — the §115 discipline area
// (chips, history, Pack-up warning / Ban / Unban via discipline.js)
// now also lives on the Vendor Directory profile, the Event Day
// card, and the Online Check-In card, alongside Attendees (§115)
// and Archived Events (§118).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const vendors = readFileSync(new URL('../public/v2/js/vendors.js', import.meta.url), 'utf8');
const eventday = readFileSync(new URL('../public/v2/js/eventday.js', import.meta.url), 'utf8');
const checkin = readFileSync(new URL('../public/v2/js/checkin.js', import.meta.url), 'utf8');

test('§119: the Vendor Directory profile carries the warning/ban area', () => {
  assert.ok(vendors.includes("from './discipline.js"), 'directory imports the shared discipline module');
  assert.ok(vendors.includes('disciplineHtml(v)'), 'the card renders the discipline area');
  assert.ok(vendors.includes('Ban reason:'), 'a banned vendor shows why on the profile');
  assert.ok(vendors.includes('warningsHistoryHtml(warns)'), 'the profile shows the warning history');
  assert.ok(vendors.includes('data-disc="warn"'), 'pack-up warning button on the profile');
  assert.ok(vendors.includes('data-disc="ban"'), 'ban button on the profile');
  assert.ok(vendors.includes('data-disc="unban"'), 'unban button on the profile');
  assert.ok(vendors.includes('discRowFor'), 'the sheets act on a real vendor record');
});

test('§119: the Event Day card carries chips and More-sheet discipline rows', () => {
  assert.ok(eventday.includes("from './discipline.js"), 'event day imports the shared discipline module');
  assert.ok(eventday.includes('cardHtml(r, fresh)'), 'cards resolve warnings from the admin payload');
  assert.ok(eventday.includes('🚫 Banned</span>'), 'banned chip on the card');
  assert.ok(eventday.includes('data-more-act="warn"'), 'pack-up warning row in the More sheet');
  assert.ok(eventday.includes('data-more-act="ban"'), 'ban row in the More sheet');
  assert.ok(eventday.includes('data-more-act="unban"'), 'unban row in the More sheet');
  assert.ok(eventday.includes('warningsHistoryHtml(warns)'), 'the More sheet shows the warning history');
});

test('§119: the Online Check-In card carries chips and discipline buttons', () => {
  assert.ok(checkin.includes("from './discipline.js"), 'check-in imports the shared discipline module');
  assert.ok(checkin.includes('data-disc-warn'), 'pack-up warning button on the card');
  assert.ok(checkin.includes('data-disc-ban'), 'ban button on the card');
  assert.ok(checkin.includes('data-disc-unban'), 'unban button on the card');
  assert.ok(checkin.includes('discRow'), 'setup-checkin rows map onto the discipline record shape');
  assert.ok(checkin.includes('🚫 Banned</span>'), 'banned chip on the card');
});
