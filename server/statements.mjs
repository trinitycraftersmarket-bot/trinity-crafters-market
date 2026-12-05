// server/statements.mjs — year-end vendor statements + payment
// reconciliation math (§127, Scott, Dec 4, 2026).
//
// Scott, Dec 4: "I will need an end of year statement for vendors to
// download on the portal and or send to them" and "Every date for
// 2026 should have a payment recorded to the account" — "We are
// reconciliation for everyone." This module owns the PURE pieces of
// that work so they unit-test without a database:
//
//   statementRateCents  — the standard rate for one paid date.
//   marketForLocation   — venue name -> 'trinity' | 'lutz' | null.
//   markFreeDays        — Ashley's free-day rule (first attended
//                         date in each calendar month prices at $0).
//   buildStatementPdfBase64 — the branded statement PDF in Scott's
//                         design (navy/teal, Payment Type column
//                         reads "Invoice" on every row).
//   statementEmailKey / freeDayVendor — identity helpers.
//
// The database work (gathering a vendor's paid rows, the backfill
// writes) lives in netlify/functions/api.mjs next to the other
// vendor actions; it calls these helpers for every number it writes,
// so the statement a vendor downloads and the reconciliation that
// filled their account can never disagree about a rate.
//
// Rate card (Scott, Dec 4, 2026; cents):
//   Trinity (Hampton Inn):  regular $40 · standard inside $45 ·
//                           standard outside $30.
//   Lutz (Hilton Garden Inn): regular $60 (any space) ·
//                           standard inside $100 · standard outside $60.
// Trinity regular OUTSIDE follows the §50 rule already shipped in
// server/pricing.mjs: Scott never set a regular outdoor rate, so a
// regular vendor outdoors pays the standard outdoor price ($30).
// Lutz regular is flat $60 regardless of space (Scott, Dec 4).

// Same normalization as server/pricing.mjs pricingEmailKey (kept
// local so this module stays import-free for unit tests).
export const statementEmailKey = e => String(e || '').trim().toLowerCase().replace(/[,\s]+$/, '');

// Vendors whose first attended date each month is free (§127:
// Ashley / Salty Luna, saltylunaco@gmail.com — Scott, Dec 4, 2026:
// "Ashley (gets 1 free day per month)").
const FREE_DAY_EMAILS = new Set(['saltylunaco@gmail.com']);
export const freeDayVendor = email => FREE_DAY_EMAILS.has(statementEmailKey(email));

// Venue match (Scott's rule): a location name containing 'Hampton'
// is Trinity; containing 'Hilton' is Lutz. Anything else has no
// standard rate — the backfill reports it as still missing rather
// than guessing a price.
export function marketForLocation(locationName) {
  const s = String(locationName || '').toLowerCase();
  if (s.includes('hampton')) return 'trinity';
  if (s.includes('hilton')) return 'lutz';
  return null;
}

const insideSpace = space => {
  const s = String(space || '').toLowerCase();
  return s.startsWith('in') || s === 'hallway';
};

// The standard rate (cents) for one paid date.
export function statementRateCents({ market, space, regular } = {}) {
  const inside = insideSpace(space);
  if (market === 'lutz') {
    if (regular) return 6000;
    return inside ? 10000 : 6000;
  }
  if (market === 'trinity') {
    if (regular && inside) return 4000;
    return inside ? 4500 : 3000;
  }
  return null;
}

// Ashley's free-day rule as a generic helper: given ONE vendor's
// paid rows (each carrying a `date` — 'YYYY-MM-DD' or a Date — and
// an `amountCents`), return copies sorted by date with the first
// row of each calendar month flagged {free:true, amountCents:0};
// every other row is flagged {free:false} with its amount kept.
// The input rows are never mutated.
export function markFreeDays(rows) {
  const sorted = [...(rows || [])].sort((a, b) => rowDateKey(a).localeCompare(rowDateKey(b)));
  const seenMonths = new Set();
  return sorted.map(row => {
    const month = rowDateKey(row).slice(0, 7);
    if (month && !seenMonths.has(month)) {
      seenMonths.add(month);
      return { ...row, free: true, amountCents: 0 };
    }
    return { ...row, free: false };
  });
}

function rowDateKey(row) {
  const d = row?.date;
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  const s = String(d ?? '');
  const m = s.match(/\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : s;
}

// §127 (Scott, Dec 4, 2026 — final ruling 8:27 PM): Bomme Lee's
// statement set is EXACTLY these lines, $550.00 total: Trinity
// Mar 14, May 9, Jun 6, Aug 15 and Sep 12 at $45 (Inside — found
// store orders paid via Stripe; one order subtotal reads
// $225.00 = 5 x $45), Apr 18 Spring Back to Our Roots Holistic
// Event $50, July Lutz $175 (her Trinity date + the Lutz
// Christmas-in-July weekend combined — she paid for both Lutz
// events), Nov 28 Lutz $100. App rows on the ruled dates are used
// where they exist; lines the app has no row for are synthesized
// at Scott's figures (her early dates predate the app's records).
// Every other app row is excluded here — the backfill dry run
// lists those as exceptions for Scott. She is NOT on Dec 19,
// there is no per-month fill for her, and the two cropped $45
// order lines in Scott's screenshots are NOT additional dates.
// Input/output rows are the normalized statement rows
// ({date:'YYYY-MM-DD', dateLabel, location, space, amountCents}).
export function bommeLeeStatementRows(rows) {
  const src = rows || [];
  const day = r => rowDateKey(r);
  const out = [];
  for (const d of ['2026-03-14', '2026-05-09', '2026-06-06', '2026-08-15', '2026-09-12']) {
    const r = src.find(x => day(x) === d && marketForLocation(x.location) === 'trinity');
    out.push(r ? { ...r, amountCents: 4500 } : { id: null, source: 'scott-ruled', event_id: null, date: d, dateLabel: d, location: 'Hampton Inn Odessa Trinity', space: 'inside', amountCents: 4500, flipped: false });
  }
  const hol = src.find(x => day(x) === '2026-04-18');
  out.push(hol ? { ...hol, amountCents: 5000 } : { id: null, source: 'scott-ruled', event_id: null, date: '2026-04-18', dateLabel: '2026-04-18', location: 'Hampton Inn Odessa Trinity', space: 'inside', amountCents: 5000, flipped: false });
  const july = src.filter(x => day(x).startsWith('2026-07')).sort((a, b) => day(a).localeCompare(day(b)));
  out.push({ id: july.length ? july[0].id : null, source: 'scott-ruled', event_id: july.length ? july[0].event_id : null, date: july.length ? day(july[0]) : '2026-07-11', dateLabel: july.length ? july[0].dateLabel : '2026-07-11', location: 'Hilton Garden Inn Lutz', space: 'inside', amountCents: 17500, flipped: false });
  const nov = src.find(x => day(x) === '2026-11-28');
  out.push(nov ? { ...nov, amountCents: 10000 } : { id: null, source: 'scott-ruled', event_id: null, date: '2026-11-28', dateLabel: '2026-11-28', location: 'Hilton Garden Inn Lutz', space: 'inside', amountCents: 10000, flipped: false });
  return out.sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

// §130 (Scott, Dec 4, 2026, 9:00 PM): the flagged regulars are
// recorded for EVERY 2026 market date — Scott's standing direction
// ("record the regular vendors plus Bomme Lee for ALL the dates in
// 2026"). The app's own records start Sep 19, 2026, so the earlier
// dates are synthesized here at the regular rate (Trinity $40,
// Lutz $60), the same scott-ruled mechanism as Bomme Lee's lines:
// app rows always win (recorded amounts are never touched) and a
// synthesized line fills only a date the app has no row for.
// Scott's exceptions:
//  - Tanya Stead (Simply Shanka): NOT August, NOT September, and
//    she missed one October date — Oct 10 attended, Oct 24 not.
//  - Sep 19 was the Holistic Event, not a market: only Pat,
//    Ashley and Michelle attended — a $40 line for those three.
//  - Ashley's free day: exactly one per month. Where the recorded
//    ledger already placed the month's free day (Sep 26 in the
//    app-era recording), that placement stands; otherwise the
//    month's first synthesized date is her free day ($0).
// Lutz Jul 11 stands for the whole Christmas-in-July weekend
// (Jul 11-12): one fee per vendor for the weekend.
export const MARKET_DATES_2026 = {
  trinity: ['2026-01-03', '2026-01-17', '2026-01-31', '2026-02-07', '2026-02-28', '2026-03-14', '2026-03-28', '2026-04-11', '2026-04-25', '2026-05-09', '2026-05-23', '2026-06-06', '2026-06-20', '2026-07-18', '2026-08-01', '2026-08-15', '2026-08-29', '2026-09-12', '2026-09-26', '2026-10-10', '2026-10-24', '2026-11-07', '2026-11-21', '2026-12-05', '2026-12-19'],
  lutz: ['2026-07-11', '2026-11-28'],
};
const TANYA_SKIP_2026 = new Set(['2026-08-01', '2026-08-15', '2026-08-29', '2026-09-12', '2026-09-26', '2026-10-24']);
const HOLISTIC_2026_0919 = '2026-09-19';

export function regularYearRows2026(rows, vendor) {
  if (!vendor || vendor.regular !== true) return rows;
  const day = r => rowDateKey(r);
  const who = String(vendor.business || '') + ' ' + String(vendor.name || '') + ' ' + String(vendor.email || '');
  const isTanya = /shanka/i.test(who) || /\btan(y|j)a\b/i.test(who);
  // §131 (Scott, Dec 4, 2026): Tanya's skip dates come OFF her
  // statement entirely — she has an app row on Sep 26 with a
  // recorded payment, but Scott ruled she was not at the market
  // in August or September, so those rows are filtered, not just
  // never synthesized. (Verified live Dec 4, 9:07 PM: her first
  // §130 statement showed Sep 26 at $40.)
  const src = isTanya ? (rows || []).filter(r => !TANYA_SKIP_2026.has(day(r))) : (rows || []);
  const have = new Set(src.map(r => day(r) + '|' + (marketForLocation(r.location) || '')));
  const out = [...src];
  const synth = (date, location, amountCents) => ({ id: null, source: 'scott-ruled', event_id: null, date, dateLabel: date, location, space: 'inside', amountCents, flipped: false });
  for (const d of MARKET_DATES_2026.trinity) {
    if (isTanya && TANYA_SKIP_2026.has(d)) continue;
    if (have.has(d + '|trinity')) continue;
    out.push(synth(d, 'Hampton Inn Odessa Trinity', 4000));
  }
  for (const d of MARKET_DATES_2026.lutz) {
    if (have.has(d + '|lutz')) continue;
    out.push(synth(d, 'Hilton Garden Inn Lutz', 6000));
  }
  // Sep 19 Holistic — the trio only (Pat, Ashley, Michelle).
  const trio = freeDayVendor(vendor.email) || /pat'?s potions|\bpat\b/i.test(who) || /verde|michelle|meunier/i.test(who);
  if (trio && !src.some(r => day(r) === HOLISTIC_2026_0919)) {
    out.push(synth(HOLISTIC_2026_0919, 'Trinity Yoga Wellness Center', 4000));
  }
  // Ashley: one free day per month across the whole year. A month
  // whose recorded rows already carry a $0 row keeps that free day;
  // in every other month her first synthesized date is free.
  if (freeDayVendor(vendor.email)) {
    const monthsWithFree = new Set(src.filter(r => Number(r.amountCents) === 0).map(r => day(r).slice(0, 7)));
    const seen = new Set();
    const synthSorted = out.filter(r => r.source === 'scott-ruled').sort((a, b) => day(a).localeCompare(day(b)));
    for (const r of synthSorted) {
      const m = day(r).slice(0, 7);
      if (monthsWithFree.has(m) || seen.has(m)) continue;
      seen.add(m);
      r.amountCents = 0;
      r.free = true;
    }
  }
  return out.sort((a, b) => day(a).localeCompare(day(b)));
}

// --- Branded statement PDF -------------------------------------------
// Hand-rolled PDF in the same manual-stream style as api.mjs
// buildFloorPlanPdfBase64 (no PDF library anywhere in this repo).
// pdfAscii is duplicated from api.mjs so this module stays
// import-free; the two copies must stay identical in behavior.

const pdfAscii = s => String(s ?? '').normalize('NFKD').replace(/[\u2018\u2019]/g, "'").replace(/[\u2013\u2014]/g, '-').replace(/[^\x20-\x7E]/g, '').replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
// (character classes above use the same smart-quote / dash ranges as
// api.mjs pdfAscii: \u2018\u2019 and \u2013\u2014)

const moneyText = cents => '$' + (Number(cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const NAVY = '0.106 0.227 0.361';   // ~#1B3A5C
const TEAL = '0.043 0.463 0.541';   // ~#0B768A
const SHADE = '0.929 0.957 0.969';  // pale blue-grey row shading
const WHITE = '1 1 1';
const BLACK = '0 0 0';

// buildStatementPdfBase64({vendor:{business,name,regular},
//   rows:[{dateLabel, amountCents}], year, totalCents}) -> base64.
// Payment Type reads "Invoice" on every row and Notes stays blank —
// Scott's design (Dec 4, 2026), not the row's stored payment method.
export function buildStatementPdfBase64({ vendor = {}, rows = [], year, totalCents } = {}) {
  const total = totalCents != null ? Number(totalCents) : rows.reduce((n, r) => n + Number(r.amountCents || 0), 0);
  const totalText = moneyText(total);
  const pages = [];
  let cmd = [];
  const text = (x, y, size, value, bold = false, color = BLACK) => cmd.push(`${color} rg BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x.toFixed(1)} ${y.toFixed(1)} Td (${pdfAscii(value)}) Tj ET`);
  const textR = (right, y, size, value, bold = false, color = BLACK) => text(right - pdfAscii(value).length * size * 0.55, y, size, value, bold, color);
  const rect = (x, y, w, h, fill) => cmd.push(`${fill} rg ${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re f`);
  const newPage = () => { pages.push(cmd); cmd = []; };

  // Page 1 header: navy band + teal rule, market name and title.
  rect(0, 712, 612, 80, NAVY);
  rect(0, 704, 612, 8, TEAL);
  text(42, 756, 17, 'TRINITY CRAFTERS MARKET', true, WHITE);
  text(42, 734, 11.5, 'YEAR-END VENDOR PAYMENT STATEMENT - ' + year, false, WHITE);
  // Vendor identity block.
  text(42, 672, 12, 'Vendor: ' + (vendor.business || vendor.name || 'Vendor'), true);
  text(42, 654, 11, 'Contact: ' + (vendor.name || ''));
  text(42, 636, 11, 'Type: ' + (vendor.regular ? 'Regular Vendor' : 'Vendor'));
  // Total box (navy, right side).
  rect(330, 620, 240, 60, NAVY);
  text(346, 658, 9.5, 'Total Recorded Paid Bookings', false, WHITE);
  text(346, 634, 16, totalText, true, WHITE);

  const tableHeader = y => {
    rect(42, y, 528, 22, NAVY);
    text(50, y + 7, 10, 'Date', true, WHITE);
    text(300, y + 7, 10, 'Payment Type', true, WHITE);
    text(404, y + 7, 10, 'Notes', true, WHITE);
    textR(562, y + 7, 10, 'Amount', true, WHITE);
  };
  const contHeader = () => {
    rect(0, 756, 612, 36, NAVY);
    text(42, 770, 11, 'TRINITY CRAFTERS MARKET - ' + year + ' STATEMENT (CONTINUED)', true, WHITE);
    tableHeader(724);
    return 724 - 18 - 6;
  };

  tableHeader(560);
  let y = 560 - 18 - 6;
  rows.forEach((r, i) => {
    if (y < 110) { newPage(); y = contHeader(); }
    if (i % 2 === 0) rect(42, y - 4, 528, 18, SHADE);
    text(50, y, 10, r.dateLabel || '');
    text(300, y, 10, 'Invoice');
    textR(562, y, 10, moneyText(r.amountCents));
    y -= 18;
  });
  if (!rows.length) { text(50, y, 10, 'No paid market dates recorded for ' + year + '.'); y -= 18; }

  // Total line, then the footer block on the final page.
  if (y < 96) { newPage(); y = contHeader(); }
  text(42, y - 8, 12, 'Total Recorded Paid Bookings: ' + totalText, true);
  text(42, 64, 10.5, 'Thank you for being a valued vendor at the Trinity Crafters Market.');
  text(42, 46, 10, 'Trinity Crafters Market', true);
  text(42, 32, 10, 'trinitycraftersmarket@gmail.com');
  newPage();

  // Assemble: 1 Catalog, 2 Pages, 3/4 fonts, then Page+Contents
  // object pairs per page (same xref style as buildFloorPlanPdfBase64).
  const pageObjNums = pages.map((_, i) => 5 + i * 2);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageObjNums.map(n => n + ' 0 R').join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>'
  ];
  pages.forEach((pageCmd, i) => {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageObjNums[i] + 1} 0 R >>`);
    const stream = pageCmd.join('\n');
    objects.push(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
  });
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((o, i) => { offsets[i + 1] = Buffer.byteLength(pdf, 'latin1'); pdf += (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  pdf += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
  return Buffer.from(pdf, 'latin1').toString('base64');
}

// Statement PDF download filename (mirrors floorFileName's style).
export function statementFileName(vendor, year) {
  const base = String(vendor?.business || vendor?.name || 'Vendor').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '');
  return (base || 'Vendor') + '-' + year + '-Statement.pdf';
}
