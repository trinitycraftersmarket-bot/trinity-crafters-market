// §128 (Scott, Dec 4, 2026): the year-end reconciliation gets its
// button in Reports — the §127 vendor-statement-backfill action is
// admin-API-only and Scott runs everything from the app, so the dry
// run and the apply live behind taps with the full summary rendered
// in place. Source pins (the repo's house style for front-end work).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const reports = readFileSync(new URL('../public/v2/js/reports.js', import.meta.url), 'utf8');
const version = readFileSync(new URL('../public/v2/js/version.js', import.meta.url), 'utf8');

test('§128: Reports calls the backfill action with a dry run by default', () => {
  assert.match(reports, /api\('vendor-statement-backfill', \{ year: 2026, dry_run: dry \}\)/);
  assert.match(reports, /id="v2-rpt-recon-dry"/);
  assert.match(reports, /Run dry run/);
});

test('§128: Apply is a separate two-step (arm) tap and only offered after a dry run', () => {
  assert.match(reports, /id="v2-rpt-recon-apply"/);
  assert.match(reports, /recon\.arm/);
  assert.match(reports, /!r\.applied && r\.wouldRecord/);
});

test('§128: the result renders counts, exceptions, Dec 19 flips, free days, still-missing, reference notes and every vendor', () => {
  for (const field of ['paidDatesInYear', 'alreadyRecorded', 'wouldRecord', 'datesStillMissing', 'vendorsCovered', 'vendorsFullyReconciled', 'vendorsWithExceptions', 'conflicts', 'scottRuledPaidDec19', 'freeDays', 'referenceChecks', 'byVendor'])
    assert.ok(reports.includes(field), 'reports.js renders ' + field);
  assert.match(reports, /Dry run — nothing was written/);
});

test('§128: version stamp advanced to at least 20261204-128', () => {
  // §129 relaxed this from an exact pin (the standing fix): an exact
  // stamp pin breaks on every later bump.
  const m = version.match(/20261204-(\d+)/);
  assert.ok(m && Number(m[1]) >= 128, 'stamp at or past 20261204-128');
  assert.ok(!reports.includes('20261204-127'), 'no stale 127 literals in reports.js');
});
