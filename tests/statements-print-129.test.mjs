// §129 (Scott, Dec 4, 2026): statements open as a print sheet (the
// print dialogue) instead of a file download — on Scott's phone the
// downloaded PDF landed nowhere findable. print.js gains
// printStatement in Scott's design; the directory card and the
// vendor portal call vendor-statement-data and print it. Source pins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const print = read('public/v2/js/print.js');
const vendors = read('public/v2/js/vendors.js');
const vendor = read('public/v2/js/vendor.js');
const version = read('public/v2/js/version.js');

test('§129: printStatement renders Scott design with Invoice on every row', () => {
  assert.match(print, /export function printStatement/);
  assert.match(print, /YEAR-END VENDOR PAYMENT STATEMENT/);
  assert.match(print, /<td>Invoice<\/td>/);
  assert.match(print, /Total Recorded Paid Bookings/);
  assert.match(print, /Thank you for being a valued vendor/);
  assert.match(print, /printControls\(\)/);
});

test('§129: directory card prints via statement-data, no download flow left', () => {
  assert.match(vendors, /api\('vendor-statement-data', \{ source: v\.source, id: v\.id, year \}\)/);
  assert.match(vendors, /printStatement\(/);
  assert.match(vendors, /Print \$\{year\} statement/);
  assert.ok(!vendors.includes('downloadPdf'), 'vendors.js download helper removed');
  assert.ok(!vendors.includes('Download ${year} statement'), 'download label gone');
});

test('§129: vendor portal prints its own statement the same way', () => {
  assert.match(vendor, /api\('vendor-statement-data', \{ year \}\)/);
  assert.match(vendor, /printStatement\(/);
  assert.match(vendor, /Print my \$\{year\} statement/);
  assert.ok(!vendor.includes('downloadPdf'), 'vendor.js download helper removed');
});

test('§129: version stamp advanced to at least 20261204-129', () => {
  const m = version.match(/20261204-(\d+)/);
  assert.ok(m && Number(m[1]) >= 129, 'stamp at or past 20261204-129');
});
