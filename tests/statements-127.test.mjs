// §127 (Scott, Dec 4, 2026): year-end vendor statements + payment
// reconciliation. Scott wants a statement every vendor can download
// from the portal or be sent, and "every date for 2026 should have
// a payment recorded to the account" — for ALL vendors.
// Pins:
//  - the standard rate table (server/statements.mjs): Trinity
//    regular $40 / inside $45 / outside $30; Lutz regular $60 flat /
//    inside $100 / outside $60 (Trinity regular outside follows the
//    §50 rule: no regular outdoor rate was ever set, so $30);
//  - Ashley's free-day rule: first attended date of each month $0;
//  - the branded statement PDF: %PDF, vendor business, the literal
//    "Invoice" payment type, the total, the footer;
//  - the three new api actions exist; the statement email attaches
//    the PDF; the directory card offers Email + Download to every
//    vendor (not just application vendors); the vendor portal has
//    its own download button;
//  - the version stamp moved to 20261204-127.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { statementRateCents, marketForLocation, markFreeDays, buildStatementPdfBase64, statementFileName, freeDayVendor, bommeLeeStatementRows } from '../server/statements.mjs';

const root = new URL('..', import.meta.url).pathname;
const read = f => readFile(join(root, f), 'utf8');

test('rate table: all cells (cents)', () => {
  assert.equal(statementRateCents({ market: 'trinity', space: 'indoor', regular: false }), 4500);
  assert.equal(statementRateCents({ market: 'trinity', space: 'outside', regular: false }), 3000);
  assert.equal(statementRateCents({ market: 'trinity', space: 'indoor', regular: true }), 4000);
  // §50: no regular outdoor rate at Trinity — standard outdoor stands.
  assert.equal(statementRateCents({ market: 'trinity', space: 'outside', regular: true }), 3000);
  assert.equal(statementRateCents({ market: 'lutz', space: 'indoor', regular: true }), 6000);
  assert.equal(statementRateCents({ market: 'lutz', space: 'outside', regular: true }), 6000);
  assert.equal(statementRateCents({ market: 'lutz', space: 'indoor', regular: false }), 10000);
  assert.equal(statementRateCents({ market: 'lutz', space: 'outside', regular: false }), 6000);
});

test('rate table: space aliases + unknown venue', () => {
  assert.equal(statementRateCents({ market: 'trinity', space: 'inside', regular: false }), 4500);
  assert.equal(statementRateCents({ market: 'trinity', space: 'hallway', regular: true }), 4000);
  assert.equal(statementRateCents({ market: 'elsewhere', space: 'indoor', regular: false }), null);
  assert.equal(marketForLocation('Hampton Inn Odessa Trinity'), 'trinity');
  assert.equal(marketForLocation('Hilton Garden Inn Tampa Suncoast Parkway'), 'lutz');
  assert.equal(marketForLocation('Some Other Venue'), null);
});

test('markFreeDays: first attended date of each month only', () => {
  const rows = [
    { date: '2026-01-31', amountCents: 4000 },
    { date: '2026-01-03', amountCents: 4000 },
    { date: '2026-02-07', amountCents: 4000 },
    { date: '2026-03-28', amountCents: 4000 },
    { date: '2026-03-14', amountCents: 4000 }
  ];
  const out = markFreeDays(rows);
  assert.deepEqual(out.map(r => [r.date, r.free, r.amountCents]), [
    ['2026-01-03', true, 0],
    ['2026-01-31', false, 4000],
    ['2026-02-07', true, 0],
    ['2026-03-14', true, 0],
    ['2026-03-28', false, 4000]
  ]);
  // Input rows are never mutated.
  assert.equal(rows[0].amountCents, 4000);
  assert.equal(rows[0].free, undefined);
});

test('free-day vendor: Ashley only', () => {
  assert.equal(freeDayVendor('saltylunaco@gmail.com'), true);
  assert.equal(freeDayVendor(' SaltyLunaCo@Gmail.com '), true);
  assert.equal(freeDayVendor('pelalem@msn.com'), false);
  assert.equal(freeDayVendor(''), false);
});

test('statement PDF: branded, Invoice column, total, footer', () => {
  const b64 = buildStatementPdfBase64({
    vendor: { business: "Pat's Potions", name: 'Pat Elalem', regular: true },
    rows: [
      { dateLabel: 'Saturday, September 19, 2026', amountCents: 4000 },
      { dateLabel: 'Saturday, November 28, 2026', amountCents: 34000 }
    ],
    year: 2026,
    totalCents: 38000
  });
  const pdf = Buffer.from(b64, 'base64').toString('latin1');
  assert.ok(pdf.startsWith('%PDF'), 'output is a PDF');
  assert.ok(pdf.includes('TRINITY CRAFTERS MARKET'), 'header band title');
  assert.ok(pdf.includes('YEAR-END VENDOR PAYMENT STATEMENT'), 'statement title');
  assert.ok(pdf.includes("Pat's Potions"), 'vendor business');
  assert.ok(pdf.includes('Regular Vendor'), 'regular type line');
  assert.ok(pdf.includes('Invoice'), 'payment type column reads Invoice');
  assert.ok(pdf.includes('$380.00'), 'total amount');
  assert.ok(pdf.includes('Thank you for being a valued vendor'), 'thank-you footer');
  assert.ok(pdf.includes('trinitycraftersmarket@gmail.com'), 'footer contact');
});

test('statement PDF: long statements paginate', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ dateLabel: 'Saturday, Market Day ' + (i + 1) + ', 2026', amountCents: 4500 }));
  const pdf = Buffer.from(buildStatementPdfBase64({ vendor: { business: 'Busy Vendor', name: 'Bee', regular: false }, rows, year: 2026 }), 'base64').toString('latin1');
  assert.ok(pdf.includes('/Count 2'), 'forty rows spill onto a second page');
  assert.ok(pdf.includes('$1,800.00'), 'total is summed when totalCents is omitted');
});

test('Bomme Lee: statement is exactly Scott\u2019s ruled set, $550 total', () => {
  const row = (date, location, amountCents) => ({ id: 'x', source: 'imported', event_id: 'e', date, dateLabel: date, location, space: 'inside', amountCents, flipped: false });
  // App rows: Sep 12 + Nov 28 exist; a Sep 26 row and a flipped
  // Dec 19 row are outside the ruled set; the early dates have no
  // app rows at all (they predate the app) and must be synthesized.
  const out = bommeLeeStatementRows([
    row('2026-09-12', 'Hampton Inn Odessa Trinity', 4500),
    row('2026-11-28', 'Hilton Garden Inn Lutz', 10000),
    row('2026-09-26', 'Hampton Inn Odessa Trinity', 4500),
    row('2026-12-19', 'Hampton Inn Odessa Trinity', 0),
  ]);
  assert.deepEqual(out.map(r => r.date), ['2026-03-14', '2026-04-18', '2026-05-09', '2026-06-06', '2026-07-11', '2026-08-15', '2026-09-12', '2026-11-28'],
    'exactly the eight ruled lines, date-sorted — no Sep 26, no Dec 19');
  assert.deepEqual(out.map(r => r.amountCents), [4500, 5000, 4500, 4500, 17500, 4500, 4500, 10000]);
  assert.equal(out.reduce((n, r) => n + r.amountCents, 0), 55000, 'total is $550.00');
  // July rows present in the app collapse into the one combined
  // $175 line, dated by the earliest July row.
  const withJuly = bommeLeeStatementRows([
    row('2026-07-12', 'Hilton Garden Inn Lutz', 10000),
    row('2026-07-18', 'Hampton Inn Odessa Trinity', 4500),
  ]);
  const july = withJuly.filter(r => r.date.startsWith('2026-07'));
  assert.equal(july.length, 1, 'one combined July line');
  assert.equal(july[0].amountCents, 17500);
  assert.equal(july[0].date, '2026-07-12');
  assert.equal(withJuly.reduce((n, r) => n + r.amountCents, 0), 55000, 'total stays $550.00 with July rows present');
});

test('statement filename', () => {
  assert.equal(statementFileName({ business: "Pat's Potions" }, 2026), 'Pat-s-Potions-2026-Statement.pdf');
  assert.equal(statementFileName({ name: 'Solo Name' }, 2026), 'Solo-Name-2026-Statement.pdf');
});

test('api: the three statement actions + email PDF attachment', async () => {
  const src = await read('netlify/functions/api.mjs');
  assert.match(src, /from '..\/..\/server\/statements\.mjs'/, 'api imports the statements module');
  assert.match(src, /action==='vendor-statement-data'/, 'statement-data action exists');
  assert.match(src, /action==='vendor-statement-pdf'/, 'statement-pdf action exists');
  assert.match(src, /action==='vendor-statement-backfill'/, 'statement-backfill action exists');
  const emailBlock = src.slice(src.indexOf("action==='vendor-statement-email'"), src.indexOf("action==='vendor-statement-email'") + 4000);
  assert.ok(emailBlock.includes('attachments'), 'the statement email attaches the branded PDF');
  assert.ok(emailBlock.includes('statementTarget'), 'the statement email resolves imported vendors too');
  assert.match(src, /bommeLeeStatementRows/, 'api uses the Bomme Lee ruled-set builder');
  // §130: the three per-action Bomme ifs became ONE finalize path —
  // finalizeStatementRows routes Bomme Lee through the ruled set
  // internally, and data/pdf/email all call it.
  assert.ok((src.match(/finalizeStatementRows\(vendor|finalizeStatementRows\(v,/g) || []).length >= 3, 'data, pdf and email all route through the finalize path');
  assert.match(src, /statementBommeLee\(vendor\.name,vendor\.business\)\?bommeStatementRows\(rows\)/, 'the finalize path routes Bomme Lee through the ruled set');
  assert.match(src, /if\(bomme&&r\.date\.startsWith\('2026-07'\)\)continue;/, 'the backfill never auto-records her July rows per-date');
  assert.match(src, /referenceChecks/, 'the backfill dry run carries the reference-checks section');
});

test('directory: statement buttons for every vendor', async () => {
  const src = await read('public/v2/js/vendors.js');
  assert.match(src, /data-act="statement-pdf"/, 'statement button exists');
  // §129: the button PRINTS (print dialogue) instead of downloading —
  // the label and the data call changed with it; the email button and
  // its source + id contract are unchanged.
  assert.match(src, /Print \$\{year\} statement/, 'print button is labelled with the year');
  assert.doesNotMatch(src, /v\.source === 'application' \? `<button class="btn small ghost" data-act="statement"/,
    'the email statement button is no longer application-only');
  assert.match(src, /api\('vendor-statement-email', \{ source: v\.source, id: v\.id, year \}\)/,
    'the email button passes source + id for imported vendors');
  assert.match(src, /api\('vendor-statement-data', \{ source: v\.source, id: v\.id, year \}\)/,
    'the print button passes source + id (§129)');
});

test('vendor portal: own statement print', async () => {
  const src = await read('public/v2/js/vendor.js');
  // §129: portal button prints via statement-data as self (was a
  // vendor-statement-pdf download in §127).
  assert.match(src, /Print my \$\{year\} statement/, 'portal button exists');
  assert.match(src, /api\('vendor-statement-data', \{ year \}\)/, 'portal button calls the data action as self');
});

test('version stamp: moved to at least 20261204-127', async () => {
  // §128 relaxed this from an exact pin (same fix the §126 pin got in
  // §127): an exact stamp pin breaks on every later bump.
  const v = await read('public/v2/js/version.js');
  const m = v.match(/VERSION = '20261204-(\d+)'/);
  assert.ok(m && Number(m[1]) >= 127, 'stamp at or past 20261204-127');
});
