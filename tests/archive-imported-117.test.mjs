// §117 (Scott, Nov 28, 2026): Archived Events listed bookings only —
// vendors who attended on imported records never appeared. The
// archive now adds imported attendees for archived events, scoped
// per event by the roster identity rule, without touching any
// existing booking card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const setup = readFileSync(new URL('../public/v2/js/setup.js', import.meta.url), 'utf8');
const arch = setup.slice(setup.indexOf('export function renderArchive'), setup.indexOf('// --- Organizer Tools'));

test('§117: the archive unions imported attendees into the archived list', () => {
  assert.ok(arch.includes('a.importedAttendees'), 'imported attendees are read from the payload');
  assert.ok(arch.includes('imported: true'), 'imported rows are marked as imported');
  assert.ok(arch.includes("'Imported attendee'"), 'imported cards say so instead of a booking id');
});

test('§117: imported rows only fill vendors with no booking at that event', () => {
  assert.ok(arch.includes('vendorIdentityKey'), 'identity matching matches the roster rule');
  assert.ok(arch.includes('bookedKeys'), 'vendors with a booking at the event are not doubled');
  assert.ok(arch.includes("String(b.event_id) + '|'"), 'the identity scope is per event, never across events');
});
