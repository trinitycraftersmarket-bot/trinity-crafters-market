// Event Day screen: the attendee list for one market date, with inspection
// and check-in — the daily driver, and the flow whose stale labels started
// the rebuild. The rule that fixes it (audit §5): a mutation is a server
// call, then a FULL re-fetch of the admin payload, then a re-render from
// that fresh data. This screen never edits a local copy of a row, so what
// it shows is always what the server has — and it survives a reload,
// because a reload does the same fetch.
import { api, esc, money, nice, clock, marketName, isToday } from './api.js?v=20261204-131';
import { attendeeRows, eventStats } from './data.js?v=20261204-131';
import { renderSavedFloorPlan } from './floorplan.js?v=20261204-131';
import { warningsFor, banFor, warningsHistoryHtml, warnSheet, banSheet, unbanSheet } from './discipline.js?v=20261204-131';

const INSP_LABEL = { not_inspected: 'Inspection: Pending', approved: 'Inspection: Approved', needs_correction: 'Needs correction', refused: 'Inspection: Refused' };
const INSP_CLASS = { not_inspected: 'warn', approved: 'ok', needs_correction: 'bad', refused: 'bad' };

let view = { eventId: '', q: '', filter: 'all' };

function payChip(r) {
  if (r.payStatus === 'paid') return `<span class="status ok">Paid${r.amount ? ' · ' + money(r.amount) : ''}</span>`;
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
    ctx.sheetEl.querySelector('#v2-noshow-send').onclick = async () => {
      ctx.closeSheet();
      btn.disabled = true;
      btn.textContent = 'Working…';
      try {
        const v = await api('eventday-noshow-all', { event_id: event.id });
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
      mutate(() => row.imported
        ? api('imported-attendance', { id: row.id, state: 'remove', reason })
        : api('booking', { id: row.id, status: 'cancelled', reason }),
        'Vendor cancelled and cancellation email queued.');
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
      </div>
      ${warningsHistoryHtml(warns)}`);
    ctx.sheetEl.querySelectorAll('[data-more-act]').forEach(b => b.onclick = () => {
      const act = b.dataset.moreAct;
      if (act === 'cancel') { cancelSheet(row); return; }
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
