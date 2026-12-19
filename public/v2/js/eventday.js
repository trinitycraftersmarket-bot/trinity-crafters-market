// Event Day screen: the attendee list for one market date, with inspection
// and check-in — the daily driver, and the flow whose stale labels started
// the rebuild. The rule that fixes it (audit §5): a mutation is a server
// call, then a FULL re-fetch of the admin payload, then a re-render from
// that fresh data. This screen never edits a local copy of a row, so what
// it shows is always what the server has — and it survives a reload,
// because a reload does the same fetch.
import { api, esc, money, nice, clock, marketName, isToday } from './api.js?v=20261219-145';
import { attendeeRows, eventStats } from './data.js?v=20261219-145';
import { renderSavedFloorPlan } from './floorplan.js?v=20261219-145';
import { warningsFor, banFor, warningsHistoryHtml, warnSheet, banSheet, unbanSheet, invoiceChoiceSheet } from './discipline.js?v=20261219-145';

const INSP_LABEL = { not_inspected: 'Inspection: Pending', approved: 'Inspection: Approved', needs_correction: 'Needs correction', refused: 'Inspection: Refused' };
const INSP_CLASS = { not_inspected: 'warn', approved: 'ok', needs_correction: 'bad', refused: 'bad' };

let view = { eventId: '', q: '', filter: 'all' };

function payChip(r) {
  if (r.payStatus === 'paid') return `<span class="status ok">Paid${r.amount ? ' · ' + money(r.amount) : ''}</span>`;
  // §143: comped is its own neutral state — owes nothing, never "Unpaid".
  if (r.payStatus === 'comped') return `<span class="status neutral">Comped${r.compReason ? ' · ' + esc(r.compReason) : ''}</span>`;
  return `<span class="status warn">Unpaid${r.amount ? ' · ' + money(r.amount) + ' due' : ''}</span>`;
}
function attendanceChip(r) {
  if (r.attendance === 'checked_in') return '<span class="status ok">Checked in</span>';
  if (r.attendance === 'no_show') return '<span class="status bad">No show</span>';
  return '<span class="status neutral">Not checked in</span>';
}
function rowMatches(r) {
  if (view.filter === 'pending' && r.inspection_status === 'approved') return false;
  if (view.filter === 'unpaid' && r.payStatus !== 'unpaid') return false;
  if (view.filter === 'inside' && r.spaceNorm !== 'indoor') return false;
  if (view.filter === 'outside' && r.spaceNorm !== 'outdoor') return false;
  if (view.q) {
    const hay = [r.business, r.name, r.email, r.phone, r.category].map(x => String(x || '').toLowerCase()).join(' ');
    if (!hay.includes(view.q)) return false;
  }
  return true;
}

function cardHtml(r, admin) {
  const insp = r.inspection_status;
  const approved = insp === 'approved';
  // §119 (Scott, Nov 28, 2026): every vendor card, everywhere — the
  // Event Day card carries the banned/warnings chips too.
  // §125 (Scott, Dec 4, 2026): the card also carries the vendor's
  // email + phone and their spot — a vendor emailed the market
  // address under a bare surname ("Welderman") the night before a
  // market and Scott could not tell who it was from this card.
  // The search already matched email/phone; now the card shows
  // them too, and the search box says so.
  const warns = warningsFor(admin, r), ban = banFor(admin, r);
  return `<article class="card vendor" data-row="${esc(r.id)}">
    <div class="vendor-top">
      <div><h3>${esc(r.business || r.name || 'Vendor')}</h3>
      <div class="contact">${esc(r.name || '')}${r.category ? ' · ' + esc(r.category) : ''}${r.space ? ' · ' + esc(r.space) : ''}</div>
      ${(r.email || r.phone) ? `<div class="contact">${esc(r.email || '')}${r.email && r.phone ? ' · ' : ''}${esc(r.phone || '')}</div>` : ''}</div>
      <span class="badge ${r.spaceNorm === 'outdoor' ? 'outside' : r.spaceNorm === 'hallway' ? 'hallway' : 'inside'}">${r.spaceNorm === 'outdoor' ? 'OUTSIDE' : r.spaceNorm === 'hallway' ? 'HALLWAY' : 'INSIDE'}</span>
    </div>
    <div class="chips">
      <span class="status ${INSP_CLASS[insp]}">${INSP_LABEL[insp]}</span>
      ${payChip(r)}
      ${attendanceChip(r)}
      ${ban ? '<span class="status bad">🚫 Banned</span>' : ''}
      ${warns.length ? `<span class="status bad">⚠️ ${warns.length} warning${warns.length > 1 ? 's' : ''} on account</span>` : ''}
      ${r.setup_checkin_at ? `<span class="status neutral">Online check-in ✓${r.setup_arrival_time ? ' · arrives ' + esc(clock(r.setup_arrival_time)) : ''}</span>` : ''}
      ${r.setup_tables ? `<span class="status neutral">Tables: ${esc(r.setup_tables)}</span>` : ''}
    </div>
    ${r.disclosed ? `<p class="note"><strong>Sells:</strong> ${esc(r.disclosed)}</p>` : ''}
    ${r.inspection_notes ? `<p class="note"><strong>Inspection notes:</strong> ${esc(r.inspection_notes)}${r.inspected_by ? ` <span class="muted">— ${esc(r.inspected_by)}</span>` : ''}</p>` : ''}
    <div class="vendor-actions">
      ${approved
        ? (r.attendance === 'checked_in'
          ? `<button class="btn small" data-act="attendance" data-state="clear" data-id="${esc(r.id)}" data-imported="${r.imported ? '1' : '0'}">Undo check-in</button>`
          : `<button class="btn primary small" data-act="attendance" data-state="checked_in" data-id="${esc(r.id)}" data-imported="${r.imported ? '1' : '0'}">Check in</button>`)
        : `<button class="btn primary small" data-act="inspect" data-status="approved" data-id="${esc(r.id)}" data-imported="${r.imported ? '1' : '0'}">Approve inspection</button>`}
      ${r.payStatus === 'unpaid' ? `
      ${admin?.integrations?.stripe ? `<button class="btn small" data-act="resend" data-id="${esc(r.id)}" data-imported="${r.imported ? '1' : '0'}">Resend invoice</button>` : ''}
      <button class="btn primary small" data-act="pay" data-id="${esc(r.id)}" data-imported="${r.imported ? '1' : '0'}">Paid</button>` : ''}
      <button class="btn small ghost" data-act="more" data-id="${esc(r.id)}" data-imported="${r.imported ? '1' : '0'}">More ⋯</button>
    </div>
  </article>`;
}

export function renderEventDay(ctx, root, params = {}) {
  const admin = ctx.state.admin;
  const events = admin.events || [];
  if (!events.length) {
    root.innerHTML = '<p class="eyebrow">Market Day</p><h2 class="display">Event Day</h2><p class="lede">No upcoming markets on the calendar yet.</p>';
    return;
  }
  const wanted = params.event || view.eventId;
  const event = events.find(e => String(e.id) === String(wanted)) || events.find(isToday) || events[0];
  view.eventId = String(event.id);
  if (params.focus !== 'floorplan') { view.q = ''; view.filter = 'all'; }

  root.innerHTML = `
    <p class="eyebrow">${esc(nice(event.date))} · ${esc(event.location || '')}</p>
    <h2 class="display">Event Day</h2>
    <p class="lede" id="v2-day-summary"></p>
    <label class="picker-label">Market date
      <select id="v2-event-picker" class="picker">${events.map(e => `<option value="${esc(e.id)}" ${String(e.id) === String(event.id) ? 'selected' : ''}>${esc(nice(e.date))} — ${esc(marketName(e))}</option>`).join('')}</select>
    </label>
    <div class="search"><input id="v2-search" type="search" placeholder="Search business, name, email or phone…" autocomplete="off" value="${esc(view.q)}"></div>
    <div class="filters" role="group" aria-label="Filter attendees">
      ${[['all', 'All'], ['pending', 'Inspection pending'], ['unpaid', 'Unpaid'], ['inside', 'Inside'], ['outside', 'Outside']].map(([k, t]) => `<button class="chip-btn ${view.filter === k ? 'active' : ''}" data-filter="${k}">${t}</button>`).join('')}
    </div>
    <div id="v2-noshow-slot"></div>
    <div class="vendor-list" id="v2-vendor-list"></div>
    <h3 class="section-title" id="v2-floorplan-title">Floor plan</h3>
    <section class="card fp-card"><div id="v2-floorplan"></div></section>
    <div class="vendor-actions">
      <button class="btn small" id="v2-open-editor">Open the floor plan editor</button>
    </div>
    <p class="note">This is the saved plan, exactly as arranged in the editor — same data, same positions.</p>`;
  root.querySelector('#v2-open-editor').onclick = () => ctx.navigate('flooredit', { event: String(event.id) });

  const draw = () => {
    const fresh = ctx.state.admin;
    const stats = eventStats(fresh, event);
    const summary = root.querySelector('#v2-day-summary');
    if (summary) summary.textContent = `${stats.vendors} vendors · ${stats.checkedIn} checked in · ${stats.inspectionsPending} inspections pending${stats.unpaidCount ? ' · ' + stats.unpaidCount + ' unpaid (' + money(stats.unpaidDue) + ')' : ''}. Tap Approve and the chip updates from the server — no refresh needed.`;
    const notArrived = attendeeRows(fresh, event.id).filter(r => r.attendance !== 'checked_in' && r.attendance !== 'no_show');
    const noshowSlot = root.querySelector('#v2-noshow-slot');
    if (noshowSlot) {
      noshowSlot.innerHTML = notArrived.length ? `<div class="vendor-actions"><button class="btn danger" id="v2-noshow-all">Mark All No-Shows & Cancel (${notArrived.length})</button></div>` : '';
      const nb = noshowSlot.querySelector('#v2-noshow-all');
      if (nb) nb.onclick = () => noshowSheet(notArrived, nb);
    }
    const rows = attendeeRows(fresh, event.id).filter(rowMatches);
    const list = root.querySelector('#v2-vendor-list');
    if (list) list.innerHTML = rows.map(r => cardHtml(r, fresh)).join('') || `<div class="card empty-card">${stats.vendors ? 'No vendors match this search or filter.' : 'No attendees for this date yet.'}</div>`;
    bindCards();
  };

  // One mutation path for the whole screen: server call → re-fetch the
  // payload → re-render from it. Any failure is surfaced, never swallowed.
  const mutate = async (call, okMsg) => {
    try {
      await call();
      await ctx.refreshAdmin();
      draw();
      if (okMsg) ctx.toast(okMsg);
    } catch (e) {
      ctx.toast(e.message, true);
    }
  };
  const setInspection = (row, status, notes) => mutate(
    () => api('inspection', { id: row.id, imported: row.imported, status, notes: notes || '' }),
    status === 'approved' ? 'Inspection approved — check-in is open.' : status === 'not_inspected' ? 'Inspection reset.' : 'Inspection saved.'
  );
  const setAttendance = (row, state) => mutate(
    () => api(row.imported ? 'imported-attendance' : 'attendance', { id: row.id, state }),
    state === 'checked_in' ? 'Vendor checked in.' : state === 'no_show' ? 'Marked as no show.' : 'Attendance cleared.'
  );
  const findRow = (id, imported) => attendeeRows(ctx.state.admin, event.id).find(r => String(r.id) === String(id) && r.imported === imported);

  const noshowSheet = (rows, btn) => {
    ctx.openSheet(`
      <h3 class="sheet-title">Mark all no-shows & cancel</h3>
      <p>These <strong>${rows.length} vendor${rows.length === 1 ? '' : 's'}</strong> have not arrived. Each will be marked as a no-show, their booking for this date cancelled, and emailed that no-show bookings get absolutely no refund. Freed spots will be offered to the waitlist.</p>
      <p class="note">${rows.map(r => esc(r.business || r.name || 'Vendor')).join('<br>')}</p>
      <div class="sheet-actions"><button class="btn" data-sheet-close>Cancel</button><button class="btn danger" id="v2-noshow-send">Mark ${rows.length} no-show${rows.length === 1 ? '' : 's'} & cancel</button></div>`);
    ctx.sheetEl.querySelector('#v2-noshow-send').onclick = () => {
      ctx.closeSheet();
      sendNoshows(null);
    };
    // §145 (Scott, Dec 19, 2026): if any booking in the batch carries
    // a live open Stripe invoice, the server answers
    // needs_invoice_choice first and nothing is marked; the choice
    // sheet asks once for the whole batch (void all / keep all) and
    // this runs again with the choice.
    const sendNoshows = async invoiceChoice => {
      btn.disabled = true;
      btn.textContent = 'Working…';
      try {
        const v = await api('eventday-noshow-all', { event_id: event.id, invoice_choice_prompt: true, ...(invoiceChoice ? { invoice_choice: invoiceChoice } : {}) });
        if (v?.needs_invoice_choice) {
          btn.disabled = false;
          btn.textContent = 'Mark All No-Shows & Cancel (' + rows.length + ')';
          invoiceChoiceSheet(ctx, {
            bodyHtml: `<p><strong>${v.invoice.count} of these bookings</strong> have <strong>open Stripe invoices totalling ${money(v.invoice.amount_due)}</strong>.</p>`,
            voidLabel: 'Void the invoices',
            keepLabel: 'Keep the invoices open',
            abortLabel: "Don't mark no-shows",
            onChoice: choice => sendNoshows(choice)
          });
          return;
        }
        await ctx.refreshAdmin();
        draw();
        ctx.toast('Marked ' + v.count + ' no-show(s), cancelled their bookings and emailed ' + v.emailed + '. Waitlist offers sent for the freed spots.');
      } catch (e) {
        btn.disabled = false;
        btn.textContent = 'Mark All No-Shows & Cancel (' + rows.length + ')';
        ctx.toast(e.message, true);
      }
    };
  };

  const notesSheet = (row, status) => {
    const title = status === 'refused' ? 'Refuse compliance' : 'Needs correction';
    ctx.openSheet(`
      <h3 class="sheet-title">${title}</h3>
      <p><strong>${esc(row.business || row.name || 'Vendor')}</strong></p>
      <p class="note"><strong>Disclosed:</strong> ${esc(row.disclosed || 'Not listed')}<br><strong>Approved to sell:</strong> ${esc(row.approved_products || 'Not specified')}<br><strong>Not approved:</strong> ${esc(row.declined_products || 'None listed')}</p>
      <label class="sheet-field">Inspection notes (required)<textarea id="v2-insp-notes" rows="4" placeholder="What needs fixing?">${esc(row.inspection_notes || '')}</textarea></label>
      <div class="sheet-actions">
        <button class="btn" data-sheet-close>Cancel</button>
        <button class="btn ${status === 'refused' ? 'danger' : 'primary'}" id="v2-insp-save">Save inspection</button>
      </div>`);
    ctx.sheetEl.querySelector('#v2-insp-save').onclick = () => {
      const notes = ctx.sheetEl.querySelector('#v2-insp-notes').value.trim();
      if (!notes) { ctx.toast('Enter inspection notes first.', true); return; }
      ctx.closeSheet();
      setInspection(row, status, notes);
    };
  };

  // §126 (Scott, Dec 4, 2026): a Cancel booking row on the Event
  // Day More sheet. A vendor emailed the night before a market
  // that she had Covid and could not come; the sheet offered
  // inspection, no-show, warning and ban — but no plain cancel.
  // Same flow as the Attendees screen's Cancel vendor: a reason
  // is required (it goes in the vendor's email), the server
  // releases the spot, stores the reason, emails the vendor the
  // cancellation confirmation and offers the freed spot to the
  // waitlist (the booking action's scanWaitlist).
  const cancelSheet = row => {
    ctx.openSheet(`
      <h3 class="sheet-title">Cancel booking</h3>
      <p><strong>${esc(row.business || row.name || 'Vendor')}</strong><br>${esc(nice(event.date))}</p>
      <form id="v2-ed-cancel-form">
        <label class="sheet-field">Reason for cancellation (included in the email)<textarea name="reason" rows="3" maxlength="2000" required placeholder="Example: Vendor is ill and cannot attend"></textarea></label>
        <p class="note">Saving releases the space, stores the reason, emails the vendor a cancellation confirmation and offers the freed spot to the waitlist.</p>
        <div class="sheet-actions"><button type="button" class="btn" data-sheet-close>Keep vendor</button><button class="btn danger">Cancel booking &amp; email confirmation</button></div>
      </form>`);
    ctx.sheetEl.querySelector('#v2-ed-cancel-form').onsubmit = e => {
      e.preventDefault();
      const reason = new FormData(e.target).get('reason');
      ctx.closeSheet();
      submitCancel(reason, null);
    };
    // §145 (Scott, Dec 19, 2026): same invoice question as the
    // Attendees cancel — the first call carries invoice_choice_prompt;
    // a needs_invoice_choice answer means nothing is cancelled yet,
    // the choice sheet asks void-or-keep, and this runs again with
    // the choice. No open invoice → the first call completes as the
    // old mutate() flow did.
    const submitCancel = async (reason, invoiceChoice) => {
      const call = () => row.imported
        ? api('imported-attendance', { id: row.id, state: 'remove', reason, invoice_choice_prompt: true, ...(invoiceChoice ? { invoice_choice: invoiceChoice } : {}) })
        : api('booking', { id: row.id, status: 'cancelled', reason, invoice_choice_prompt: true, ...(invoiceChoice ? { invoice_choice: invoiceChoice } : {}) });
      if (invoiceChoice) { mutate(call, 'Vendor cancelled and cancellation email queued.'); return; }
      try {
        const out = await call();
        if (out?.needs_invoice_choice) {
          invoiceChoiceSheet(ctx, {
            bodyHtml: `<p><strong>${esc(row.business || row.name || 'Vendor')}</strong> has an <strong>open Stripe invoice for ${money(out.invoice.amount_due)}</strong> on this booking.</p>`,
            onChoice: choice => submitCancel(reason, choice)
          });
          return;
        }
        await ctx.refreshAdmin();
        draw();
        ctx.toast('Vendor cancelled and cancellation email queued.');
      } catch (e) { ctx.toast(e.message, true); }
    };
  };

  // §143 (Scott, Dec 17, 2026): the unpaid card's Paid button — the
  // same record-payment sheet the Attendees screen and the Invoice
  // Center use (api 'vendor-payment'), prefilled with the balance
  // due; the method list carries no 'GoDaddy Invoice' (§141).
  const paySheet = row => {
    ctx.openSheet(`
      <h3 class="sheet-title">Record payment</h3>
      <p><strong>${esc(row.business || row.name || 'Vendor')}</strong><br>${esc(nice(event.date))}</p>
      <form id="v2-ed-pay-form">
        <label class="sheet-field">Amount ($)<input name="amount" type="number" min="0.01" step="0.01" value="${(row.amount / 100).toFixed(2)}" required></label>
        <label class="sheet-field">Payment method<select name="payment_method"><option>GoDaddy Payments</option><option>Stripe</option><option>PayPal</option><option>Cash</option><option>Check</option><option>Other</option></select></label>
        <label class="sheet-field">Note<input name="note" placeholder="Optional note or transaction reference"></label>
        <div class="sheet-actions"><button type="button" class="btn" data-sheet-close>Cancel</button><button class="btn primary">Record payment &amp; mark paid</button></div>
      </form>`);
    ctx.sheetEl.querySelector('#v2-ed-pay-form').onsubmit = e => {
      e.preventDefault();
      const f = new FormData(e.target);
      ctx.closeSheet();
      mutate(() => api('vendor-payment', {
        application_id: row.imported ? row.id : row.application_id,
        source: row.imported ? 'pdf' : 'application',
        imported_attendee_id: row.imported ? row.id : null,
        booking_id: row.imported ? null : row.id,
        amount: Number(f.get('amount')),
        payment_method: f.get('payment_method'),
        note: f.get('note')
      }), 'Payment recorded and vendor marked paid.');
    };
  };

  // §143: Resend invoice — the server re-sends the SAME Stripe
  // invoice when one exists and creates-and-sends otherwise; the
  // toast names the address it went to.
  const resendInvoice = async row => {
    try {
      const v = await api('stripe-resend', { id: row.id, imported: row.imported });
      await ctx.refreshAdmin();
      draw();
      ctx.toast(v.created ? 'Invoice sent to ' + (v.email || 'the vendor') + '.' : 'Invoice re-sent to ' + (v.email || 'the vendor') + '.');
    } catch (e) { ctx.toast(e.message, true); }
  };

  // §143: comp sheets — Mark as comped (reason required) and Undo
  // comp, shared shape with the Attendees screen's copies.
  const compSheet = row => {
    ctx.openSheet(`
      <h3 class="sheet-title">Mark as comped</h3>
      <p><strong>${esc(row.business || row.name || 'Vendor')}</strong><br>${esc(nice(event.date))} · ${money(row.amount)} due</p>
      <form id="v2-ed-comp-form">
        <label class="sheet-field">Reason for the comp (required — shows on the vendor's card)<textarea name="reason" rows="2" maxlength="200" required placeholder="Example: Moved from a rained-out date"></textarea></label>
        <p class="note">Comping means this vendor owes nothing for this date: the Unpaid chip becomes a Comped chip, payment reminders and the 24-hour auto-cancel skip them, and any live Stripe invoice for this booking is voided. A monthly invoice that already covers this date is not changed — adjust it from Monthly Billing if needed.</p>
        <div class="sheet-actions"><button type="button" class="btn" data-sheet-close>Cancel</button><button class="btn primary">Mark as comped</button></div>
      </form>`);
    ctx.sheetEl.querySelector('#v2-ed-comp-form').onsubmit = e => {
      e.preventDefault();
      const reason = new FormData(e.target).get('reason');
      ctx.closeSheet();
      mutate(() => api('mark-comped', { id: row.id, imported: row.imported, reason }),
        (row.business || row.name || 'Vendor') + ' marked comped — nothing due for this date.');
    };
  };
  const undoComp = row => mutate(
    () => api('undo-comp', { id: row.id, imported: row.imported }),
    'Comp removed — ' + (row.business || row.name || 'Vendor') + ' shows as unpaid again.');
  // §143: Mark unpaid — the correction for a paid stamp with no
  // money behind it (bookings only; the server refuses when real
  // payments are recorded).
  const markUnpaidSheet = row => {
    ctx.openSheet(`
      <h3 class="sheet-title">Mark unpaid</h3>
      <p><strong>${esc(row.business || row.name || 'Vendor')}</strong><br>${esc(nice(event.date))} · shows Paid · ${money(row.amount)}</p>
      <p class="note">Use this only when the Paid stamp is wrong and no payment was actually received. The booking goes back to approved/unpaid and the correction is written to the audit log. If payments are recorded for this booking, the server refuses and the payment record has to be corrected instead.</p>
      <div class="sheet-actions"><button class="btn" data-sheet-close>Keep as paid</button><button class="btn danger" id="v2-ed-unpaid-go">Mark unpaid</button></div>`);
    ctx.sheetEl.querySelector('#v2-ed-unpaid-go').onclick = () => {
      ctx.closeSheet();
      mutate(() => api('mark-unpaid', { id: row.id }), 'Paid stamp corrected — booking is unpaid again.');
    };
  };

  const moreSheet = row => {
    const insp = row.inspection_status;
    // §119: the Event Day More sheet carries the discipline rows and
    // the warning history too (shared discipline.js sheets).
    const warns = warningsFor(ctx.state.admin, row), ban = banFor(ctx.state.admin, row);
    const discRefresh = async () => { await ctx.refreshAdmin(); draw(); };
    ctx.openSheet(`
      <h3 class="sheet-title">${esc(row.business || row.name || 'Vendor')}</h3>
      <p class="note">${esc(row.name || '')}${row.category ? ' · ' + esc(row.category) : ''} · ${row.spaceNorm === 'outdoor' ? 'Outside' : row.spaceNorm === 'hallway' ? 'Hallway' : 'Inside'}</p>
      <div class="sheet-menu">
        ${insp !== 'approved' ? `<button class="menu-item" data-more-act="approve"><span><b>Approve inspection</b><span>Marks the booth compliant and opens check-in</span></span><span class="chev">›</span></button>` : ''}
        ${insp !== 'needs_correction' ? `<button class="menu-item" data-more-act="needs_correction"><span><b>Needs correction</b><span>Requires a note for the vendor</span></span><span class="chev">›</span></button>` : ''}
        ${insp !== 'refused' ? `<button class="menu-item" data-more-act="refused"><span><b>Refused compliance</b><span>Requires a note; vendor stays flagged</span></span><span class="chev">›</span></button>` : ''}
        ${insp !== 'not_inspected' ? `<button class="menu-item" data-more-act="reset"><span><b>Reset inspection</b><span>Back to pending</span></span><span class="chev">›</span></button>` : ''}
        ${row.attendance !== 'no_show' ? `<button class="menu-item" data-more-act="no_show"><span><b>Mark no show</b><span>Vendor did not arrive</span></span><span class="chev">›</span></button>` : ''}
        ${row.attendance !== 'not_marked' ? `<button class="menu-item" data-more-act="clear"><span><b>Clear attendance</b><span>Neither checked in nor no show</span></span><span class="chev">›</span></button>` : ''}
        <button class="menu-item" data-more-act="cancel"><span><b>Cancel booking</b><span>Releases the spot to the waitlist and emails the vendor</span></span><span class="chev">›</span></button>
        <button class="menu-item" data-more-act="warn"><span><b>Pack-up warning</b><span>Emails a written warning — stays on their account</span></span><span class="chev">›</span></button>
        ${ban
          ? `<button class="menu-item" data-more-act="unban"><span><b>Unban vendor</b><span>Lifts the ban — cancelled bookings are not restored</span></span><span class="chev">›</span></button>`
          : `<button class="menu-item" data-more-act="ban"><span><b>Ban vendor</b><span>Emails the ban, cancels future bookings, no refunds</span></span><span class="chev">›</span></button>`}
        ${row.payStatus === 'unpaid' ? `<button class="menu-item" data-more-act="comp"><span><b>Mark as comped</b><span>Owes nothing for this date — stops payment reminders</span></span><span class="chev">›</span></button>` : ''}
        ${row.payStatus === 'comped' ? `<button class="menu-item" data-more-act="uncomp"><span><b>Undo comp</b><span>Back to unpaid — the vendor owes for this date again</span></span><span class="chev">›</span></button>` : ''}
        ${!row.imported && row.payStatus === 'paid' ? `<button class="menu-item" data-more-act="mark-unpaid"><span><b>Mark unpaid</b><span>Correct a Paid stamp when no payment was received</span></span><span class="chev">›</span></button>` : ''}
      </div>
      ${warningsHistoryHtml(warns)}`);
    ctx.sheetEl.querySelectorAll('[data-more-act]').forEach(b => b.onclick = () => {
      const act = b.dataset.moreAct;
      if (act === 'cancel') { cancelSheet(row); return; }
      if (act === 'comp') { compSheet(row); return; }
      if (act === 'uncomp') { ctx.closeSheet(); undoComp(row); return; }
      if (act === 'mark-unpaid') { markUnpaidSheet(row); return; }
      if (act === 'warn') { warnSheet(ctx, row, { subtitle: nice(event.date), refresh: discRefresh }); return; }
      if (act === 'ban') { banSheet(ctx, row, { refresh: discRefresh }); return; }
      if (act === 'unban') { unbanSheet(ctx, row, ban, { refresh: discRefresh }); return; }
      ctx.closeSheet();
      if (act === 'approve') setInspection(row, 'approved', '');
      else if (act === 'reset') setInspection(row, 'not_inspected', '');
      else if (act === 'needs_correction' || act === 'refused') notesSheet(row, act);
      else if (act === 'no_show') setAttendance(row, 'no_show');
      else if (act === 'clear') setAttendance(row, 'clear');
    });
  };

  function bindCards() {
    root.querySelectorAll('[data-act]').forEach(btn => btn.onclick = () => {
      const row = findRow(btn.dataset.id, btn.dataset.imported === '1');
      if (!row) { ctx.toast('That vendor is no longer on the list — reloading.', true); ctx.refreshAdmin().then(draw); return; }
      if (btn.dataset.act === 'inspect') setInspection(row, btn.dataset.status, '');
      else if (btn.dataset.act === 'attendance') setAttendance(row, btn.dataset.state);
      else if (btn.dataset.act === 'pay') paySheet(row);
      else if (btn.dataset.act === 'resend') resendInvoice(row);
      else if (btn.dataset.act === 'more') moreSheet(row);
    });
  }

  root.querySelector('#v2-event-picker').onchange = e => ctx.navigate('event-day', { event: e.target.value });
  const search = root.querySelector('#v2-search');
  search.oninput = () => { view.q = search.value.trim().toLowerCase(); draw(); };
  root.querySelectorAll('[data-filter]').forEach(b => b.onclick = () => {
    view.filter = b.dataset.filter;
    root.querySelectorAll('[data-filter]').forEach(x => x.classList.toggle('active', x === b));
    draw();
  });

  draw();
  renderSavedFloorPlan(root.querySelector('#v2-floorplan'), event.id);
  if (params.focus === 'floorplan') {
    setTimeout(() => root.querySelector('#v2-floorplan-title')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
  }
}
