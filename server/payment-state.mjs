// §143 (Scott, Dec 17, 2026) — payment-state corrections and comps.
//
// Two organizer tools live here, behind thin api.mjs actions:
//
// MARK UNPAID ('payment stamp corrected'): Verde Soap & Candle Co's
// booking showed "Paid · $55" though she never paid. Every legitimate
// path that stamps a booking paid writes a vendor_payments ledger row
// or settles a Stripe invoice; this correction is the way back when a
// stamp has NEITHER behind it. It refuses when money is actually
// recorded (ledger rows, or a Stripe invoice Stripe itself reports
// paid) — those are corrected through the payment records, not here.
//
// MARK AS COMPED ('marked comped' / 'comp undone'): the market had
// no comp concept at all, so a vendor Scott comped (moved, rained
// out, on the house) still showed Unpaid and got chased by every
// reminder. Storage follows each table's existing domain:
//   * bookings — workflow status is NOT a payment state (the booking
//     action's transition map, counts, the waitlist all key on it),
//     so a comp is a flag: comped_at + comp_reason. The booking keeps
//     its spot and its workflow status; a held booking comes off hold
//     (approved, hold cleared) because there is nothing left to pay.
//   * imported_attendees — payment_status IS the payment state, so
//     the comp is a value: payment_status='comped', with the prior
//     value kept in comp_prev_status so Undo restores it exactly.
//     Every existing consumer compares payment_status to 'paid' or
//     'unpaid', so 'comped' fails safe (never paid, never due) in
//     code this build did not touch.
// Comping voids a live Stripe invoice first (§138 helper — a paid
// invoice refuses the comp instead), and comping a record with real
// payments recorded is refused. A monthly invoice that already
// covers a comped booking's date is NOT mutated here — the vendor's
// monthly bill stays Scott's to adjust via Edit Charges.
import {audit} from './core.mjs';
import {stripeConfigured,stripeInvoiceStatus,voidStripeInvoiceOnCancel} from './stripe.mjs';

const ensured=new WeakSet();
export async function ensureCompColumns(sql){
 if(ensured.has(sql))return;
 await sql`alter table market.bookings add column if not exists comped_at timestamptz, add column if not exists comp_reason text`;
 await sql`alter table market.imported_attendees add column if not exists comp_reason text, add column if not exists comp_prev_status text`;
 ensured.add(sql);
}

// Fail-closed Stripe check shared by the guards: when a record's
// reference is a Stripe invoice id and Stripe is connected, a stamp
// is only corrected/comped once Stripe itself says the invoice is
// NOT paid. An unreadable invoice blocks the action (retry-able)
// rather than letting a real payment be papered over.
async function assertStripeInvoiceNotPaid(ref,what){
 if(!ref||!/^in_/i.test(String(ref))||!stripeConfigured())return;
 const status=await stripeInvoiceStatus(ref);
 if(status==='paid')throw Error(what+' is already paid in Stripe, so it cannot be changed here. Handle the payment in Stripe / the Payment Log instead.');
 if(!status)throw Error('The linked Stripe invoice could not be read, so nothing was changed. Check the Stripe connection and try again.');
}

export async function markBookingUnpaid(sql,actor,bookingId){
 await ensureCompColumns(sql);
 const [b]=await sql`select id,status,payment_reference,payment_method from market.bookings where id=${bookingId}`;
 if(!b)throw Error('Booking not found.');
 if(b.status!=='paid')throw Error('That booking is not marked paid.');
 const [pays]=await sql`select count(*)::int n from market.vendor_payments where booking_id=${b.id}`;
 if(Number(pays?.n||0)>0)throw Error('This booking has payments recorded in the Payment Log, so it cannot be marked unpaid here. Correct the payment record instead.');
 await assertStripeInvoiceNotPaid(b.payment_reference,'This booking\u2019s Stripe invoice');
 await sql.begin(async tx=>{
  await tx`update market.bookings set status='approved',paid_at=null,payment_reference=null,payment_method=null,hold_until=null where id=${b.id}`;
  await audit(tx,actor,'payment stamp corrected',{id:b.id,was_status:'paid',payment_method:b.payment_method||null,payment_reference:b.payment_reference||null});
 });
 return {id:b.id,status:'approved'};
}

export async function markComped(sql,actor,{kind,id,reason}={}){
 await ensureCompColumns(sql);
 const why=String(reason||'').trim().slice(0,200);
 if(!why)throw Error('Give a short reason for the comp (it shows on the vendor\u2019s card).');
 if(kind==='booking'){
  const [b]=await sql`select id,status,invoice_reference,comped_at from market.bookings where id=${id}`;
  if(!b)throw Error('Booking not found.');
  if(b.comped_at)throw Error('That booking is already comped.');
  if(b.status==='paid')throw Error('That booking is marked paid — a comp is for a vendor who still owes. If the paid stamp is wrong, use Mark unpaid first.');
  if(!['approved','held'].includes(b.status))throw Error('Only an active booking can be marked comped.');
  const [pays]=await sql`select count(*)::int n from market.vendor_payments where booking_id=${b.id}`;
  if(Number(pays?.n||0)>0)throw Error('This booking has recorded payments and cannot be comped.');
  await assertStripeInvoiceNotPaid(b.invoice_reference,'This booking\u2019s Stripe invoice');
  await sql.begin(async tx=>{
   await tx`update market.bookings set comped_at=now(),comp_reason=${why},status=case when status='held' then 'approved' else status end,hold_until=null where id=${b.id}`;
   await audit(tx,actor,'marked comped',{id:b.id,reason:why});
  });
  if(b.invoice_reference)await voidStripeInvoiceOnCancel(sql,actor,b.invoice_reference,{id:b.id,comped:true});
  return {id:b.id,comped:true};
 }
 if(kind==='imported'){
  const [i]=await sql`select id,payment_status,stripe_invoice_id,cancelled from market.imported_attendees where id=${id}`;
  if(!i)throw Error('Vendor record not found.');
  if(i.cancelled)throw Error('That vendor is cancelled for this date.');
  if(i.payment_status==='comped')throw Error('That record is already comped.');
  if(i.payment_status==='paid')throw Error('That record is marked paid — a comp is for a vendor who still owes. If the paid stamp is wrong, mark it unpaid from the Invoice Center first.');
  const [pays]=await sql`select count(*)::int n from market.vendor_payments where imported_attendee_id=${i.id}`;
  if(Number(pays?.n||0)>0)throw Error('This record has recorded payments and cannot be comped.');
  await assertStripeInvoiceNotPaid(i.stripe_invoice_id,'This vendor\u2019s Stripe invoice');
  await sql.begin(async tx=>{
   await tx`update market.imported_attendees set comp_prev_status=${i.payment_status||null},payment_status='comped',comp_reason=${why} where id=${i.id}`;
   await audit(tx,actor,'marked comped',{id:i.id,imported:true,reason:why});
  });
  if(i.stripe_invoice_id)await voidStripeInvoiceOnCancel(sql,actor,i.stripe_invoice_id,{id:i.id,imported:true,comped:true});
  return {id:i.id,comped:true};
 }
 throw Error('Choose a booking or an imported record.');
}

export async function undoComp(sql,actor,{kind,id}={}){
 await ensureCompColumns(sql);
 if(kind==='booking'){
  const [b]=await sql`select id,comped_at,comp_reason from market.bookings where id=${id}`;
  if(!b)throw Error('Booking not found.');
  if(!b.comped_at)throw Error('That booking is not comped.');
  await sql.begin(async tx=>{
   await tx`update market.bookings set comped_at=null,comp_reason=null where id=${b.id}`;
   await audit(tx,actor,'comp undone',{id:b.id,reason:b.comp_reason||null});
  });
  return {id:b.id,comped:false};
 }
 if(kind==='imported'){
  const [i]=await sql`select id,payment_status,comp_prev_status,comp_reason from market.imported_attendees where id=${id}`;
  if(!i)throw Error('Vendor record not found.');
  if(i.payment_status!=='comped')throw Error('That record is not comped.');
  const restored=['unpaid','monthly'].includes(i.comp_prev_status)?i.comp_prev_status:'unpaid';
  await sql.begin(async tx=>{
   await tx`update market.imported_attendees set payment_status=${restored},comp_reason=null,comp_prev_status=null where id=${i.id}`;
   await audit(tx,actor,'comp undone',{id:i.id,imported:true,reason:i.comp_reason||null,restored});
  });
  return {id:i.id,comped:false,restored};
 }
 throw Error('Choose a booking or an imported record.');
}
