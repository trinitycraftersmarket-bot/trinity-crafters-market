// §126 (Scott, Dec 4, 2026): the Event Day vendor card's More
// sheet gains a Cancel booking row. A vendor emailed the night
// before a market that she had Covid and could not come; the
// sheet offered inspection actions, Mark no show, Pack-up
// warning and Ban vendor — but no plain cancel, so there was
// no way from the market-day screen to release her spot to the
// waitlist. The flow mirrors the Attendees screen's Cancel
// vendor exactly: reason required (it goes in the email), the
// same two server calls, and the booking action's own waitlist
// scan offers the freed spot.
// Pins (source):
//  - the More sheet carries the Cancel booking menu item with
//    its waitlist wording;
//  - the item opens a dedicated cancel sheet (never a bare
//    one-tap cancel) with a required reason field;
//  - the submit posts the same calls the Attendees cancel
//    uses: imported-attendance state 'remove' for imported
//    rows, booking status 'cancelled' for bookings;
//  - the version stamp moved to 20261204-126.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const read = f => readFile(join(root, f), 'utf8');

test('eventday More sheet: Cancel booking row is present with its wording', async () => {
  const src = await read('public/v2/js/eventday.js');
  assert.match(src, /data-more-act="cancel"><span><b>Cancel booking<\/b><span>Releases the spot to the waitlist and emails the vendor<\/span>/,
    'the More sheet carries the Cancel booking item');
  assert.match(src, /if \(act === 'cancel'\) \{ cancelSheet\(row\); return; \}/,
    'the item opens the cancel sheet');
});

test('eventday cancel sheet: reason required, same server calls as the Attendees cancel', async () => {
  const src = await read('public/v2/js/eventday.js');
  assert.match(src, /Reason for cancellation \(included in the email\)<textarea name="reason" rows="3" maxlength="2000" required/,
    'the reason is a required field');
  // §145 (Dec 19, 2026): the same two calls, now carrying the
  // invoice-choice prompt fields (invoice_choice_prompt, and
  // invoice_choice on the call-back) — the endpoints and the reason
  // are unchanged.
  assert.match(src, /api\('imported-attendance', \{ id: row\.id, state: 'remove', reason, invoice_choice_prompt: true/,
    'imported rows cancel through imported-attendance remove');
  assert.match(src, /api\('booking', \{ id: row\.id, status: 'cancelled', reason, invoice_choice_prompt: true/,
    'bookings cancel through the booking action');
  const att = await read('public/v2/js/attendees.js');
  assert.match(att, /api\('booking', \{ id: r\.id, status: 'cancelled', reason, invoice_choice_prompt: true/,
    'the Attendees cancel uses the same booking call (parity)');
});

test('version stamp: 20261204-126', async () => {
  const v = await read('public/v2/js/version.js');
  // §127: relaxed from an exact pin to at-least, the §125 style —
  // an exact pin breaks on every later stamp bump; this still
  // proves the §126 stamp landed.
  // §145: the date half of the stamp moves with the build day, so
  // match the numeric suffix only — the old '20261204-' prefix pin
  // went stale the day the stamp's date rolled forward.
  const n = Number((v.match(/VERSION = '\d{8}-(\d+)'/) || [])[1]);
  assert.ok(n >= 126, 'the §126 stamp (or a later one) is in place');
});
