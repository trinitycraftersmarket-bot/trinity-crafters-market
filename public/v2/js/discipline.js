// Vendor discipline — written pack-up warnings, bans and unbans
// (§115, Scott, Nov 28, 2026), shared by every vendor card (§118,
// same day: "I did say every vendor card" — built for the Attendees
// card first, then the Archived Events cards). Warnings and bans ride
// the admin payload (vendorWarnings / bans) and match a card row to
// its vendor by vendor_id, then email, then phone — the same identity
// keys the server enforces with — so a warning shows on the vendor's
// card at EVERY event, with its why. A ban cancels the vendor's
// future bookings with NO refunds; unban lifts the ban only.
import { api, esc, money, nice } from './api.js?v=20261219-148';

const cleanEmail = s => String(s || '').replace(/,+\s*$/, '').trim().toLowerCase();
const digits = s => String(s || '').replace(/\D/g, '');
export const warningsFor = (admin, r) => ((admin || {}).vendorWarnings || []).filter(w =>
  (r.vendor_id && w.vendor_id && String(w.vendor_id) === String(r.vendor_id)) ||
  (cleanEmail(r.email) && w.email && cleanEmail(w.email) === cleanEmail(r.email)) ||
  (digits(r.phone) && w.phone && digits(w.phone) === digits(r.phone)));
export const banFor = (admin, r) => ((admin || {}).bans || []).find(b => b.active && (
  (r.user_id && b.user_id && String(b.user_id) === String(r.user_id)) ||
  (cleanEmail(r.email) && b.email && cleanEmail(b.email) === cleanEmail(r.email)) ||
  (digits(r.phone) && b.phone && digits(w.phone) === digits(r.phone)))) || null;

export const warningsHistoryHtml = warns => warns.length
  ? `<div class="note"><p><strong>⚠️ Warnings on their account (${warns.length}):</strong></p><ul>${warns.map(w => `<li><strong>${esc(nice(w.event_date || w.created_at))}</strong> — ${esc(w.note || '')}${w.created_by ? `<br>Issued by ${esc(w.created_by)}` : ''}</li>`).join('')}</ul></div>`
  : '';

export function warnSheet(ctx, r, { subtitle = '', refresh } = {}) {
  ctx.openSheet(`
    <h3 class="sheet-title">Pack-up warning</h3>
    <p><strong>${esc(r.business || r.name || 'Vendor')}</strong>${subtitle ? `<br>${esc(subtitle)}` : ''}</p>
    <form id="v2-disc-warn-form">
      <label class="sheet-field">Why — what happened (stays on their account; the email is the standard warning letter)<textarea name="note" rows="3" maxlength="2000" required>Packed up and left before the market ended.</textarea></label>
      <p class="note">Saving emails the vendor the official warning letter and records this warning — with your note — on their account, where it shows on their card at every future market.</p>
      <div class="sheet-actions"><button type="button" class="btn" data-sheet-close>Never mind</button><button class="btn danger">Send warning &amp; save to account</button></div>
    </form>`);
  ctx.sheetEl.querySelector('#v2-disc-warn-form').onsubmit = async e => {
    e.preventDefault();
    const note = new FormData(e.target).get('note');
    ctx.closeSheet();
    try {
      const out = await api('vendor-warn', { id: r.id, imported: r.imported, note });
      if (refresh) await refresh();
      ctx.toast(out.emailed
        ? 'Warning emailed to ' + (r.business || r.name) + ' and saved on their account.'
        : 'Warning saved on their account — no valid email on file to send it to.');
    } catch (err) { ctx.toast(err.message, true); }
  };
}

export function banSheet(ctx, r, { refresh } = {}) {
  ctx.openSheet(`
    <h3 class="sheet-title">Ban vendor</h3>
    <p><strong>${esc(r.business || r.name || 'Vendor')}</strong></p>
    <form id="v2-disc-ban-form">
      <label class="sheet-field">Reason (included in the email to the vendor)<textarea name="reason" rows="3" maxlength="2000" required placeholder="Why is this vendor banned?"></textarea></label>
      <p class="note">Saving bans the vendor, emails them the ban with this reason, cancels ALL their future bookings and releases those spaces. No refunds are issued for the cancelled bookings. If the ban is later lifted, cancelled bookings are not restored.</p>
      <div class="sheet-actions"><button type="button" class="btn" data-sheet-close>Keep vendor</button><button class="btn danger">Ban vendor &amp; email them</button></div>
    </form>`);
  ctx.sheetEl.querySelector('#v2-disc-ban-form').onsubmit = async e => {
    e.preventDefault();
    const reason = new FormData(e.target).get('reason');
    ctx.closeSheet();
    submitBan(reason, null);
  };
  // §145 (Scott, Dec 19, 2026): if any booking this ban will cancel
  // carries a live open Stripe invoice, the server answers
  // needs_invoice_choice first; the choice sheet asks once for the
  // whole ban and this call runs again with the choice.
  async function submitBan(reason, invoiceChoice) {
    try {
      const out = await api('ban-vendor', { id: r.id, imported: r.imported, reason, invoice_choice_prompt: true, ...(invoiceChoice ? { invoice_choice: invoiceChoice } : {}) });
      if (out?.needs_invoice_choice) {
        invoiceChoiceSheet(ctx, {
          bodyHtml: `<p><strong>${esc(r.business || r.name || 'Vendor')}</strong> has <strong>${out.invoice.count} open Stripe invoice${out.invoice.count === 1 ? '' : 's'} totalling ${money(out.invoice.amount_due)}</strong> on the future bookings this ban will cancel.</p>`,
          voidLabel: 'Void the invoices',
          keepLabel: 'Keep the invoices open',
          abortLabel: "Don't ban",
          onChoice: choice => submitBan(reason, choice)
        });
        return;
      }
      if (refresh) await refresh();
      ctx.toast('Vendor banned' + (out.emailed ? ' and emailed' : ' (no valid email on file)') + '. ' + out.cancelled + ' future booking' + (out.cancelled === 1 ? '' : 's') + ' cancelled, no refunds.');
    } catch (err) { ctx.toast(err.message, true); }
  }
}

// §145 (Scott, Dec 19, 2026): the cancel-time invoice question, shared
// by every interactive organizer cancel (booking cancel, imported
// remove, mass no-show, ban). When the server answers
// needs_invoice_choice, NOTHING has been cancelled yet — this sheet
// asks the one question, "Void the open Stripe invoice, or keep it
// open?", with Void first, biggest and danger-styled (the preselected
// default), and onChoice re-runs the caller's cancel with the choice.
// Closing the sheet without choosing cancels nothing.
export function invoiceChoiceSheet(ctx, { bodyHtml, voidLabel = 'Void the invoice', keepLabel = 'Keep the invoice open', abortLabel = "Don't cancel", onChoice }) {
  ctx.openSheet(`
    <h3 class="sheet-title">Open Stripe invoice</h3>
    ${bodyHtml}
    <p><strong>The cancellation has NOT happened yet.</strong> It goes ahead either way — your choice is only about the invoice:</p>
    <div class="sheet-actions stack">
      <button class="btn danger big" id="v2-inv-choice-void">${esc(voidLabel)}</button>
      <button class="btn big" id="v2-inv-choice-keep">${esc(keepLabel)}</button>
      <button class="btn" data-sheet-close>${esc(abortLabel)}</button>
    </div>
    <p class="note"><strong>Void</strong> (the usual choice) cancels the invoice in Stripe so it can never be paid. <strong>Keep it open</strong> only when the vendor still owes this money — the invoice stays payable in Stripe, and your choice is written to the audit log.</p>`);
  ctx.sheetEl.querySelector('#v2-inv-choice-void').onclick = () => { ctx.closeSheet(); onChoice('void'); };
  ctx.sheetEl.querySelector('#v2-inv-choice-keep').onclick = () => { ctx.closeSheet(); onChoice('keep'); };
}

export function unbanSheet(ctx, r, ban, { refresh } = {}) {
  ctx.openSheet(`
    <h3 class="sheet-title">Unban vendor</h3>
    <p><strong>${esc(r.business || r.name || 'Vendor')}</strong></p>
    <p class="note">This lifts the ban so the vendor can book again — use it if the ban was placed in error. Bookings cancelled when the ban was placed are NOT restored; the vendor books fresh. The ban record stays on file, marked inactive.</p>
    <div class="sheet-actions"><button type="button" class="btn" data-sheet-close>Keep the ban</button><button class="btn danger" id="v2-disc-unban-go">Unban vendor</button></div>`);
  ctx.sheetEl.querySelector('#v2-disc-unban-go').onclick = async () => {
    ctx.closeSheet();
    try {
      await api('ban', { id: ban.id, active: false });
      if (refresh) await refresh();
      ctx.toast('Ban lifted for ' + (r.business || r.name) + '.');
    } catch (e) { ctx.toast(e.message, true); }
  };
}
