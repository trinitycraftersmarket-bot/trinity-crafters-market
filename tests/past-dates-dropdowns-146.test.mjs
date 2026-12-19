// §146 (Scott, Dec 19, 2026): "on drop down lists for selection,
// please remove the dates that have already passed so the list stays
// neat. All lists." — with a screenshot of the Email a Flyer market
// picker still listing dates back to September 2026.
//
// The audit behind this section: most v2 pickers were already clean —
// they read admin.events / the public payload / the manager payload /
// manual-booking / setup-checkin, all of which the server already
// filters to events that have not ended, soonest first. The lists
// that still surfaced past dates or a newest-first order were:
//
//   - flyer.js (§56 Email a Flyer): NO past-date filter at all — the
//     screenshot. Now carries the §114 filter + soonest-first sort.
//   - comms.js (§114): filtered already; now also sorts soonest
//     first (§114 had kept the server's newest-first order).
//   - vendors.js Record payment sheet: the manual-entry market date
//     list was future-only but newest-first; now soonest first. The
//     vendor's OWN booking dates in the same sheet deliberately stay
//     untouched — that list is payment history, past dates included.
//   - manager.js Event Day / Attendees chips and Floor Plans picker:
//     the manager payload is future-only server-side, but the lists
//     were sorted newest-first, so the chips led with the furthest-
//     out dates; now soonest first.
//
// Deliberately left able to reach past events (the past is the point
// there): Invoice Center's market filter, the Expenses pickers and
// report filter (tumbler credits reconcile markets that already
// happened), Reports, Cancelled Vendors (has its own Future/Past
// toggle), Shopper RSVPs, Setup's "Past dates" section and the
// Archived Events screen. These pins keep the §146 lines from
// silently regressing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');
const FLYER = read('public/v2/js/flyer.js');
const COMMS = read('public/v2/js/comms.js');
const VENDORS = read('public/v2/js/vendors.js');
const MANAGER = read('public/v2/js/manager.js');

const FILTER = ".filter(e => String(e.date || '').slice(0, 10) >= todayKey())";
const ASC = ".sort((a, b) => String(a.date).localeCompare(String(b.date)))";

test('§146: Email a Flyer picker drops past dates and sorts soonest first', () => {
  assert.ok(FLYER.includes("import { fnq, esc, nice, todayKey } from './api.js"), 'flyer.js imports todayKey');
  assert.ok(FLYER.includes(FILTER), 'flyer.js filters the events list at today (America/New_York)');
  assert.ok(FLYER.includes(ASC), 'flyer.js sorts the remaining dates soonest first');
  assert.ok(FLYER.includes('upcoming.map(e => `<option value="${esc(e.id)}">'), 'flyer options render from the filtered list');
  assert.ok(!FLYER.includes('(events || []).map(e => `<option value="${esc(e.id)}">'), 'the unfiltered all-events render is gone');
  assert.ok(FLYER.includes('<option value="">No upcoming market dates</option>'), 'an empty season shows a clean empty state, not a broken picker');
});

test('§146: Vendor Communications picker keeps the §114 filter and now sorts soonest first', () => {
  assert.ok(COMMS.includes(FILTER), 'comms.js still filters at today (§114)');
  assert.ok(COMMS.includes(ASC), 'comms.js sorts the remaining dates soonest first (§146)');
  assert.ok(COMMS.includes('upcoming.map(e => `<option value="${esc(e.id)}">'), 'comms options render from the filtered list');
  assert.ok(COMMS.includes('<option value="">No upcoming market dates</option>'), 'comms shows the same clean empty state');
});

test('§146: Record payment manual-entry dates sort soonest first; the vendor\'s own dates stay history', () => {
  assert.ok(VENDORS.includes("const events = [...(ctx.state.admin?.events || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)));"),
    'manual-entry market dates (already upcoming-only via admin.events) sort soonest first');
  assert.ok(VENDORS.includes("const dates = [...(v.dates || [])].sort((a, b) => String(b.date).localeCompare(String(a.date)));"),
    'the vendor\'s own booking dates keep their newest-first history order — untouched on purpose');
});

test('§146: manager Event Day chips and Floor Plans picker sort soonest first', () => {
  assert.ok(MANAGER.includes("const events = [...(m.events || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)));"),
    'Event Day / Attendees events sort soonest first, so the chips lead with the next markets');
  assert.ok(MANAGER.includes("const events = [...(ctx.state.manager?.events || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)));"),
    'Floor Plans events sort soonest first, so the picker opens on the next market date');
  assert.ok(!MANAGER.includes("sort((a, b) => String(b.date).localeCompare(String(a.date)))"),
    'no newest-first event sort remains in manager.js');
});
