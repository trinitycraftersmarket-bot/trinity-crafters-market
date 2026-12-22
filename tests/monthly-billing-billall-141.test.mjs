// §141 — Bill All: the one-tap monthly billing run (Scott, Dec 17,
// 2026). Billing six monthly vendors one at a time through the
// Monthly Billing screen was slow and tedious, so the v2 screen now
// carries a Bill All panel for the selected period: one row per
// vendor NOT yet billed (the §48 roster's billed rule — a live
// invoice for the period keeps a vendor out of the run, so add-bill's
// append behavior can never double-bill anyone), an editable amount
// prefilled from the stored monthly amount, and the covered market
// dates starting ticked from the vendor's bookings that month.
//
// One confirm sheet summarizes the whole run (count, total, every
// vendor + amount, the Seastide line) before anything sends. The run
// is sequential per vendor — add-bill, then stripe-send, §140
// semantics both — and one vendor's failure never stops the rest:
// the panel finishes with "Sent X of Y" and names each failure. A
// bill whose send fails stays a draft with its Send button. With
// Stripe off the same run creates drafts instead — never a dead end.
// Classic has no roster (§48 is v2-only), so Bill All is v2-only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');
const BILLING = read('public/v2/js/billing.js');
const CLASSIC = read('public/organizer-tools.js');
const { monthlyRoster, rosterPrefill } = await import(join(root, 'public/v2/js/roster.js'));

const panel = BILLING.slice(BILLING.indexOf('function drawBillAll()'), BILLING.indexOf('drawRoster();', BILLING.indexOf('function drawBillAll()')));
const run = BILLING.slice(BILLING.indexOf('async function runBillAll('), BILLING.indexOf('drawRoster();', BILLING.indexOf('async function runBillAll(')));

// ---------------------------------------------------------------- static pins
test('§141 v2: the Bill All panel is driven by the roster and lists only vendors not yet billed', () => {
  assert.ok(BILLING.includes('<div id="v2-billall-slot"></div>'), 'the panel has its own slot in the shell');
  assert.ok(panel.includes('monthlyRoster(vendors, invoices, period)'), 'the panel is driven by the §48 roster');
  assert.ok(panel.includes('roster.filter(r => !r.billed)'), 'only not-yet-billed vendors are in the run — a live invoice excludes a vendor, so nobody is double-billed');
  assert.ok(panel.includes('Bill All — '), 'the panel is titled for the selected period');
  assert.ok(panel.includes('All '), 'an all-billed period says so instead of offering a run');
  assert.ok(BILLING.includes("drawBillAll(); }"), 'the month filter redraws the panel with the roster');
});

test('§141 v2: each row prefills the stored monthly amount and starts covered dates from the vendor bookings', () => {
  assert.ok(BILLING.includes('amount: entry.hasAmount ? (entry.amountCents / 100).toFixed(2) : \'\''), 'the amount prefill is the rosterPrefill cents→dollars rule');
  assert.ok(BILLING.includes('const bookedEventIds = (email, period) => {'), 'the covered-dates derivation exists');
  const derive = BILLING.slice(BILLING.indexOf('const bookedEventIds'), BILLING.indexOf('const billAllRowState'));
  assert.ok(derive.includes('ctx.state.admin?.applications || []'), 'bookings come from the admin payload bookings join');
  assert.ok(derive.includes('cleanEmail(b.email) !== email'), 'bookings match the vendor by normalized email');
  assert.ok(derive.includes("String(b.date || '').slice(0, 7) !== period"), 'bookings are scoped to the selected period');
  assert.ok(derive.includes("['approved', 'held', 'paid'].includes"), 'only active bookings (the data.js ACTIVE_BOOKING set) pre-tick a date');
  assert.ok(panel.includes('data-ba-event'), 'every period event renders as a tickable date on the row');
  assert.ok(panel.includes("st.events.has(String(e.id)) ? 'checked' : ''"), 'booked dates start ticked, the rest unticked — mirroring the Add Bill form');
  assert.ok(panel.includes("data-ba-include ${st.include ? 'checked' : ''}"), 'the include box renders from row state');
  assert.ok(BILLING.includes('include: true,'), 'vendors start included in the run');
});

test('§141 v2: one confirm sheet summarizes the run — count, total, every vendor, the Seastide line', () => {
  const sheet = BILLING.slice(BILLING.indexOf('function billAllSheet('), BILLING.indexOf('async function runBillAll('));
  assert.ok(sheet.includes('rows.reduce((a, r) => a + r.amountCents, 0)'), 'the sheet totals the run');
  assert.ok(sheet.includes('Total: <strong>'), 'the total is shown before anything sends');
  assert.ok(sheet.includes('r.entry.name'), 'each vendor is listed by name');
  assert.ok(sheet.includes('usd(r.amountCents)'), 'each vendor amount is listed for a pre-send check');
  assert.ok(sheet.includes('the invoices and card charges will show Seastide'), 'the Seastide line is on the sheet');
  assert.ok(sheet.includes("miCall('add-bill'") === false, 'the sheet itself sends nothing — it only confirms');
  assert.ok(sheet.includes('runBillAll(rows, period, send, problems || [])'), 'confirm hands the prepared rows to the run');
});

test('§141 v2: the run is sequential — add-bill before stripe-send per vendor — with failure isolation', () => {
  const addIx = run.indexOf("miCall('add-bill', payload)");
  const sendIx = run.indexOf("miCall('stripe-send', { id: added?.invoice?.id })");
  assert.ok(addIx >= 0 && sendIx > addIx, 'add-bill runs before stripe-send, against the returned invoice id');
  assert.ok(run.includes('for (const r of rows)'), 'vendors are processed one at a time in a sequential loop');
  assert.ok(run.includes("outcome: 'sent'") && run.includes("outcome: 'draft'"), 'outcomes are collected per vendor');
  assert.ok(run.includes("outcome: 'unsent', error: e2.message"), 'a failed send is collected with its error, not thrown');
  assert.ok(run.includes("outcome: 'failed', error: e.message"), 'a failed add is collected with its error, not thrown');
  assert.ok(run.includes('applyInvoiceRow(added?.invoice)'), 'the added row is painted immediately (§139 pattern)');
  assert.ok(run.includes('applyInvoiceRow(sent?.invoice)'), 'the sent row is painted already-sent');
  assert.ok(run.includes("description: 'Monthly billing — ' + monthLabel(period)"), 'the charge description matches the single-bill roster default');
  assert.ok(run.includes('event_ids: r.eventIds'), 'the ticked covered dates ride along as event_ids');
});

test('§141 v2: the run ends refreshed in place, with a Sent X of Y report naming every failure', () => {
  assert.ok(run.includes('await load({ soft: true });'), 'the run closes with the full reload — roster counts and cards refresh without a manual refresh (§142: the backstop reload is SOFT, so its failure cannot replace the run report with the hard error card)');
  const tail = run.slice(run.indexOf('await load({ soft: true });'));
  assert.ok(tail.includes('billAllReport = { period, results, send, refreshFailed: !refreshed };'), 'the report is stashed before the redraw so it survives it — refresh outcome included (§142)');
  assert.ok(tail.includes('drawBillAll();'), 'the panel repaints with the report');
  assert.ok(tail.includes("'Bill All: sent ' + sentCount + ' of ' + results.length + ' bills.'"), 'the toast carries the Sent X of Y count');
  const report = BILLING.slice(BILLING.indexOf('function billAllReportHtml('), BILLING.indexOf('function drawBillAll()'));
  assert.ok(report.includes('Sent ${sent} of ${results.length}'), 'the panel report leads with Sent X of Y');
  assert.ok(report.includes("didn't send: ${esc(r.error)}"), 'a failed send is named with its error');
  assert.ok(report.includes('not billed: ${esc(r.error)}'), 'a failed add is named with its error');
});

test('§141 v2: Stripe off turns the run into create-drafts — never a dead end; amount-less rows are named, not sent', () => {
  assert.ok(panel.includes("stripeOn() ? 'Create & Send All' : 'Create All as Drafts'"), 'the run button degrades to drafts when Stripe is off');
  const sheet = BILLING.slice(BILLING.indexOf('function billAllSheet('), BILLING.indexOf('async function runBillAll('));
  assert.ok(sheet.includes("send ? 'Create & Send All' : 'Create All as Drafts'"), 'the confirm button degrades the same way');
  assert.ok(sheet.includes('Stripe is not connected yet, so these bills will be saved as drafts'), 'the sheet explains the draft run');
  assert.ok(run.includes("if (!send) { results.push({ name: r.entry.name, outcome: 'draft' }); continue; }"), 'a draft run never calls stripe-send');
  assert.ok(panel.includes("problems.push({ name: entry.name, outcome: 'failed', error: 'No amount entered.' })"), 'a ticked row with no amount is collected as a named failure before the sheet');
  assert.ok(panel.includes("ctx.toast('No vendors are ticked for this run.', true)"), 'an empty run says so instead of opening an empty sheet');
});

test('§141 classic: no roster exists in the classic panel, so Bill All is v2-only', () => {
  assert.ok(!CLASSIC.includes('monthlyRoster'), 'the classic panel has no §48 roster to drive a run');
  assert.ok(!CLASSIC.includes('Bill All'), 'no Bill All UI was bolted onto the classic panel');
});

test('§141: v2 cache stamp is 20261222-150', () => {
  assert.ok(BILLING.includes('?v=20261222-150'), 'billing.js imports carry the §141 stamp');
  assert.ok(read('public/v2/js/version.js').includes("VERSION = '20261222-150'"), 'version.js carries the §141 stamp');
});

// ------------------------------------------------------------- behavioral
// The roster rules the run list stands on, exercised through the
// real roster.js module (pure, importable): billed exclusion is what
// keeps add-bill's append behavior from ever double-billing.
const V = (email, extra = {}) => ({ email, name: email.split('@')[0], business: '', regular_vendor: true, monthly_billing_amount: 4000, ...extra });
const INV = (email, period, status = 'draft') => ({ vendor_email: email, billing_period: period, status });

test('§141 (behavioral): the run list excludes exactly the vendors with a live invoice for the period', () => {
  const vendors = [V('a@test'), V('b@test'), V('c@test'), V('d@test'), V('e@test', { regular_vendor: false })];
  const invoices = [
    INV('a@test', '2027-01', 'draft'),        // billed (live draft)
    INV('b@test', '2027-01', 'cancelled'),    // NOT billed — the cancelled row resurrects on add-bill (§140)
    INV('c@test', '2026-12', 'emailed')       // billed for another period only
    // d@test: no invoice at all
  ];
  const roster = monthlyRoster(vendors, invoices, '2027-01');
  const runList = roster.filter(r => !r.billed).map(r => r.email);
  assert.deepEqual(runList, ['b@test', 'c@test', 'd@test'], 'live-invoice vendor out; cancelled, other-period and never-billed vendors in; non-regulars never appear');
});

test('§141 v2: a failed or stalled load lands on an error card with Retry — never an endless spinner', () => {
  assert.ok(BILLING.includes('function showLoadError') || BILLING.includes('const showLoadError'), 'the error card renderer exists');
  const errCard = BILLING.slice(BILLING.indexOf('const showLoadError'), BILLING.indexOf('const load = async'));
  assert.ok(errCard.includes("Invoices couldn't load"), 'the card says what happened');
  assert.ok(errCard.includes('check your connection and try again.'), 'the card says what to do');
  assert.ok(errCard.includes('id="v2-bill-retry"'), 'the card carries a Retry button');
  assert.ok(errCard.includes('>Retry</button>'), 'the button is labelled Retry');
  assert.ok(errCard.includes('load();'), 'Retry re-invokes load() — recovery rebuilds shell, roster, list and Bill All panel');
  const loadFn = BILLING.slice(BILLING.indexOf('const load = async'), BILLING.indexOf('const mutate'));
  assert.ok(loadFn.includes('try {') && loadFn.includes('catch (e)'), 'load() itself is wrapped — every caller (first load, mutate backstop, Retry) gets the error path');
  assert.ok(loadFn.includes('showLoadError(lastErr);'), 'a rejected load renders the error card — §142: with the real error, not blind');
  assert.ok(loadFn.includes('vendorList()'), 'load() fetches vendors through the timed wrapper');
  assert.ok(!BILLING.includes("Monthly Billing couldn't load."), 'the old one-shot catch with no way out is gone');
});

test('§141 v2: billing fetches carry a 20s AbortController timeout, scoped to this screen', () => {
  assert.ok(BILLING.includes('const FETCH_TIMEOUT_MS = 20000;'), 'the deadline is 20 seconds');
  const mi = BILLING.slice(BILLING.indexOf('async function miCall'), BILLING.indexOf('async function vendorList'));
  assert.ok(mi.includes('new AbortController()'), 'miCall aborts via AbortController');
  assert.ok(mi.includes('signal: ctl.signal'), 'the signal rides the fetch');
  assert.ok(mi.includes("e.name === 'AbortError'"), 'an abort becomes a clear timeout error, not a raw DOMException');
  const vl = BILLING.slice(BILLING.indexOf('async function vendorList'), BILLING.indexOf('const printUrl'));
  assert.ok(vl.includes('Promise.race') && vl.includes("api('vendor-list')"), 'vendor-list races the same deadline (the shared api() helper is untouched)');
  assert.ok(vl.includes('return [];'), 'vendor-list failures degrade to empty (§142: timeouts too — vendorList never rejects; the vendor data only feeds the picker/prefill, so it can no longer kill the screen)');
});

test('§141: GoDaddy Invoice is removed from new-payment method options; GoDaddy Payments stays', () => {
  const pay = BILLING.slice(BILLING.indexOf('const PAY_METHODS'), BILLING.indexOf('];', BILLING.indexOf('const PAY_METHODS')));
  assert.ok(!pay.includes("'GoDaddy Invoice'"), 'the record-payment method list no longer offers GoDaddy Invoice');
  assert.ok(pay.includes("'GoDaddy Payments'"), 'GoDaddy Payments (the in-person terminal) stays');
  assert.ok(pay.includes("'Stripe'") && pay.includes("'Cash'"), 'the other methods are untouched');
  assert.ok(!BILLING.includes("['Cash', 'Credit Card', 'GoDaddy Invoice']"), 'the v2 card select no longer hardcodes GoDaddy Invoice');
  const INVOICES = read('public/v2/js/invoices.js');
  const miSheet = INVOICES.slice(INVOICES.indexOf('function monthlyPaySheet'), INVOICES.indexOf("querySelector('#v2-inv-mi-pay-form')"));
  assert.ok(!miSheet.includes('GoDaddy Invoice'), 'the Invoice Center monthly payment sheet no longer offers GoDaddy Invoice');
  assert.ok(miSheet.includes('<option>GoDaddy Payments</option>'), 'its GoDaddy Payments option stays');
  assert.ok(!CLASSIC.includes("['Cash','Credit Card','GoDaddy Invoice']"), 'the classic card select no longer hardcodes GoDaddy Invoice');
});

test('§141 (behavioral): a stored legacy method still displays on its own record — v2 and classic option builders', () => {
  // Execute the exact option-building lines shipped in billing.js.
  const lines = BILLING.split('\n').filter(l => l.includes('const methodOpts') || l.includes('methodOpts.push'));
  assert.equal(lines.length, 2, 'the v2 option builder is the two shipped lines');
  const buildV2 = new Function('curMethod', lines.join('\n') + '; return methodOpts;');
  assert.deepEqual(buildV2(''), ['Cash', 'Credit Card'], 'a fresh record offers only the live methods');
  assert.deepEqual(buildV2('Cash'), ['Cash', 'Credit Card'], 'a stored live method adds nothing');
  assert.deepEqual(buildV2('GoDaddy Invoice'), ['Cash', 'Credit Card', 'GoDaddy Invoice'], 'a stored GoDaddy Invoice survives as an option for that record only — never blanked, never silently rewritten on save');
  // Execute the exact option expression shipped in organizer-tools.js.
  const expr = CLASSIC.match(/\[\.\.\.new Set\(\['Cash','Credit Card',i\.payment_method\]\.filter\(Boolean\)\)\]/);
  assert.ok(expr, 'the classic option builder is the shipped Set expression');
  const buildClassic = new Function('i', 'return ' + expr[0] + ';');
  assert.deepEqual(buildClassic({ payment_method: '' }), ['Cash', 'Credit Card']);
  assert.deepEqual(buildClassic({ payment_method: 'Credit Card' }), ['Cash', 'Credit Card']);
  assert.deepEqual(buildClassic({ payment_method: 'GoDaddy Invoice' }), ['Cash', 'Credit Card', 'GoDaddy Invoice'], 'classic historical display is preserved the same way');
  // Ledger rows render the method as plain text in both apps, so a
  // historical 'GoDaddy Invoice' payment prints verbatim regardless.
  assert.ok(BILLING.includes("esc(p.payment_method || '')"), 'v2 payment rows print the stored method as text');
});

test('§141 (behavioral): run amounts prefill from the stored monthly amount, blank when none is set', () => {
  const [withAmt] = monthlyRoster([V('a@test')], [], '2027-01');
  assert.equal(rosterPrefill(withAmt, '2027-01').amount, '40.00', 'stored cents become the dollar prefill');
  const [noAmt] = monthlyRoster([V('b@test', { monthly_billing_amount: 0 })], [], '2027-01');
  assert.equal(noAmt.hasAmount, false);
  assert.equal(rosterPrefill(noAmt, '2027-01').amount, '', 'no stored amount leaves the row blank for the organizer — the run then names it instead of sending $0');
});
