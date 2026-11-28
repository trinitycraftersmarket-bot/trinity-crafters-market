// §116 (Scott, Nov 28, 2026): Archived Events vendor cards show the
// booth spot the vendor was in — the same floor-plan resolution §73
// put on the Attendees card — not just the Inside/Outside area the
// booking itself carries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const setup = readFileSync(new URL('../public/v2/js/setup.js', import.meta.url), 'utf8');
const arch = setup.slice(setup.indexOf('export function renderArchive'), setup.indexOf('// --- Organizer Tools'));

test('§116: the archive resolves spots from the event floor plans', () => {
  assert.ok(setup.includes("from './floorplan.js"), 'floorplan helpers are imported');
  assert.ok(arch.includes('findVendorSpot'), 'cards resolve the vendor spot');
  assert.ok(arch.includes('spotLabel'), 'the spot is labelled like the Attendees card');
  assert.ok(arch.includes("api('floor-area-plans'"), 'plans load through the shared action');
  assert.ok(arch.includes('planCache'), 'plans cache per event instead of refetching on every redraw');
});

test('§116: the archived card renders the spot chip', () => {
  assert.ok(arch.includes('📍 Spot ${esc(spotOf(b))}'), 'the card shows the spot chip');
  assert.ok(arch.includes('spotOf(b) ?'), 'no chip when the vendor had no plan assignment');
});
