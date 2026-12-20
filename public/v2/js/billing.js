// Monthly Billing: vendor monthly invoices — add bills, track balances,
// edit charges, send Stripe invoices, print and email. Native v2
// port of the classic Monthly Billing panel (organizer-tools): same
// monthly-invoices function, same actions (list / add-bill / update /
// cancel / delete / edit-item / delete-item / email / stripe-send / print /
// exempt-late-fee / void-late-fee (§144)), same due math
// (amount − discount + late fee; cancelled invoices are due $0). The
// classic filters only show/hide invoice cards — here they re-render
// just the list, so the Add Bill form is never disturbed.
// §49 adds partial payments: record-payment / delete-payment /
// email-receipt against the shared vendor_payments ledger. Due is the
// BALANCE (total − paid_total, which the list attaches per invoice); a
// partially covered invoice carries the stored status 'partial'.
import { api, esc, getToken, nice } from './api.js?v=20261220-149';
import { monthlyRoster, rosterPrefill, cleanEmail } from './roster.js?v=20261220-149';

const usd = n => '$' + (Number(n || 0) / 100).toFixed(2);
const DISCOUNT_REASONS = ['Barter', 'Free day', 'Credit applied', 'Rate adjustment', 'Tumbler credit', 'Other'];
const monthLabel = m => new Date(m + '-01T12:00:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
const dueOf = i => i.status === 'cancelled' ? 0 : Math.max(0, Number(i.amount || 0) - Number(i.discount || 0) + Number(i.late_fee || 0) - Number(i.paid_total || 0));
// §144 (Scott, Dec 17, 2026) — the bill card's plain-language
// late-fee state, shown right under the Late fee ($) field: none yet
// (with the rule) / applied $10 on <date> / exempted / waived /
// voided. A fee with no applied stamp was set by hand in the field
// above; the automation never stomps a hand-set fee.
const lateFeeNote = i => {
  const d = v => v ? new Date(v).toLocaleDateString('en-US', { timeZone: 'America/New_York' }) : '';
  if (i.late_fee_exempt_at) return `<p class="note"><strong>Late fee:</strong> Exempt — Scott approved an extension on ${esc(d(i.late_fee_exempt_at))}; no automatic late fee will be charged on this bill.${Number(i.late_fee || 0) ? ' A fee set by hand in the field above still applies.' : ''}</p>`;
  if (Number(i.late_fee || 0) > 0) return `<p class="note"><strong>Late fee:</strong> ${usd(i.late_fee)} applied${i.late_fee_applied_at ? ' on ' + esc(d(i.late_fee_applied_at)) : ' (set by hand)'}. “Void late fee” below removes it as an error; “Exempt late fee” forgives it as an approved extension.</p>`;
  if (i.late_fee_voided_at) return `<p class="note"><strong>Late fee:</strong> Voided on ${esc(d(i.late_fee_voided_at))} — removed as an error; it will not be re-applied.</p>`;
  if (i.late_fee_waived_at) return `<p class="note"><strong>Late fee:</strong> Waived — the automatic $10 fee will not be re-applied to this invoice. Set a fee above to charge one manually.</p>`;
  if (i.status !== 'paid' && i.status !== 'cancelled') return `<p class="note"><strong>Late fee:</strong> None yet — a $10 fee is added automatically on the 4th if a balance is still owed.</p>`;
  return '';
};
// §141: 'GoDaddy Invoice' is gone from the new-payment methods —
// GoDaddy invoicing was retired in §137. 'GoDaddy Payments' (the
// in-person terminal) stays. Historical payments recorded as
// 'GoDaddy Invoice' still render as text in the payments list.
const PAY_METHODS = ['Cash', 'Credit Card', 'Stripe', 'GoDaddy Payments', 'PayPal', 'Check', 'Other'];

// Transport for the monthly-invoices function, exactly the classic calls:
// GET (no action) lists; POSTs carry ?action= with a JSON body.
// §141: every fetch on this screen carries a 20-second timeout — a
// stalled request must fail into load()'s error card, never spin on
// "Loading invoices…" forever (Scott's phone, Dec 17, 2026, while the
// server was verified healthy). Scoped to this screen's own
// transport: miCall aborts via AbortController; the shared api()
// helper takes no signal, so vendor-list races the same deadline.
// §142: vendorList NEVER rejects — not even on timeout. The vendor
// data only feeds the Add Bill picker and the roster/Bill All
// prefill amounts; §141 let a vendor-list timeout kill the whole
// screen even when the invoices themselves loaded fine. Now any
// vendor-list failure degrades to an empty list and load() patches
// the real data in when (if) it lands. The timeout stays 20s: the
// Dec 17 failures were server-side stalls (the monthly-invoices GET
// ran an ALTER TABLE on every request — fixed server-side in §142),
// not a steady slow query, so a longer wait would only make Scott
// stare at a spinner longer before the same failure.
const FETCH_TIMEOUT_MS = 20000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const timeoutError = () => { const e = Error('That took too long — check your connection and try again.'); e.timedOut = true; return e; };
async function miCall(action, body) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  let r;
  try {
    r = await fetch('/.netlify/functions/monthly-invoices' + (action ? '?action=' + encodeURIComponent(action) : ''), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + getToken(), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctl.signal
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw timeoutError();
    throw e;
  } finally { clearTimeout(timer); }
  const v = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(v.error || 'Invoice request failed.');
  return v;
}
async function vendorList() {
  let timer;
  try {
    return await Promise.race([
      api('vendor-list'),
      new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError()), FETCH_TIMEOUT_MS); })
    ]);
  } catch { return []; } finally { clearTimeout(timer); }
}
const printUrl = id => '/.netlify/functions/monthly-invoices?action=print&id=' + encodeURIComponent(id) + '&token=' + encodeURIComponent(id);

let view = { month: null, status: '', q: '' };

export function renderBilling(ctx, root) {
  root.innerHTML = `
    <p class="eyebrow">Money</p>
    <h2 class="display">Monthly Billing</h2>
    <p class="lede">Add vendor charges, track outstanding balances, and print or email invoices.</p>
    <div id="v2-bill-slot"><div class="card empty-card">Loading invoices…</div></div>`;

  const slot = root.querySelector('#v2-bill-slot');
  let invoices = [], vendors = [];
  const drafts = new Map(); // unsaved per-card field edits, kept across list re-renders
  const events = ctx.state.admin?.events || [];
  const selectedEvents = new Set();
  const currentMonth = new Date().toISOString().slice(0, 7);

  const stripeOn = () => !!(ctx.state.admin && ctx.state.admin.integrations && ctx.state.admin.integrations.stripe);
  // §139: every status-changing action (cancel / update / record-payment
  // / stripe-send / …) returns the fresh invoice row, but mutate() used
  // to throw that response away and rely on the full reload below to
  // reflect the change — when the reload returned pre-commit data or
  // was superseded, the mounted card kept its old status until a manual
  // refresh (Scott, Dec 17, 2026: Verde's cancelled bill only showed
  // CANCELLED after refreshing). Now the returned row is patched into
  // the local list and the cards re-render at once; load() remains the
  // backstop, and its sequence stamp keeps a slower earlier load from
  // overwriting a newer one.
  let loadSeq = 0;
  // §142: shellDrawn marks that a full screen (shell + roster + list)
  // is on display, so a BACKSTOP load (after a save, a delete, a Bill
  // All run) may fail softly instead of replacing good work with the
  // hard error card. vendorsReadyHook is drawShell's way of letting a
  // late vendor-list arrival patch the picker/roster/Bill All panel
  // after the invoices already rendered without it.
  let shellDrawn = false;
  let vendorsReadyHook = null;
  const applyInvoiceRow = row => {
    if (!row || !row.id) return;
    const ix = invoices.findIndex(x => String(x.id) === String(row.id));
    if (ix >= 0) invoices[ix] = { ...invoices[ix], ...row };
    else invoices.unshift(row);
    drafts.delete(String(row.id));
    drawList();
  };
  // §140: the hard delete of a cancelled invoice returns no row to
  // patch — the card is removed from the local list and re-rendered at
  // once (the same in-place pattern; load() stays the backstop and
  // redraws the roster count too).
  const removeInvoiceRow = id => {
    if (!id) return;
    invoices = invoices.filter(x => String(x.id) !== String(id));
    drafts.delete(String(id));
    drawList();
  };
  // §141: a failed or stalled load lands on this error card with a
  // Retry button — never on the "Loading invoices…" placeholder
  // forever. Retry re-runs load(), which on success rebuilds the
  // whole screen (shell, roster, list and the Bill All panel).
  // §142: the card now shows the REAL error in small text under the
  // main line — the generic card left the Dec 17 failures blind (no
  // way to tell a timeout from an expired session from a screenshot).
  // An auth-shaped error gets its own wording: the fix for an expired
  // session is signing out and back in, not retrying.
  const showLoadError = (err) => {
    const msg = String((err && err.message) || '');
    const auth = /sign in to continue|organizer access only/i.test(msg);
    slot.innerHTML = `<div class="card empty-card">
      ${auth
        ? `<p><strong>Your session has expired</strong> — sign out and back in, then tap Retry.</p>`
        : `<p><strong>Invoices couldn't load</strong> — check your connection and try again.</p>`}
      ${msg ? `<p class="note">Details: ${esc(msg)}</p>` : ''}
      <div class="sheet-actions"><button class="btn primary" id="v2-bill-retry">Retry</button></div></div>`;
    slot.querySelector('#v2-bill-retry').onclick = () => {
      slot.innerHTML = '<div class="card empty-card">Loading invoices…</div>';
      load();
    };
  };
  // §142: the load is SPLIT. The invoice list is the screen — it
  // renders as soon as it lands, with one silent automatic retry
  // (short backoff) before any failure is surfaced. The vendor list
  // starts in parallel but only feeds the Add Bill picker and the
  // roster/Bill All prefill: the shell draws with it if it arrives
  // within a short grace of the invoices, and a later arrival patches
  // those pieces in via vendorsReadyHook — it can no longer fail or
  // stall the screen. opts.soft is for backstop loads after work that
  // already succeeded (a save, a delete, a Bill All run): if the
  // screen is already drawn, a refresh failure keeps the screen and
  // reports through opts.onSoftFail instead of nuking everything
  // into the hard error card (Dec 17: the card appeared right after
  // a successful Bill All run and read as "the run failed").
  // Returns true when the screen is current, false when it isn't.
  const load = async (opts = {}) => {
    const seq = ++loadSeq;
    const vendP = vendorList(); // never rejects (§142)
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const inv = await miCall(null);
        if (seq !== loadSeq) return true; // a newer load already won
        invoices = inv.invoices || [];
        drafts.clear();
        if (view.month === null) {
          const periods = [...new Set(invoices.map(i => String(i.billing_period || '')).filter(Boolean))];
          view.month = periods.includes(currentMonth) ? currentMonth : '';
        }
        const vend = await Promise.race([vendP, sleep(2500).then(() => null)]);
        if (vend) vendors = vend;
        if (seq !== loadSeq) return true;
        drawShell();
        shellDrawn = true;
        if (!vend) vendP.then(v => {
          if (seq !== loadSeq || !v || !v.length) return;
          vendors = v;
          if (vendorsReadyHook) vendorsReadyHook();
        });
        return true;
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await sleep(1500); // one silent retry, short backoff
      }
    }
    if (seq !== loadSeq) return false; // a newer load already won
    if (opts.soft && shellDrawn) { if (opts.onSoftFail) opts.onSoftFail(lastErr); return false; }
    showLoadError(lastErr);
    return false;
  };
  const mutate = async (call, okMsg) => {
    try {
      const result = await call();
      applyInvoiceRow(result?.invoice);
      const refreshed = await load({ soft: true });
      if (okMsg) ctx.toast(refreshed ? okMsg : okMsg + ' The list couldn\'t refresh — it will catch up next time this screen loads.', !refreshed);
    } catch (e) { ctx.toast(e.message, true); }
  };

  // §141 — Bill All: one run bills every monthly vendor not yet billed
  // for the selected period. Panel edits (include / amount / covered
  // dates) live in this map — the same survive-the-re-render pattern
  // as the per-card drafts map — keyed by period + email so switching
  // months never mixes runs. The last run's report also lives here so
  // drawShell can repaint it after the post-run load().
  const billAllEdits = new Map();
  let billAllReport = null;
  let billAllRunning = false;
  const periodEvents = period => events.filter(e => String(e.date || '').slice(0, 7) === period);
  // The dates a bill covers start ticked from the vendor's bookings in
  // the period: admin.applications is the bookings join (one row per
  // booking, carrying event_id, the event's date and the vendor's
  // email), and an active booking is the data.js ACTIVE_BOOKING set.
  const bookedEventIds = (email, period) => {
    const ids = new Set();
    for (const b of (ctx.state.admin?.applications || [])) {
      if (cleanEmail(b.email) !== email) continue;
      if (String(b.date || '').slice(0, 7) !== period) continue;
      if (!['approved', 'held', 'paid'].includes(String(b.status || '').toLowerCase())) continue;
      if (b.comped_at) continue; // §143: a comped date is never billed
      if (b.event_id) ids.add(String(b.event_id));
    }
    return ids;
  };
  const billAllRowState = (entry, period) => {
    const key = period + '|' + entry.email;
    if (!billAllEdits.has(key)) {
      billAllEdits.set(key, {
        include: true,
        amount: entry.hasAmount ? (entry.amountCents / 100).toFixed(2) : '',
        events: bookedEventIds(entry.email, period)
      });
    }
    return billAllEdits.get(key);
  };

  function addBillCard() {
    const months = [...new Set(events.map(e => String(e.date || '').slice(0, 7)).filter(Boolean))].sort();
    return `<section class="card">
      <h3 class="section-title first">Add Bill</h3>
      <form id="v2-bill-add-form">
        <label class="sheet-field">Vendor search<input id="v2-bill-vsearch" type="search" placeholder="Search name, business, email or phone" autocomplete="off"></label>
        <label class="sheet-field">Vendor<select id="v2-bill-vendor"><option value="">Choose vendor</option></select></label>
        <label class="sheet-field">Description<input id="v2-bill-desc" placeholder="Example: October market booth"></label>
        <label class="sheet-field">Amount ($)<input id="v2-bill-amount" type="number" min="0.01" step="0.01"></label>
        <label class="sheet-field">Billing month<input id="v2-bill-period" type="month" value="${currentMonth}"></label>
        <label class="sheet-field">Due date<input id="v2-bill-due" type="date"></label>
        <label class="sheet-field">Show market dates for<select id="v2-bill-event-month"><option value="">All months</option>${months.map(m => `<option value="${esc(m)}">${esc(monthLabel(m))}</option>`).join('')}</select></label>
        <div class="mb-list bill-events">${events.map(e => `
          <label class="checkline bill-event-row" data-month="${esc(String(e.date || '').slice(0, 7))}"><input type="checkbox" class="bill-event-check" value="${esc(e.id)}" ${selectedEvents.has(String(e.id)) ? 'checked' : ''}> ${esc(nice(e.date))} — ${esc(e.location || '')}</label>`).join('') || '<p class="note">No upcoming market dates.</p>'}
        </div>
        <p class="note">Select every market date this bill covers. Changing the month filter will not clear dates you already selected.</p>
        <div class="sheet-actions"><button class="btn primary">Add Bill</button></div>
      </form>
    </section>`;
  }

  function invoiceCard(i) {
    const draft = drafts.get(String(i.id)) || {};
    const fVal = (key, fallback) => draft[key] !== undefined ? draft[key] : fallback;
    // §141: the card's method select no longer offers 'GoDaddy
    // Invoice' (retired invoicing) — but a record already storing it
    // (or any other legacy value) keeps that value as an option for
    // THIS record only, so it displays correctly and a save never
    // silently rewrites it to the first list entry.
    const curMethod = fVal('method', i.payment_method || '');
    const methodOpts = ['Cash', 'Credit Card'];
    if (curMethod && !methodOpts.includes(curMethod)) methodOpts.push(curMethod);
    return `<article class="card vendor" data-bill-card="${esc(i.id)}">
      <div class="vendor-top">
        <div><h3>${esc(i.business || i.vendor_name || 'Vendor')}</h3>
        <div class="contact">${esc(i.billing_period || '')}${i.vendor_email ? ' · ' + esc(i.vendor_email) : ''}</div></div>
        <span class="status ${i.status === 'paid' ? 'ok' : i.status === 'cancelled' ? 'bad' : 'warn'}">${esc(i.status === 'partial' ? 'partially paid' : (i.status || 'draft'))}</span>
      </div>
      <p class="note">Subtotal: ${usd(i.amount)} · Discount: ${usd(i.discount || 0)}${Number(i.paid_total || 0) ? ` · Paid: ${usd(i.paid_total)}` : ''} · <strong>${Number(i.paid_total || 0) ? 'Balance' : 'Due'}: ${usd(dueOf(i))}</strong></p>
      <label class="sheet-field">Discount ($)<input type="number" min="0" step="0.01" data-f="discount" value="${esc(fVal('discount', (Number(i.discount || 0) / 100).toFixed(2)))}"></label>
      <label class="sheet-field">Late fee ($)<input type="number" min="0" step="0.01" data-f="latefee" value="${esc(fVal('latefee', (Number(i.late_fee || 0) / 100).toFixed(2)))}"></label>
      ${lateFeeNote(i)}
      <label class="sheet-field">Promised pay date<input type="date" data-f="promised" value="${esc(fVal('promised', i.promised_pay_date ? String(i.promised_pay_date).slice(0, 10) : ''))}"></label>
      ${i.promised_pay_date ? `<p class="note">A promised pay date is set — the automatic cancellation holds off until then. Clear the date and save to remove it.</p>` : ''}
      ${i.due_email_sent_at ? `<p class="note"><strong>Due-date email:</strong> Sent ${esc(new Date(i.due_email_sent_at).toLocaleString('en-US', { timeZone: 'America/New_York' }))}</p>` : ''}
      ${i.discount_reason ? `<p class="note">Discount reason: ${esc(i.discount_reason)}${i.discount_note ? ' — ' + esc(i.discount_note) : ''}</p>` : ''}
      <label class="sheet-field">Comments<textarea data-f="comment" rows="2">${esc(fVal('comment', i.payment_comment || ''))}</textarea></label>
      <label class="sheet-field">Status<select data-f="status">
        ${[['draft', 'Draft / Unpaid'], ['emailed', 'Emailed / Outstanding'], ...(i.status === 'partial' ? [['partial', 'Partially paid']] : []), ['paid', 'Paid'], ['cancelled', 'Cancelled']].map(([v, t]) => `<option value="${v}" ${fVal('status', i.status || 'draft') === v ? 'selected' : ''}>${t}</option>`).join('')}
      </select></label>
      <label class="sheet-field">Payment method<select data-f="method">
        <option value="">Choose method</option>
        ${methodOpts.map(m => `<option ${curMethod === m ? 'selected' : ''}>${m}</option>`).join('')}
      </select></label>
      <p class="note"><strong>Stripe invoice:</strong> ${i.stripe_invoice_id ? (i.status === 'paid' ? 'Paid · ' : 'Sent · ') + esc(i.stripe_invoice_id) : 'Not sent yet'}</p>
      ${i.sent_at ? `<p class="note"><strong>Invoice email:</strong> Emailed · Last ${esc(new Date(i.sent_at).toLocaleString('en-US', { timeZone: 'America/New_York' }))} · to ${esc(i.vendor_email || '')}</p>` : ''}
      ${i.status === 'cancelled' && i.cancel_reason ? `<p class="note"><strong>Cancellation:</strong> ${esc(i.cancel_reason)}</p>` : ''}
      ${(i.payments || []).length ? `<div class="bill-payments"><h4 class="mini-title">Payments</h4>${(i.payments || []).map(p => `
        <p class="note">${esc(new Date(p.paid_at || p.created_at).toLocaleDateString('en-US', { timeZone: 'America/New_York' }))} · <strong>${usd(p.amount)}</strong> · ${esc(p.payment_method || '')}${p.note ? ' · ' + esc(p.note) : ''}${p.recorded_by ? ' · recorded by ' + esc(p.recorded_by) : ''}${p.receipt_sent_at ? ' · Receipt sent ' + esc(new Date(p.receipt_sent_at).toLocaleDateString('en-US', { timeZone: 'America/New_York' })) : ''}<br>
        <button class="btn small" data-pay-receipt="${esc(p.id)}">${p.receipt_sent_at ? 'Resend receipt' : 'Email receipt'}</button>
        <button class="btn small ghost" data-pay-delete="${esc(p.id)}">Delete payment</button></p>`).join('')}</div>` : ''}
      <div class="vendor-actions">
        <button class="btn primary small" data-bill-act="save">Save Changes</button>
        ${i.status !== 'paid' && i.status !== 'cancelled' ? '<button class="btn small" data-bill-act="record-payment">Record payment</button>' : ''}
        ${i.status !== 'paid' && i.status !== 'cancelled' && dueOf(i) > 0 ? '<button class="btn small" data-bill-act="paid-cash">Paid cash</button>' : ''}
        ${i.status !== 'paid' && i.status !== 'cancelled' && !i.late_fee_exempt_at ? '<button class="btn small" data-bill-act="exempt-fee">Exempt late fee</button>' : ''}
        ${Number(i.late_fee || 0) > 0 && i.status !== 'cancelled' && !i.late_fee_exempt_at ? '<button class="btn small" data-bill-act="void-fee">Void late fee</button>' : ''}
        ${i.status !== 'paid' && i.status !== 'cancelled' ? (stripeOn() ? `<button class="btn small" data-bill-act="stripe">${i.stripe_invoice_id ? 'Resend Stripe invoice' : 'Send Stripe invoice'}</button>` : '<span class="note">Stripe is not connected yet — invoices can\'t be sent until Stripe is connected.</span>') : ''}
        <button class="btn small" data-bill-act="edit">Edit Charges</button>
        <button class="btn small" data-bill-act="print">Print</button>
        <button class="btn small" data-bill-act="email">Email</button>
        ${i.status !== 'paid' && i.status !== 'cancelled' ? '<button class="btn small ghost" data-bill-act="cancel">Cancel Invoice</button>' : ''}
        ${i.status === 'cancelled' ? '<button class="btn small danger" data-bill-act="delete">Delete invoice</button>' : ''}
      </div>
    </article>`;
  }

  // Confirm before a destructive charge delete (the vendors.js sheet pattern).
  const confirmSheet = (title, text, confirmLabel) => new Promise(resolve => {
    ctx.openSheet(`
      <h3 class="sheet-title">${esc(title)}</h3>
      <p class="note">${esc(text)}</p>
      <div class="sheet-actions">
        <button class="btn" id="v2-bill-cf-no">Cancel</button>
        <button class="btn danger" id="v2-bill-cf-yes">${esc(confirmLabel)}</button>
      </div>`);
    ctx.sheetEl.querySelector('#v2-bill-cf-no').onclick = () => resolve(false);
    ctx.sheetEl.querySelector('#v2-bill-cf-yes').onclick = () => resolve(true);
  });

  // The Edit Charges sheet holds unsaved per-field edits (per-charge Save
  // model). A delete re-renders the sheet from the server invoice, so the
  // current field values are snapshotted first: restored when a delete is
  // cancelled, and used to warn when unsaved edits would be discarded.
  // §41: per-date amounts. An entry's own amount (cents) wins when the
  // key exists and is finite — $0 included (a free date); otherwise the
  // sheet previews the legacy even split the printout shows today.
  const splitPreview = it => (Math.round(Number(it.amount || 0) / ((it.market_dates || []).length || 1)) / 100).toFixed(2);
  const entryVal = (it, m) => m && m.amount !== undefined && m.amount !== null && m.amount !== '' && Number.isFinite(Number(m.amount)) ? (Number(m.amount) / 100).toFixed(2) : splitPreview(it);
  function snapshotSheet() {
    const snap = { charges: {}, discount: undefined };
    if (!ctx.sheetEl) return snap;
    ctx.sheetEl.querySelectorAll('[data-item-desc]').forEach(el => { (snap.charges[el.dataset.itemDesc] = snap.charges[el.dataset.itemDesc] || {}).desc = el.value; });
    ctx.sheetEl.querySelectorAll('[data-item-amount]').forEach(el => { (snap.charges[el.dataset.itemAmount] = snap.charges[el.dataset.itemAmount] || {}).amount = el.value; });
    ctx.sheetEl.querySelectorAll('[data-item-date-amount]').forEach(el => { const c = (snap.charges[el.dataset.itemDateAmount] = snap.charges[el.dataset.itemDateAmount] || {}); (c.dates = c.dates || {})[el.dataset.dateIdx] = el.value; });
    const d = ctx.sheetEl.querySelector('[data-invoice-discount]');
    if (d) snap.discount = d.value;
    const dr = ctx.sheetEl.querySelector('[data-discount-reason]');
    if (dr) snap.discountReason = dr.value;
    const dn = ctx.sheetEl.querySelector('[data-discount-note]');
    if (dn) snap.discountNote = dn.value;
    return snap;
  }
  function sheetDirty(i, snap, skipIdx) {
    const items = i.items || [];
    for (const [n, c] of Object.entries(snap.charges || {})) {
      if (Number(n) === skipIdx) continue;
      const it = items[Number(n)];
      if (!it) continue;
      if (c.desc !== undefined && c.desc !== (it.description || it.space || 'Charge')) return true;
      if (c.amount !== undefined && c.amount !== (Number(it.amount || 0) / 100).toFixed(2)) return true;
      if (c.dates) { const dates = Array.isArray(it.market_dates) ? it.market_dates : []; for (const [k, v] of Object.entries(c.dates)) { const m = dates[Number(k)]; if (m && v !== entryVal(it, m)) return true; } }
    }
    if (snap.discount !== undefined && snap.discount !== (Number(i.discount || 0) / 100).toFixed(2)) return true;
    if (snap.discountReason !== undefined && snap.discountReason !== (i.discount_reason || '')) return true;
    if (snap.discountNote !== undefined && snap.discountNote !== (i.discount_note || '')) return true;
    return false;
  }

  function editChargesSheet(i, edits) {
    const items = i.items || [];
    const chargeVal = (n, key, saved) => edits && edits.charges && edits.charges[n] && edits.charges[n][key] !== undefined ? edits.charges[n][key] : saved;
    const discountVal = edits && edits.discount !== undefined ? edits.discount : (Number(i.discount || 0) / 100).toFixed(2);
    const reasonVal = edits && edits.discountReason !== undefined ? edits.discountReason : (i.discount_reason || '');
    const noteVal = edits && edits.discountNote !== undefined ? edits.discountNote : (i.discount_note || '');
    // §41: one amount input per market date under a multi-date charge's
    // Amount field, labelled with the date + location. On save the
    // per-date values win — the server stamps them and the charge
    // amount becomes their sum.
    const dateVal = (n, k, saved) => edits && edits.charges && edits.charges[n] && edits.charges[n].dates && edits.charges[n].dates[k] !== undefined ? edits.charges[n].dates[k] : saved;
    const dateInputs = (it, n) => (Array.isArray(it.market_dates) && it.market_dates.length > 1) ? `
          <div class="bill-item-dates">
            <p class="note">Amount per market date — saving makes the charge total the sum of these dates.</p>
            ${it.market_dates.map((m, k) => `<label class="sheet-field">${esc(nice(m.date))} — ${esc(m.location || m.market_name || 'Trinity Crafters Market')}${entryVal(it, m) === '0.00' ? ' (free)' : ''}<input data-item-date-amount="${n}" data-date-idx="${k}" type="number" min="0" step="0.01" value="${esc(dateVal(n, k, entryVal(it, m)))}"></label>`).join('')}
          </div>` : '';
    ctx.openSheet(`
      <h3 class="sheet-title">Edit charges</h3>
      <p><strong>${esc(i.business || i.vendor_name || 'Vendor')}</strong> · ${esc(i.billing_period || '')}</p>
      ${items.map((it, n) => `
        <div class="bill-item-edit">
          <label class="sheet-field">Charge ${n + 1} — description<input data-item-desc="${n}" value="${esc(chargeVal(n, 'desc', it.description || it.space || 'Charge'))}"></label>
          <label class="sheet-field">Amount ($)<input data-item-amount="${n}" type="number" min="0" step="0.01" value="${esc(chargeVal(n, 'amount', (Number(it.amount || 0) / 100).toFixed(2)))}"></label>${dateInputs(it, n)}
          <div class="vendor-actions"><button class="btn small" data-item-save="${n}">Save charge ${n + 1}</button><button class="btn small ghost" data-item-delete="${n}">Delete charge ${n + 1}</button></div>
        </div>`).join('') || '<p class="note">This invoice has no charge lines.</p>'}
      <div class="bill-item-edit">
        <h4 class="mini-title">Discount</h4>
        <p class="note">Charges subtotal: ${usd(i.amount)}</p>
        <label class="sheet-field">Discount ($)<input data-invoice-discount type="number" min="0" step="0.01" value="${esc(discountVal)}"></label>
        <label class="sheet-field">Reason<select data-discount-reason>
          <option value="" ${reasonVal === '' ? 'selected' : ''}>No reason</option>
          ${DISCOUNT_REASONS.map(r => `<option value="${esc(r)}" ${reasonVal === r ? 'selected' : ''}>${esc(r)}</option>`).join('')}
        </select></label>
        <label class="sheet-field">Note<textarea data-discount-note rows="2">${esc(noteVal)}</textarea></label>
        ${Number(i.late_fee || 0) ? `<p class="note">Late fee: ${usd(i.late_fee)}</p>` : ''}
        <p class="note"><strong>Total due: ${usd(dueOf(i))}</strong></p>
        <div class="vendor-actions"><button class="btn small" data-discount-save>Save discount</button></div>
      </div>
      <div class="sheet-actions"><button class="btn" data-sheet-close>Done</button></div>`);
    ctx.sheetEl.querySelectorAll('[data-item-save]').forEach(btn => btn.onclick = () => {
      const n = btn.dataset.itemSave;
      const description = ctx.sheetEl.querySelector('[data-item-desc="' + n + '"]').value;
      const amount = ctx.sheetEl.querySelector('[data-item-amount="' + n + '"]').value;
      const payload = { id: i.id, index: Number(n), description, amount };
      // §41: per-date inputs ride along (dollars, index-aligned); the
      // server stamps them and replaces the lump amount with their sum.
      const dateEls = [...ctx.sheetEl.querySelectorAll('[data-item-date-amount="' + n + '"]')].sort((a, b) => Number(a.dataset.dateIdx) - Number(b.dataset.dateIdx));
      if (dateEls.length) payload.date_amounts = dateEls.map(el => Number(el.value || 0));
      ctx.closeSheet();
      mutate(() => miCall('edit-item', payload), 'Invoice charge updated.');
    });
    ctx.sheetEl.querySelectorAll('[data-item-delete]').forEach(btn => btn.onclick = async () => {
      const n = Number(btn.dataset.itemDelete);
      const it = items[n];
      if (!it) return;
      const snap = snapshotSheet();
      const remaining = items.reduce((a, x, k) => k === n ? a : a + Number(x.amount || 0), 0);
      const newDue = dueOf({ ...i, amount: remaining });
      const desc = it.description || it.space || 'Charge';
      let text = `Delete "${desc}" (${usd(it.amount)}) from this invoice? The total due will become ${usd(newDue)}.`;
      if (sheetDirty(i, snap, n)) text += ' Unsaved edits to other charges will be lost.';
      const ok = await confirmSheet(`Delete charge ${n + 1}?`, text, 'Delete charge');
      if (!ok) { editChargesSheet(i, snap); return; }
      ctx.closeSheet();
      mutate(async () => {
        const v = await miCall('delete-item', { id: i.id, index: n });
        if (v.invoice) editChargesSheet(v.invoice);
      }, 'Charge deleted.');
    });
    const discBtn = ctx.sheetEl.querySelector('[data-discount-save]');
    if (discBtn) discBtn.onclick = async () => {
      const discount = ctx.sheetEl.querySelector('[data-invoice-discount]').value;
      const discountReason = ctx.sheetEl.querySelector('[data-discount-reason]').value;
      const discountNote = ctx.sheetEl.querySelector('[data-discount-note]').value;
      const snap = snapshotSheet();
      // The update action also writes status, payment_method and
      // payment_comment — pass the invoice's current values for all three
      // so saving a discount never silently resets them. Reason + note ride
      // along (the server preserves stored values only when keys are absent;
      // the billing card's Save Changes omits them on purpose).
      await mutate(() => miCall('update', {
        id: i.id,
        discount,
        discount_reason: discountReason,
        discount_note: discountNote,
        comment: i.payment_comment || '',
        status: i.status || 'draft',
        payment_method: i.payment_method || ''
      }), 'Discount saved.');
      const fresh = invoices.find(x => String(x.id) === String(i.id));
      if (fresh) editChargesSheet(fresh, { charges: snap.charges });
    };
  }
  function cancelSheet(i) {
    ctx.openSheet(`
      <h3 class="sheet-title">Cancel invoice</h3>
      <p><strong>${esc(i.business || i.vendor_name || 'Vendor')}</strong> · ${esc(i.billing_period || '')} · ${usd(dueOf(i))} due</p>
      <form id="v2-bill-cancel-form">
        <label class="sheet-field">Why is this invoice being cancelled?<input name="reason" value="Vendor cancelled" required></label>
        <p class="note">Cancel this invoice? It will remain in history, show as CANCELLED, and the amount due will be $0.00.</p>
        <div class="sheet-actions"><button type="button" class="btn" data-sheet-close>Keep invoice</button><button class="btn danger">Cancel invoice</button></div>
      </form>`);
    ctx.sheetEl.querySelector('#v2-bill-cancel-form').onsubmit = e => {
      e.preventDefault();
      const reason = String(new FormData(e.target).get('reason') || '').trim();
      if (!reason) { ctx.toast('Enter a cancellation reason.', true); return; }
      ctx.closeSheet();
      mutate(() => miCall('cancel', { id: i.id, reason }), 'Invoice cancelled.');
    };
  }
  // §140 (Scott: "just totally delete both cxl invoices and I will
  // redo it"): cancelled invoices can be deleted outright — permanent,
  // so the confirm sheet says so plainly. The server refuses anything
  // that isn't cancelled or carries recorded payments, and voids a
  // still-linked Stripe invoice first.
  function deleteSheet(i) {
    ctx.openSheet(`
      <h3 class="sheet-title">Delete this invoice?</h3>
      <p><strong>${esc(i.business || i.vendor_name || 'Vendor')}</strong> · ${esc(i.billing_period || '')} · ${usd(i.amount)}</p>
      <p class="note">This permanently deletes the cancelled invoice for ${esc(i.business || i.vendor_name || 'this vendor')} (${esc(i.billing_period || '')}). It cannot be undone, and the vendor can simply be billed again for that month afterwards. Only cancelled invoices can be deleted.</p>
      <div class="sheet-actions"><button class="btn" data-sheet-close>Keep invoice</button><button class="btn danger" id="v2-bill-delete-go">Delete invoice</button></div>`);
    ctx.sheetEl.querySelector('#v2-bill-delete-go').onclick = async () => {
      ctx.closeSheet();
      try {
        const r = await miCall('delete', { id: i.id });
        removeInvoiceRow(r?.deleted_id || i.id);
        const refreshed = await load({ soft: true });
        ctx.toast(refreshed ? 'Invoice deleted.' : 'Invoice deleted. The list couldn\'t refresh — it will catch up next time this screen loads.', !refreshed);
      } catch (e) { ctx.toast(e.message, true); }
    };
  }
  // §49 — record a (partial) payment against the invoice balance. The
  // amount prefills with the full balance; Scott edits it down to what
  // the vendor actually handed over (Ken's $45-at-a-time flow).
  function recordPaymentSheet(i) {
    ctx.openSheet(`
      <h3 class="sheet-title">Record payment</h3>
      <p><strong>${esc(i.business || i.vendor_name || 'Vendor')}</strong> · ${esc(i.billing_period || '')} · Balance due: ${usd(dueOf(i))}</p>
      <form id="v2-bill-pay-form">
        <label class="sheet-field">Amount ($)<input name="amount" type="number" min="0.01" step="0.01" value="${(dueOf(i) / 100).toFixed(2)}" required></label>
        <label class="sheet-field">Payment method<select name="payment_method">${PAY_METHODS.map(m => `<option>${m}</option>`).join('')}</select></label>
        <label class="sheet-field">Comment<input name="comment" placeholder="Optional note (e.g. paid at the market)"></label>
        <div class="sheet-actions"><button type="button" class="btn" data-sheet-close>Cancel</button><button class="btn primary">Record payment</button></div>
      </form>`);
    ctx.sheetEl.querySelector('#v2-bill-pay-form').onsubmit = e => {
      e.preventDefault();
      const f = new FormData(e.target);
      ctx.closeSheet();
      mutate(() => miCall('record-payment', { id: i.id, amount: Number(f.get('amount')), payment_method: f.get('payment_method'), comment: f.get('comment') }), 'Payment recorded.');
    };
  }
  // §144 (Scott, Dec 17, 2026: "add it to all monthly bills so I
  // don't have issue") — Paid cash: one tap records a Cash payment
  // for the FULL current balance through the existing record-payment
  // machinery. The confirm shows the exact balance. If a Stripe
  // invoice is open for this bill it is deliberately left alone —
  // Scott collected the cash in person.
  function paidCashSheet(i) {
    const bal = dueOf(i);
    ctx.openSheet(`
      <h3 class="sheet-title">Paid in cash?</h3>
      <p><strong>${esc(i.business || i.vendor_name || 'Vendor')}</strong> · ${esc(i.billing_period || '')}</p>
      <p class="note">Record a cash payment of <strong>${usd(bal)}</strong> — the full balance on this bill — and mark it paid?${i.stripe_invoice_id ? ' This bill also has a Stripe invoice out; it is left as-is.' : ''}</p>
      <div class="sheet-actions"><button class="btn" data-sheet-close>Not yet</button><button class="btn primary" id="v2-bill-cash-go">Paid cash — ${usd(bal)}</button></div>`);
    ctx.sheetEl.querySelector('#v2-bill-cash-go').onclick = () => {
      ctx.closeSheet();
      mutate(() => miCall('record-payment', { id: i.id, amount: Number((bal / 100).toFixed(2)), payment_method: 'Cash' }), 'Paid in cash — ' + usd(bal) + ' recorded.');
    };
  }
  // §144 — Exempt late fee: Scott approved an extension. Before the
  // fee lands, the exemption means it never applies; after it landed,
  // exempting clears it as a waiver. An optional promised pay date
  // rides along (it also holds off the automatic cancellation).
  function exemptFeeSheet(i) {
    const hadFee = Number(i.late_fee || 0) > 0;
    ctx.openSheet(`
      <h3 class="sheet-title">Exempt late fee</h3>
      <p><strong>${esc(i.business || i.vendor_name || 'Vendor')}</strong> · ${esc(i.billing_period || '')}</p>
      <p class="note">${hadFee ? `This clears the ${usd(i.late_fee)} late fee on this bill as an approved extension (recorded as waived), and no automatic late fee will be charged on this bill again.` : 'No automatic late fee will be charged on this bill — use this when you have approved more time to pay.'}${i.stripe_invoice_id && hadFee ? ' The Stripe invoice out for this bill will be resent at the lower total.' : ''}</p>
      <form id="v2-bill-exempt-form">
        <label class="sheet-field">Promised pay date (optional)<input type="date" name="promised_pay_date" value="${i.promised_pay_date ? esc(String(i.promised_pay_date).slice(0, 10)) : ''}"></label>
        <div class="sheet-actions"><button type="button" class="btn" data-sheet-close>Cancel</button><button class="btn primary">Exempt late fee</button></div>
      </form>`);
    ctx.sheetEl.querySelector('#v2-bill-exempt-form').onsubmit = e => {
      e.preventDefault();
      const promised = String(new FormData(e.target).get('promised_pay_date') || '').trim();
      ctx.closeSheet();
      mutate(() => miCall('exempt-late-fee', { id: i.id, ...(promised ? { promised_pay_date: promised } : {}) }), 'Late fee exempted for ' + (i.business || i.vendor_name || 'this vendor') + '.');
    };
  }
  // §144 — Void late fee: the error correction (distinct from
  // exempting). Removes the fee entirely; the sweep will not
  // re-apply it, and the audit keeps the record.
  function voidFeeSheet(i) {
    ctx.openSheet(`
      <h3 class="sheet-title">Void late fee?</h3>
      <p><strong>${esc(i.business || i.vendor_name || 'Vendor')}</strong> · ${esc(i.billing_period || '')}</p>
      <p class="note">Remove the ${usd(i.late_fee)} late fee from this bill entirely — use this when the fee was charged in error. It will not be re-applied.${i.stripe_invoice_id ? ' The Stripe invoice out for this bill will be resent at the lower total.' : ''}</p>
      <div class="sheet-actions"><button class="btn" data-sheet-close>Keep fee</button><button class="btn danger" id="v2-bill-voidfee-go">Void late fee</button></div>`);
    ctx.sheetEl.querySelector('#v2-bill-voidfee-go').onclick = () => {
      ctx.closeSheet();
      mutate(() => miCall('void-late-fee', { id: i.id }), 'Late fee voided.');
    };
  }
  // §139: send (or re-send) the bill as a Stripe invoice — the same
  // confirm wording pattern as the Invoice Center's mi-stripe. A
  // re-send voids the previous Stripe invoice server-side first, so
  // the vendor only ever has one payable invoice for the bill.
  function stripeSheet(i) {
    const resend = !!i.stripe_invoice_id;
    ctx.openSheet(`
      <h3 class="sheet-title">${resend ? 'Resend Stripe invoice' : 'Send a Stripe invoice?'}</h3>
      <p><strong>${esc(i.business || i.vendor_name || 'Vendor')}</strong> · ${esc(i.billing_period || '')}</p>
      <p class="note">Email ${esc(i.business || i.vendor_name || 'this vendor')} a Stripe invoice for the ${esc(i.billing_period || '')} balance of ${usd(dueOf(i))} now?${resend ? ' The previous Stripe invoice will be voided first, so the vendor only ever has one payable invoice.' : ''} Trinity Crafters Market is a Seastide Co. — the invoice and card charge will show Seastide.</p>
      <div class="sheet-actions"><button class="btn" data-sheet-close>Cancel</button><button class="btn primary" id="v2-bill-stripe-go">${resend ? 'Resend invoice' : 'Send invoice'}</button></div>`);
    ctx.sheetEl.querySelector('#v2-bill-stripe-go').onclick = () => {
      ctx.closeSheet();
      mutate(() => miCall('stripe-send', { id: i.id }), 'Stripe invoice sent.');
    };
  }

  // §140 (Scott approved the design Dec 17, 2026: "Yup that works"):
  // Add Bill confirms first — Add & Send emails the Stripe invoice
  // right away (add-bill, then stripe-send, then the returned row is
  // painted so the card appears already sent with status emailed);
  // Save as draft is the old add-bill-only behavior. If the send step
  // fails after the bill was added, the bill is NOT lost: the error
  // toast says so and the card stays a draft with its Send button.
  // With Stripe off, the sheet offers just Add Bill (a draft) — never
  // a dead end. The roster prefill flows into this same submit
  // handler, so it inherits the flow untouched.
  function addBillSheet(payload, info) {
    const send = stripeOn();
    ctx.openSheet(`
      <h3 class="sheet-title">${send ? 'Add bill & send the invoice?' : 'Add this bill?'}</h3>
      <p><strong>${esc(info.business || info.vendorLabel || 'Vendor')}</strong> · ${esc(info.periodLabel)}</p>
      <p class="note">Amount: <strong>${esc(info.amountText)}</strong>${info.dates.length ? '<br>Covers: ' + info.dates.map(d => esc(d)).join('<br>') : ''}</p>
      ${send
        ? '<p class="note">Add & Send emails the vendor a Stripe invoice now. Trinity Crafters Market is a Seastide Co. — the invoice and card charge will show Seastide.</p>'
        : '<p class="note">Stripe is not connected yet, so this bill will be saved as a draft — you can send it once Stripe is connected.</p>'}
      <div class="sheet-actions"><button class="btn" data-sheet-close>Cancel</button>${send ? '<button class="btn" id="v2-bill-add-draft">Save as draft</button>' : ''}<button class="btn primary" id="v2-bill-add-go">${send ? 'Add & Send' : 'Add Bill'}</button></div>`);
    if (send) ctx.sheetEl.querySelector('#v2-bill-add-draft').onclick = () => {
      ctx.closeSheet();
      selectedEvents.clear();
      mutate(() => miCall('add-bill', payload), 'Bill added. You can print or email the invoice.');
    };
    ctx.sheetEl.querySelector('#v2-bill-add-go').onclick = async () => {
      ctx.closeSheet();
      selectedEvents.clear();
      if (!send) { mutate(() => miCall('add-bill', payload), 'Bill added. You can print or email the invoice.'); return; }
      try {
        const added = await miCall('add-bill', payload);
        applyInvoiceRow(added?.invoice);
        try {
          const sent = await miCall('stripe-send', { id: added?.invoice?.id });
          applyInvoiceRow(sent?.invoice);
          await load({ soft: true });
          ctx.toast('Bill added — Stripe invoice sent.');
        } catch (e2) {
          await load({ soft: true });
          ctx.toast("Bill added, but the Stripe invoice didn't send: " + e2.message, true);
        }
      } catch (e) { ctx.toast(e.message, true); }
    };
  }

  function shownInvoices() {
    return invoices.filter(i => {
      const st = String(i.status || 'draft').toLowerCase();
      if (view.month && String(i.billing_period || '') !== view.month) return false;
      if (view.status === 'paid' && st !== 'paid') return false;
      if (view.status === 'cancelled' && st !== 'cancelled') return false;
      if (view.status === 'outstanding' && (st === 'paid' || st === 'cancelled')) return false;
      if (view.q) {
        const hay = [i.business, i.vendor_name, i.vendor_email, ...(i.items || []).map(x => x.description || '')].join(' ').toLowerCase();
        if (!hay.includes(view.q)) return false;
      }
      return true;
    });
  }

  function drawList() {
    const listEl = slot.querySelector('#v2-bill-list');
    if (!listEl) return;
    const shown = shownInvoices();
    slot.querySelector('#v2-bill-summary').textContent = 'Showing ' + shown.length + ' of ' + invoices.length + ' invoice' + (invoices.length === 1 ? '' : 's') + (view.month ? ' for ' + monthLabel(view.month) : '') + '.';
    listEl.innerHTML = shown.map(invoiceCard).join('') || '<div class="card empty-card">No monthly invoices match.</div>';
    listEl.oninput = e => {
      const card = e.target.closest('[data-bill-card]');
      if (!card || !e.target.dataset.f) return;
      const d = drafts.get(card.dataset.billCard) || {};
      d[e.target.dataset.f] = e.target.value;
      drafts.set(card.dataset.billCard, d);
    };
    listEl.querySelectorAll('[data-bill-card]').forEach(card => {
      const inv = invoices.find(x => String(x.id) === String(card.dataset.billCard));
      if (!inv) return;
      card.querySelectorAll('[data-bill-act]').forEach(btn => btn.onclick = () => {
        const act = btn.dataset.billAct;
        if (act === 'save') mutate(() => miCall('update', {
          id: inv.id,
          discount: card.querySelector('[data-f="discount"]').value || 0,
          late_fee: card.querySelector('[data-f="latefee"]').value || 0,
          promised_pay_date: card.querySelector('[data-f="promised"]').value || '',
          comment: card.querySelector('[data-f="comment"]').value || '',
          status: card.querySelector('[data-f="status"]').value || 'draft',
          payment_method: card.querySelector('[data-f="method"]').value || ''
        }), 'Invoice updated.');
        else if (act === 'stripe') stripeSheet(inv);
        else if (act === 'record-payment') recordPaymentSheet(inv);
        else if (act === 'paid-cash') paidCashSheet(inv);
        else if (act === 'exempt-fee') exemptFeeSheet(inv);
        else if (act === 'void-fee') voidFeeSheet(inv);
        else if (act === 'edit') editChargesSheet(inv);
        else if (act === 'print') window.open(printUrl(inv.id), '_blank');
        else if (act === 'email') mutate(() => miCall('email', { id: inv.id }), 'Invoice emailed to ' + (inv.vendor_email || 'the vendor') + '.');
        else if (act === 'cancel') cancelSheet(inv);
        else if (act === 'delete') deleteSheet(inv);
      });
      card.querySelectorAll('[data-pay-receipt]').forEach(btn => btn.onclick = () => {
        const pay = (inv.payments || []).find(x => String(x.id) === String(btn.dataset.payReceipt));
        if (pay) mutate(() => miCall('email-receipt', { id: inv.id, payment_id: pay.id }), 'Receipt emailed to ' + (inv.vendor_email || 'the vendor') + '.');
      });
      card.querySelectorAll('[data-pay-delete]').forEach(btn => btn.onclick = async () => {
        const pay = (inv.payments || []).find(x => String(x.id) === String(btn.dataset.payDelete));
        if (!pay) return;
        const ok = await confirmSheet('Delete this payment?', `Delete the ${usd(pay.amount)} ${pay.payment_method || ''} payment recorded ${new Date(pay.paid_at || pay.created_at).toLocaleDateString('en-US', { timeZone: 'America/New_York' })}? The invoice balance will go back up by that amount.`, 'Delete payment');
        if (!ok) return;
        mutate(() => miCall('delete-payment', { id: inv.id, payment_id: pay.id }), 'Payment deleted.');
      });
    });
  }

  function drawShell() {
    const periods = [...new Set(invoices.map(i => String(i.billing_period || '')).filter(Boolean))].sort().reverse();
    slot.innerHTML = `
      ${addBillCard()}
      <div id="v2-bill-roster-slot"></div>
      <div id="v2-billall-slot"></div>
      <section>
        <h3 class="section-title">Invoices</h3>
        <div class="card filter-card">
          <div class="filter-row">
            <label class="picker-label">Billing month<select id="v2-bill-fmonth" class="picker"><option value="">All months</option>${periods.map(m => `<option value="${esc(m)}">${esc(monthLabel(m))}</option>`).join('')}</select></label>
            <label class="picker-label">Status<select id="v2-bill-fstatus" class="picker"><option value="">All statuses</option><option value="outstanding">Outstanding</option><option value="paid">Paid</option><option value="cancelled">Cancelled</option></select></label>
          </div>
          <div class="search"><input id="v2-bill-find" type="search" placeholder="Vendor, business, email or description" autocomplete="off" value="${esc(view.q)}"></div>
          <p class="note" id="v2-bill-summary"></p>
        </div>
        <div class="vendor-list" id="v2-bill-list"></div>
      </section>`;
    slot.querySelector('#v2-bill-fmonth').value = view.month;
    slot.querySelector('#v2-bill-fstatus').value = view.status;
    slot.querySelector('#v2-bill-fmonth').onchange = e => { view.month = e.target.value; drawList(); drawRoster(); drawBillAll(); };
    slot.querySelector('#v2-bill-fstatus').onchange = e => { view.status = e.target.value; drawList(); };
    slot.querySelector('#v2-bill-find').oninput = e => { view.q = e.target.value.trim().toLowerCase(); drawList(); };

    // Add Bill wiring.
    const vendorSel = slot.querySelector('#v2-bill-vendor');
    const fillVendors = q => {
      const cur = vendorSel.value;
      vendorSel.innerHTML = '<option value="">Choose vendor</option>' + vendors
        .filter(v => v.email && (!q || [v.business, v.name, v.email, v.phone].join(' ').toLowerCase().includes(q)))
        .map(v => `<option value="${esc(String(v.email).replace(/,+\s*$/, '').trim())}" data-name="${esc(v.name || '')}" data-business="${esc(v.business || '')}">${esc(v.business || v.name || '')} — ${esc(String(v.email).replace(/,+\s*$/, '').trim())}</option>`).join('');
      if (cur) vendorSel.value = cur;
    };
    fillVendors('');
    slot.querySelector('#v2-bill-vsearch').oninput = e => fillVendors(e.target.value.trim().toLowerCase());
    const eventMonthSel = slot.querySelector('#v2-bill-event-month');
    const periodInput = slot.querySelector('#v2-bill-period');
    const syncEventRows = () => {
      const m = eventMonthSel.value;
      slot.querySelectorAll('.bill-event-row').forEach(row => { row.style.display = m && row.dataset.month !== m ? 'none' : ''; });
    };
    if ([...eventMonthSel.options].some(o => o.value === periodInput.value)) eventMonthSel.value = periodInput.value;
    eventMonthSel.onchange = syncEventRows;
    periodInput.onchange = () => {
      if ([...eventMonthSel.options].some(o => o.value === periodInput.value)) { eventMonthSel.value = periodInput.value; syncEventRows(); }
    };
    slot.querySelectorAll('.bill-event-check').forEach(box => box.onchange = () => {
      if (box.checked) selectedEvents.add(box.value); else selectedEvents.delete(box.value);
    });
    syncEventRows();
    slot.querySelector('#v2-bill-add-form').onsubmit = e => {
      e.preventDefault();
      const sel = vendorSel.selectedOptions[0];
      const payload = {
        vendor_email: vendorSel.value,
        vendor_name: sel?.dataset.name || '',
        business: sel?.dataset.business || '',
        description: slot.querySelector('#v2-bill-desc').value,
        amount: slot.querySelector('#v2-bill-amount').value,
        billing_period: periodInput.value,
        due_date: slot.querySelector('#v2-bill-due').value,
        event_ids: [...selectedEvents]
      };
      // §140: the submit opens the confirm sheet (Add & Send / Save
      // as draft); the checked dates stay checked until a choice is
      // made, so backing out of the sheet loses nothing.
      const chosen = events.filter(ev => selectedEvents.has(String(ev.id)));
      addBillSheet(payload, {
        vendorLabel: sel?.textContent || '',
        business: sel?.dataset.business || '',
        amountText: usd(Math.round(Number(payload.amount || 0) * 100)),
        periodLabel: payload.billing_period ? monthLabel(payload.billing_period) : 'Current month',
        dates: chosen.map(ev => nice(ev.date) + ' — ' + (ev.location || ''))
      });
    };

    // §48 — Monthly billing roster: every regular vendor (the flag set
    // in Vendors → Edit information) for the selected period, each
    // marked Billed / Not billed yet so nobody gets missed. Lives in its
    // own slot and re-renders alone on period changes — the Add Bill
    // form above is never disturbed.
    function drawRoster() {
      const rslot = slot.querySelector('#v2-bill-roster-slot');
      if (!rslot) return;
      const period = view.month || currentMonth;
      const roster = monthlyRoster(vendors, invoices, period);
      if (!roster.length) {
        rslot.innerHTML = `<section class="card">
          <h3 class="section-title first">Monthly billing vendors</h3>
          <p class="note">No regular vendors yet. Mark a vendor as a Regular vendor (Vendors → Edit information) and they'll appear here each month so nobody gets missed.</p>
        </section>`;
        return;
      }
      const billedCount = roster.filter(r => r.billed).length;
      rslot.innerHTML = `<section class="card">
        <h3 class="section-title first">Monthly billing vendors</h3>
        <label class="sheet-field">Bill or open for ${esc(monthLabel(period))}<select id="v2-bill-roster-sel">
          <option value="">Choose vendor — ${billedCount} of ${roster.length} billed</option>
          ${roster.map(r => `<option value="${esc(r.email)}">${esc(r.name)} — ${r.billed ? 'Billed (' + esc(r.status) + ')' : 'Not billed yet' + (r.hasAmount ? '' : ' — no monthly amount set')}</option>`).join('')}
        </select></label>
        <p class="note">${billedCount} of ${roster.length} monthly billing vendors billed for ${esc(monthLabel(period))}. Picking a vendor who isn't billed yet starts their bill in the Add Bill form, prefilled with their monthly amount when one is set.</p>
      </section>`;
      rslot.querySelector('#v2-bill-roster-sel').onchange = e => {
        const entry = roster.find(r => r.email === e.target.value);
        e.target.value = '';
        if (!entry) return;
        if (entry.billed && entry.invoice) openInvoice(entry.invoice);
        else startRosterBill(entry, period);
      };
    }
    // A billed vendor opens their invoice: scroll to its card and flash
    // it (clearing a status/search filter first if it hides the card);
    // if the card still isn't rendered, open the Edit Charges sheet.
    function openInvoice(inv) {
      const findCard = () => [...slot.querySelectorAll('[data-bill-card]')].find(c => c.dataset.billCard === String(inv.id));
      let card = findCard();
      if (!card && (view.status || view.q)) {
        view.status = ''; view.q = '';
        slot.querySelector('#v2-bill-fstatus').value = '';
        slot.querySelector('#v2-bill-find').value = '';
        drawList();
        card = findCard();
      }
      if (!card) { editChargesSheet(inv); return; }
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.classList.add('roster-flash');
      setTimeout(() => card.classList.remove('roster-flash'), 2000);
    }
    // A not-yet-billed vendor starts their bill in the Add Bill form:
    // vendor and period prefilled, plus the monthly amount when one is
    // set — Scott adds the market dates it covers and submits as usual.
    function startRosterBill(entry, period) {
      const pre = rosterPrefill(entry, period);
      const search = slot.querySelector('#v2-bill-vsearch');
      if (search) search.value = '';
      fillVendors('');
      const opt = [...vendorSel.options].find(o => cleanEmail(o.value) === entry.email);
      if (opt) vendorSel.value = opt.value;
      slot.querySelector('#v2-bill-amount').value = pre.amount;
      periodInput.value = pre.billing_period;
      if ([...eventMonthSel.options].some(o => o.value === periodInput.value)) { eventMonthSel.value = periodInput.value; syncEventRows(); }
      const desc = slot.querySelector('#v2-bill-desc');
      if (desc && !desc.value) desc.value = 'Monthly billing — ' + monthLabel(period);
      slot.querySelector('#v2-bill-add-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
      ctx.toast(entry.hasAmount
        ? entry.name + ' — bill started in the Add Bill form with their monthly amount. Tick the market dates it covers, then Add Bill.'
        : entry.name + ' — bill started in the Add Bill form. Enter the amount, tick the market dates it covers, then Add Bill.');
    }
    // §141 — Bill All panel: one row per monthly vendor NOT yet billed
    // for the selected period (the roster's billed rule decides — a
    // vendor with a live invoice for the period is never in the run,
    // so nobody can be double-billed by add-bill's append behavior).
    // Amounts prefill from the stored monthly amount; covered dates
    // start ticked from the vendor's bookings that month and can be
    // re-ticked freely, exactly like the Add Bill form's checkboxes.
    function billAllReportHtml(period) {
      if (!billAllReport || billAllReport.period !== period) return '';
      const { results, send, refreshFailed } = billAllReport;
      const sent = results.filter(r => r.outcome === 'sent').length;
      const made = results.filter(r => r.outcome === 'draft').length;
      const lines = results.filter(r => r.outcome === 'unsent' || r.outcome === 'failed')
        .map(r => r.outcome === 'unsent'
          ? `${esc(r.name)} — bill created as a draft, but the Stripe invoice didn't send: ${esc(r.error)}`
          : `${esc(r.name)} — not billed: ${esc(r.error)}`);
      // §142: a failed post-run refresh must not read as a failed run —
      // the report stands, with a soft note and its own retry.
      const refreshNote = refreshFailed
        ? `<p class="note">The list couldn't refresh just now — the bills above stand as reported.</p><div class="sheet-actions"><button class="btn small" id="v2-billall-refresh">Retry refresh</button></div>`
        : '';
      return `<div class="billall-report"><p class="note"><strong>Bill All run:</strong> ${send ? `Sent ${sent} of ${results.length}` : `Created ${made} of ${results.length} as drafts`}.${lines.length ? '<br>' + lines.join('<br>') : ''}</p>${refreshNote}</div>`;
    }
    function drawBillAll() {
      const baslot = slot.querySelector('#v2-billall-slot');
      if (!baslot) return;
      const period = view.month || currentMonth;
      const roster = monthlyRoster(vendors, invoices, period);
      const unbilled = roster.filter(r => !r.billed);
      if (!roster.length) { baslot.innerHTML = ''; return; }
      const evs = periodEvents(period);
      baslot.innerHTML = `<section class="card">
        <h3 class="section-title first">Bill All — ${esc(monthLabel(period))}</h3>
        ${billAllReportHtml(period)}
        ${unbilled.length ? `
        <p class="note">Bill every monthly vendor who isn't billed yet for ${esc(monthLabel(period))} in one run. Amounts prefill from each vendor's monthly amount, and the dates each bill covers start ticked from their bookings — untick a vendor to skip them, or fix an amount before you run it.</p>
        ${unbilled.map(entry => {
          const st = billAllRowState(entry, period);
          return `<div class="billall-row" data-ba-row="${esc(entry.email)}">
          <label class="checkline"><input type="checkbox" data-ba-include ${st.include ? 'checked' : ''}> <strong>${esc(entry.name)}</strong></label>
          <div class="contact">${esc(entry.email)}</div>
          <label class="sheet-field">Amount ($)<input type="number" min="0.01" step="0.01" data-ba-amount value="${esc(st.amount)}" placeholder="${entry.hasAmount ? '' : 'No monthly amount set — enter one'}"></label>
          <div class="mb-list bill-events">${evs.map(e => `
            <label class="checkline"><input type="checkbox" data-ba-event value="${esc(e.id)}" ${st.events.has(String(e.id)) ? 'checked' : ''}> ${esc(nice(e.date))} — ${esc(e.location || '')}</label>`).join('') || '<p class="note">No market dates in this month.</p>'}
          </div>
        </div>`;
        }).join('')}
        <div class="sheet-actions"><button class="btn primary" id="v2-billall-go" ${billAllRunning ? 'disabled' : ''}>${billAllRunning ? 'Running…' : (stripeOn() ? 'Create & Send All' : 'Create All as Drafts')}</button></div>`
        : `<p class="note">All ${roster.length} monthly billing vendors are billed for ${esc(monthLabel(period))}.</p>`}
      </section>`;
      baslot.querySelectorAll('[data-ba-row]').forEach(rowEl => {
        const entry = unbilled.find(r => r.email === rowEl.dataset.baRow);
        if (!entry) return;
        const st = billAllRowState(entry, period);
        rowEl.querySelector('[data-ba-include]').onchange = e => { st.include = e.target.checked; };
        rowEl.querySelector('[data-ba-amount]').oninput = e => { st.amount = e.target.value; };
        rowEl.querySelectorAll('[data-ba-event]').forEach(box => box.onchange = () => {
          if (box.checked) st.events.add(box.value); else st.events.delete(box.value);
        });
      });
      // §142: the report's own refresh retry (shown only when the
      // post-run backstop refresh failed softly).
      const refreshBtn = baslot.querySelector('#v2-billall-refresh');
      if (refreshBtn) refreshBtn.onclick = async () => {
        refreshBtn.disabled = true;
        const ok = await load({ soft: true });
        if (ok) { billAllReport = null; drawBillAll(); ctx.toast('List refreshed.'); }
        else { refreshBtn.disabled = false; ctx.toast("Still couldn't refresh — try again in a moment.", true); }
      };
      const go = baslot.querySelector('#v2-billall-go');
      if (go) go.onclick = () => {
        const rows = [], problems = [];
        for (const entry of unbilled) {
          const st = billAllRowState(entry, period);
          if (!st.include) continue;
          const cents = Math.round(Number(st.amount || 0) * 100);
          if (!(cents > 0)) { problems.push({ name: entry.name, outcome: 'failed', error: 'No amount entered.' }); continue; }
          const covered = evs.filter(e => st.events.has(String(e.id)));
          rows.push({
            entry,
            amount: st.amount,
            amountCents: cents,
            eventIds: covered.map(e => String(e.id)),
            dateLabels: covered.map(e => nice(e.date) + ' — ' + (e.location || ''))
          });
        }
        if (!rows.length && !problems.length) { ctx.toast('No vendors are ticked for this run.', true); return; }
        if (!rows.length) { billAllReport = { period, results: problems, send: stripeOn() }; drawBillAll(); return; }
        billAllSheet(rows, period, stripeOn(), problems);
      };
    }
    // One confirm sheet for the whole run: the count, the total, and
    // every vendor + amount, so a wrong figure is spotted before
    // anything sends. Stripe off turns the same sheet into a
    // create-drafts run — never a dead end.
    function billAllSheet(rows, period, send, problems) {
      const total = rows.reduce((a, r) => a + r.amountCents, 0);
      const count = rows.length + (problems || []).length;
      ctx.openSheet(`
        <h3 class="sheet-title">${send ? 'Send ' + count + ' bills?' : 'Create ' + count + ' bills as drafts?'}</h3>
        <p class="note">${rows.length} bill${rows.length === 1 ? '' : 's'} for ${esc(monthLabel(period))} · Total: <strong>${usd(total)}</strong></p>
        <p class="note">${rows.map(r => `${esc(r.entry.name)} — <strong>${usd(r.amountCents)}</strong>${r.dateLabels.length ? '<br>Covers: ' + r.dateLabels.map(d => esc(d)).join('<br>') : '<br>Covers: no market dates ticked'}`).join('<br>')}</p>
        ${(problems || []).length ? `<p class="note">Skipped — no amount entered: ${problems.map(p => esc(p.name)).join(', ')}.</p>` : ''}
        ${send
          ? '<p class="note">Each vendor is emailed a Stripe invoice. Trinity Crafters Market is a Seastide Co. — the invoices and card charges will show Seastide.</p>'
          : '<p class="note">Stripe is not connected yet, so these bills will be saved as drafts — you can send them once Stripe is connected.</p>'}
        <div class="sheet-actions"><button class="btn" data-sheet-close>Cancel</button><button class="btn primary" id="v2-billall-confirm">${send ? 'Create & Send All' : 'Create All as Drafts'}</button></div>`);
      ctx.sheetEl.querySelector('#v2-billall-confirm').onclick = () => {
        ctx.closeSheet();
        runBillAll(rows, period, send, problems || []);
      };
    }
    // The run itself: strictly one vendor at a time — add-bill, then
    // stripe-send (§140 semantics both: a cancelled row resurrects
    // fresh, a sent bill lands as emailed) — and one vendor's failure
    // never stops the rest. A bill whose send fails stays a draft
    // with its Send button, exactly like the single-bill flow. The
    // closing load() moves everyone billed into the roster's billed
    // state in place; the report is stashed first so it survives the
    // redraw and paints with the refreshed panel.
    async function runBillAll(rows, period, send, preResults) {
      if (billAllRunning) return;
      billAllRunning = true;
      billAllReport = null;
      drawBillAll();
      const results = [...(preResults || [])];
      for (const r of rows) {
        const payload = {
          vendor_email: r.entry.email,
          vendor_name: r.entry.vendor.name || '',
          business: r.entry.vendor.business || '',
          description: 'Monthly billing — ' + monthLabel(period),
          amount: r.amount,
          billing_period: period,
          due_date: '',
          event_ids: r.eventIds
        };
        try {
          const added = await miCall('add-bill', payload);
          applyInvoiceRow(added?.invoice);
          if (!send) { results.push({ name: r.entry.name, outcome: 'draft' }); continue; }
          try {
            const sent = await miCall('stripe-send', { id: added?.invoice?.id });
            applyInvoiceRow(sent?.invoice);
            results.push({ name: r.entry.name, outcome: 'sent' });
          } catch (e2) { results.push({ name: r.entry.name, outcome: 'unsent', error: e2.message }); }
        } catch (e) { results.push({ name: r.entry.name, outcome: 'failed', error: e.message }); }
      }
      billAllRunning = false;
      // §142: the closing refresh is a backstop — the run's own calls
      // already patched every row in place, so a refresh failure goes
      // SOFT (the report survives with a retry note) instead of the
      // hard error card that made a successful run look failed.
      const refreshed = await load({ soft: true });
      billAllReport = { period, results, send, refreshFailed: !refreshed };
      drawBillAll();
      const sentCount = results.filter(x => x.outcome === 'sent').length;
      const madeCount = results.filter(x => x.outcome === 'draft').length;
      const badCount = results.filter(x => x.outcome === 'failed' || x.outcome === 'unsent').length;
      ctx.toast(send
        ? 'Bill All: sent ' + sentCount + ' of ' + results.length + ' bills.'
        : 'Bill All: created ' + madeCount + ' of ' + results.length + ' bills as drafts.', badCount > 0);
    }

    // §142: if the vendor list lands after the shell already drew
    // without it (the split load in load()), this patches the pieces
    // it feeds — the Add Bill picker and the roster/Bill All prefill —
    // without disturbing the rest of the form.
    vendorsReadyHook = () => { fillVendors(''); drawRoster(); drawBillAll(); };

    drawRoster();
    drawBillAll();
    drawList();
  }

  // load() handles its own failures now (§141 error card + Retry).
  load();
}
