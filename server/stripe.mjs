// Stripe invoicing (Dec 17, 2026 — Scott: "take out the PayPal invoice
// thing first and replace it with the stripe"). Replaces the PayPal
// Invoicing integration end to end:
//   * booth-fee invoices for approved bookings (create + finalize +
//     send; Stripe emails the vendor, who pays by card on Stripe's
//     hosted invoice page),
//   * monthly-billing invoices for regulars (a Stripe invoice per
//     monthly vendor_invoice, created from the Monthly Billing screen —
//     recurring monthly invoices, NOT a Stripe subscription: the
//     codebase already models monthly billing as one vendor_invoices
//     row per vendor per period, so Stripe mirrors that row),
//   * imported-attendee invoices (same create/send, id stored on the
//     attendee row),
//   * payment settlement: the Stripe webhook (api.mjs action
//     'stripe-webhook') and the organizer "Check Stripe payment" sync
//     both land here, and on invoice.paid the matching booking /
//     imported attendee / monthly invoice is marked PAID — Scott's
//     hard requirement (Dec 17, 2026).
// The Stripe account is the SEASTIDE Stripe account, so vendor-facing
// copy says the invoice and card charge will show Seastide
// (SEASTIDE_NOTE below is the one wording source).
// Env-gated: STRIPE_SECRET_KEY turns it on; STRIPE_WEBHOOK_SECRET
// verifies webhook signatures. No stripe npm package — plain fetch
// with form-encoded bodies, like the PayPal client it replaces.
import {createHmac,timingSafeEqual} from 'node:crypto';
import {audit} from './core.mjs';

export const SEASTIDE_NOTE='Trinity Crafters Market is a Seastide Co. — your invoice and card charge will show Seastide.';
export const stripeConfigured=()=>!!process.env.STRIPE_SECRET_KEY;
const STRIPE_API='https://api.stripe.com';

// Stripe speaks application/x-www-form-urlencoded with bracketed keys
// (items[0][amount], metadata[booking_id]).
function formEncode(value,prefix,out){
 if(value===undefined||value===null)return out;
 if(Array.isArray(value)){value.forEach((v,i)=>formEncode(v,`${prefix}[${i}]`,out));return out;}
 if(typeof value==='object'){for(const [k,v] of Object.entries(value))formEncode(v,prefix?`${prefix}[${k}]`:k,out);return out;}
 out.push(encodeURIComponent(prefix)+'='+encodeURIComponent(String(value)));
 return out;
}
export async function stripeRequest(path,{method='GET',form}={}){
 if(!stripeConfigured())throw Error('Stripe invoicing is not connected yet.');
 const r=await fetch(STRIPE_API+path,{method,headers:{Authorization:'Bearer '+process.env.STRIPE_SECRET_KEY,...(form?{'Content-Type':'application/x-www-form-urlencoded'}:{})},body:form?formEncode(form,'',[]).join('&'):undefined,signal:AbortSignal.timeout(12000)});
 const v=await r.json().catch(()=>({}));
 if(!r.ok){const detail=String(v?.error?.message||'Unknown Stripe error').slice(0,600);console.error('Stripe request failed',r.status,detail);throw Error('Stripe '+r.status+': '+detail);}
 return v;
}

// Lazy columns (the codebase's runtime-ALTER pattern): the Stripe
// customer id lives on the application; Stripe invoice ids for
// imported attendees and monthly invoices live on those rows (bookings
// reuse invoice_reference, exactly where the PayPal invoice id lived).
let columnsReady=false;
export async function ensureStripeColumns(sql){
 if(columnsReady)return;
 await sql`alter table market.applications add column if not exists stripe_customer_id text`;
 await sql`alter table market.imported_attendees add column if not exists stripe_invoice_id text`;
 await sql`alter table market.vendor_invoices add column if not exists stripe_invoice_id text`;
 columnsReady=true;
}

// One Stripe Customer per vendor: reuse the id stored on the
// application when present, else find by email in Stripe, else create.
export async function findOrCreateStripeCustomer(sql,{email,name,business,applicationId}={}){
 await ensureStripeColumns(sql);
 if(applicationId){
  const [a]=await sql`select stripe_customer_id from market.applications where id=${applicationId}`;
  if(a?.stripe_customer_id)return a.stripe_customer_id;
 }
 let customer=null;
 if(email){
  const found=await stripeRequest('/v1/customers?email='+encodeURIComponent(email)+'&limit=1');
  customer=found.data?.[0]||null;
 }
 if(!customer){
  customer=await stripeRequest('/v1/customers',{method:'POST',form:{email:email||undefined,name:String(business||name||'Vendor').slice(0,120),description:'Trinity Crafters Market vendor'}});
 }
 if(applicationId&&customer?.id)await sql`update market.applications set stripe_customer_id=${customer.id} where id=${applicationId} and stripe_customer_id is null`;
 return customer.id;
}

async function buildAndSendStripeInvoice({customer,amountCents,description,metadata}){
 const invoice=await stripeRequest('/v1/invoices',{method:'POST',form:{customer,collection_method:'send_invoice',days_until_due:1,metadata}});
 await stripeRequest('/v1/invoiceitems',{method:'POST',form:{customer,invoice:invoice.id,amount:amountCents,currency:'usd',description}});
 await stripeRequest('/v1/invoices/'+encodeURIComponent(invoice.id)+'/finalize',{method:'POST',form:{}});
 await stripeRequest('/v1/invoices/'+encodeURIComponent(invoice.id)+'/send',{method:'POST',form:{}});
 return invoice;
}

const dateOnly=d=>d instanceof Date?d.toISOString().slice(0,10):(String(d??'').match(/\d{4}-\d{2}-\d{2}/)?.[0]||'');

// Booth-fee invoice for an approved booking — the Stripe twin of the
// removed PayPal invoice flow: same guards, same hold, same audit
// shape ('stripe invoice sent' replaces 'paypal invoice sent').
export async function createAndSendStripeInvoice(sql,u,bookingId){
 const [b]=await sql`select b.*,a.name,a.email,a.billing_address,a.business,e.date,l.name location,l.address from market.bookings b join market.applications a on a.id=b.application_id join market.events e on e.id=b.event_id join market.locations l on l.id=e.location_id where b.id=${bookingId}`;
 if(!b)throw Error('Booking not found.');
 if(b.status!=='approved')throw Error('Approve the booking before sending an invoice.');
 if(b.invoice_reference)throw Error('This booking already has an invoice.');
 const customer=await findOrCreateStripeCustomer(sql,{email:b.email,name:b.name,business:b.business,applicationId:b.application_id});
 const invoice=await buildAndSendStripeInvoice({customer,amountCents:b.price,
  description:(b.space==='indoor'?'Indoor':'Outdoor')+' vendor space — '+dateOnly(b.date)+' · '+b.business+' · '+b.location+' — Trinity Crafters Market (a Seastide Co.)',
  metadata:{booking_id:b.id,kind:'booking'}});
 await sql.begin(async tx=>{await tx`update market.bookings set status='held',hold_until=now()+interval '24 hours',invoice_reference=${invoice.id} where id=${b.id} and status='approved'`;await audit(tx,u,'stripe invoice sent',{id:b.id,invoice_id:invoice.id});});
 return invoice;
}

// Imported-attendee invoice: amount is the row's invoice_amount; the
// Stripe invoice id is stored on the attendee (stripe_invoice_id).
export async function createAndSendStripeInvoiceImported(sql,u,attendeeId){
 await ensureStripeColumns(sql);
 const [i]=await sql`select i.*,e.date,l.name location from market.imported_attendees i join market.events e on e.id=i.event_id join market.locations l on l.id=e.location_id where i.id=${attendeeId}`;
 if(!i)throw Error('Invoice not found.');
 if(i.cancelled)throw Error('This vendor is cancelled for that date.');
 if(!i.email)throw Error('Vendor has no email address.');
 if(!(Number(i.invoice_amount)>0))throw Error('Enter a valid invoice amount first.');
 if(i.payment_status==='paid')throw Error('This invoice is already paid.');
 if(i.stripe_invoice_id)throw Error('This vendor already has a Stripe invoice.');
 const customer=await findOrCreateStripeCustomer(sql,{email:i.email,name:i.name,business:i.business});
 const invoice=await buildAndSendStripeInvoice({customer,amountCents:Number(i.invoice_amount),
  description:'Vendor space — '+dateOnly(i.date)+' · '+(i.business||i.name||'Vendor')+' · '+i.location+' — Trinity Crafters Market (a Seastide Co.)',
  metadata:{imported_attendee_id:i.id,kind:'imported'}});
 await sql.begin(async tx=>{await tx`update market.imported_attendees set stripe_invoice_id=${invoice.id} where id=${i.id}`;await audit(tx,u,'stripe invoice sent',{id:i.id,invoice_id:invoice.id,imported:true});});
 return invoice;
}

// Monthly-billing invoice: one Stripe invoice per vendor_invoices row
// (the amount still owed: total − discount + late fee − ledger paid).
export async function createAndSendStripeInvoiceMonthly(sql,u,monthlyInvoiceId){
 await ensureStripeColumns(sql);
 const [i]=await sql`select * from market.vendor_invoices where id=${monthlyInvoiceId}`;
 if(!i)throw Error('Invoice not found.');
 if(i.status==='cancelled')throw Error('Cancelled invoices cannot be invoiced.');
 if(i.status==='paid')throw Error('This invoice is already paid.');
 // §139 resend: a bill that already went out via Stripe can be sent
 // again from the Monthly Billing screen — the previous Stripe
 // invoice is voided first (a paid one refuses), so the vendor only
 // ever has one payable Stripe invoice for the bill and a re-send
 // never creates a duplicate.
 if(i.stripe_invoice_id){
  const old=await voidStripeInvoice(i.stripe_invoice_id);
  if(old?.skipped==='paid')throw Error('This invoice already has a paid Stripe invoice.');
  if(!old?.handled)throw Error('The previous Stripe invoice could not be voided, so a new one was not sent.');
  await audit(sql,u,'stripe invoice voided on resend',{invoice_id:i.id,stripe_invoice_id:i.stripe_invoice_id,status:old.status,monthly:true});
 }
 const [paid]=await sql`select coalesce(sum(amount),0)::bigint as paid from market.vendor_payments where monthly_invoice_id=${i.id}`;
 const balance=Math.max(0,Number(i.amount||0)-Number(i.discount||0)+Number(i.late_fee||0)-Number(paid?.paid||0));
 if(balance<=0)throw Error('This invoice is already paid.');
 const customer=await findOrCreateStripeCustomer(sql,{email:i.vendor_email,name:i.vendor_name,business:i.business});
 const invoice=await buildAndSendStripeInvoice({customer,amountCents:balance,
  description:'Trinity Crafters Market monthly invoice — '+(i.billing_period||'')+' (a Seastide Co.)',
  metadata:{monthly_invoice_id:i.id,kind:'monthly'}});
 await sql.begin(async tx=>{await tx`update market.vendor_invoices set stripe_invoice_id=${invoice.id},status=case when status='draft' then 'emailed' else status end,sent_at=coalesce(sent_at,now()),updated_at=now() where id=${i.id}`;await audit(tx,u,'stripe invoice sent',{invoice_id:i.id,stripe_invoice_id:invoice.id,monthly:true});});
 return invoice;
}

// Void (or delete, while still a draft) a linked Stripe invoice. Only
// in_… ids are Stripe's; anything else is a manual reference and is
// left alone by the callers below. The core reports the invoice's
// resulting status — 'paid' included — and each caller decides what a
// paid invoice means for it.
async function voidStripeInvoiceCore(invoiceId){
 const inv=await stripeRequest('/v1/invoices/'+encodeURIComponent(invoiceId));
 if(inv.status==='paid')return 'paid';
 if(inv.status==='void'||inv.status==='uncollectible')return inv.status;
 if(inv.status==='draft'){await stripeRequest('/v1/invoices/'+encodeURIComponent(invoiceId),{method:'DELETE'});return 'deleted';}
 await stripeRequest('/v1/invoices/'+encodeURIComponent(invoiceId)+'/void',{method:'POST',form:{}});
 return 'void';
}

// Wait-list move: voiding is a PRECONDITION of the move (the Stripe
// twin of cancelPayPalInvoiceForWaitlist) — an unvoidable invoice
// (already paid, or Stripe not connected) blocks the move with a
// thrown error, exactly as before §138.
export async function voidStripeInvoiceForWaitlist(invoiceId){
 if(!invoiceId||!/^in_/i.test(String(invoiceId)))return {handled:false};
 if(!stripeConfigured())throw Error('The linked Stripe invoice cannot be voided because Stripe is not connected. Vendor was not moved to the wait-list.');
 const status=await voidStripeInvoiceCore(invoiceId);
 if(status==='paid')throw Error('The linked Stripe invoice is already paid. Check the payment before moving this vendor to the wait-list.');
 return {handled:true,status};
}

// Cancellation (§138, Scott, Dec 17, 2026: "void the Stripe invoice on
// any cancellation"): voiding must NEVER block the cancellation — a
// paid invoice can't be voided, and a Stripe outage can't be allowed
// to strand a booking — so this reports the outcome instead of
// throwing. {handled:false, skipped:'paid'} means the money already
// moved and any refund is Scott's manual call in Stripe.
export async function voidStripeInvoice(invoiceId){
 if(!invoiceId||!/^in_/i.test(String(invoiceId)))return {handled:false};
 if(!stripeConfigured())return {handled:false,skipped:'not-configured'};
 const status=await voidStripeInvoiceCore(invoiceId);
 if(status==='paid')return {handled:false,skipped:'paid',status};
 return {handled:true,status};
}

// Void-on-cancel with the audit trail: a successful void, an
// already-paid skip and a failure each land in market.audit, and no
// outcome — including a failed audit write — can throw back into the
// cancellation itself.
export async function voidStripeInvoiceOnCancel(sql,actor,invoiceId,detail={}){
 if(!invoiceId||!/^in_/i.test(String(invoiceId)))return null;
 let result;
 try{result=await voidStripeInvoice(invoiceId);}
 catch(e){
  try{await audit(sql,actor,'stripe invoice void failed',{...detail,stripe_invoice_id:invoiceId,error:String(e.message||e).slice(0,500)});}catch{}
  return null;
 }
 try{
  if(result?.handled)await audit(sql,actor,'stripe invoice voided on cancel',{...detail,stripe_invoice_id:invoiceId,status:result.status});
  else if(result?.skipped==='paid')await audit(sql,actor,'stripe invoice void skipped',{...detail,stripe_invoice_id:invoiceId,status:'paid',reason:'already paid'});
  else if(result?.skipped==='not-configured')await audit(sql,actor,'stripe invoice void failed',{...detail,stripe_invoice_id:invoiceId,error:'Stripe is not connected.'});
 }catch{}
 return result;
}

// §145 (Scott, Dec 19, 2026): on an ORGANIZER's interactive cancel the
// app no longer voids automatically — it asks first ("Void the open
// Stripe invoice, or keep it open?", Void preselected). fetchOpenStripeInvoice
// is the prompt gate: only a live 'open' invoice (sent, unpaid, still
// payable) earns the question. Paid, void, draft, uncollectible,
// missing and unreachable all return null and the caller falls through
// to the §138 behavior, so the prompt can never block or strand a
// cancellation. Only clients that opt in (invoice_choice_prompt) ever
// see the question; everyone else keeps the §138 void.
export async function fetchOpenStripeInvoice(invoiceId){
 if(!invoiceId||!/^in_/i.test(String(invoiceId)))return null;
 const inv=await fetchStripeInvoice(invoiceId);
 if(!inv||inv.status!=='open')return null;
 return {id:invoiceId,status:inv.status,amount_due:Number(inv.amount_due||0),currency:inv.currency||'usd'};
}

// The 'keep' half of the §145 choice: the invoice stays open and
// payable in Stripe (the vendor still owes the money) and the decision
// lands in market.audit — who kept it, when (the audit row's own
// timestamp), which booking and which invoice. Like the void wrapper,
// it never throws back into the cancellation. A kept invoice is never
// voided by any later sweep: no sweep voids a cancelled booking's
// invoice (the maintenance auto-cancels only touch live held bookings,
// and the monthly refresh only touches vendor_invoices rows), and a
// late payment on it settles as a no-op for the cancelled booking in
// settleStripeInvoicePaid, leaving reconciliation to Scott in Stripe.
export async function keepStripeInvoiceOnCancel(sql,actor,invoiceId,detail={}){
 if(!invoiceId||!/^in_/i.test(String(invoiceId)))return null;
 try{await audit(sql,actor,'stripe invoice kept open on cancel',{...detail,stripe_invoice_id:invoiceId,choice:'keep'});}catch{}
 return {kept:true};
}

// §144 (Scott, Dec 17, 2026): after a monthly bill's total changes
// underneath an already-sent Stripe invoice — the automatic late fee
// landing, an exemption clearing it, or a fee being voided — the
// vendor must be able to pay the CORRECTED total, so the open Stripe
// invoice is refreshed: void-and-resend at the current balance via
// the §139 mechanics (createAndSendStripeInvoiceMonthly voids the old
// invoice first). If nothing is owed anymore, the open invoice is
// simply voided and the link cleared — the vendor must not be able to
// pay money that is no longer due. Anything that isn't an open (or
// never-sent draft) Stripe invoice is left alone: a PAID invoice's
// money already moved and the settle path reconciles it. Returns an
// outcome object; Stripe failures THROW so each caller can audit the
// failure alongside its own change (the caller's change always stands
// — a Stripe outage never blocks a fee, an exemption or a void).
export async function refreshMonthlyStripeInvoice(sql,u,monthlyInvoiceId){
 await ensureStripeColumns(sql);
 const [i]=await sql`select * from market.vendor_invoices where id=${monthlyInvoiceId}`;
 if(!i||!i.stripe_invoice_id)return {skipped:'no-invoice'};
 const old=await fetchStripeInvoice(i.stripe_invoice_id);
 if(!old)return {skipped:'unreachable'};
 if(old.status!=='open'&&old.status!=='draft')return {skipped:'not-open',status:old.status};
 const [paid]=await sql`select coalesce(sum(amount),0)::bigint as paid from market.vendor_payments where monthly_invoice_id=${i.id}`;
 const balance=Math.max(0,Number(i.amount||0)-Number(i.discount||0)+Number(i.late_fee||0)-Number(paid?.paid||0));
 if(balance<=0){
  const v=await voidStripeInvoice(i.stripe_invoice_id);
  if(v?.handled)await sql`update market.vendor_invoices set stripe_invoice_id=null,updated_at=now() where id=${i.id}`;
  return {voidedOnly:true,balance:0};
 }
 const invoice=await createAndSendStripeInvoiceMonthly(sql,u,i.id);
 return {resent:true,invoice_id:invoice.id,balance};
}

export async function stripeInvoiceStatus(invoiceId){
 if(!stripeConfigured()||!invoiceId)return null;
 try{const inv=await stripeRequest('/v1/invoices/'+encodeURIComponent(invoiceId));return inv.status||null;}catch{return null;}
}

// §143 (Scott, Dec 17, 2026): re-send an EXISTING Stripe invoice —
// the vendor gets the same invoice (same number) emailed again via
// Stripe's send endpoint; no duplicate invoice is created. A draft
// is finalized first (the create flow always finalizes, so a draft
// here means it never went out). A paid invoice has nothing to
// resend and a void one can never be paid — both refuse plainly so
// the caller can fall back or report instead of silently succeeding.
export async function resendStripeInvoice(invoiceId){
 if(!invoiceId||!/^in_/i.test(String(invoiceId)))throw Error('That record has no Stripe invoice to resend.');
 if(!stripeConfigured())throw Error('Stripe is not connected yet.');
 const inv=await stripeRequest('/v1/invoices/'+encodeURIComponent(invoiceId));
 if(inv.status==='paid')throw Error('That invoice is already paid — there is nothing to resend.');
 if(inv.status==='void'||inv.status==='uncollectible')throw Error('That Stripe invoice was voided, so it cannot be resent. Create a new invoice instead.');
 if(inv.status==='draft')await stripeRequest('/v1/invoices/'+encodeURIComponent(invoiceId)+'/finalize',{method:'POST',form:{}});
 const sent=await stripeRequest('/v1/invoices/'+encodeURIComponent(invoiceId)+'/send',{method:'POST',form:{}});
 return {id:invoiceId,status:sent.status||inv.status};
}
export async function fetchStripeInvoice(invoiceId){
 if(!stripeConfigured()||!invoiceId)return null;
 try{return await stripeRequest('/v1/invoices/'+encodeURIComponent(invoiceId));}catch{return null;}
}

// Webhook signature verification (Stripe v1 scheme: the signed payload
// is "<t>.<raw body>", HMAC-SHA256 with the webhook secret).
export function verifyStripeSignature(rawBody,header,secret,toleranceSec=300){
 if(!secret||!header)return false;
 const fields={};
 for(const part of String(header).split(',')){const eq=part.indexOf('=');if(eq>0)fields[part.slice(0,eq).trim()]=part.slice(eq+1).trim();}
 const t=fields.t,v1=fields.v1;
 if(!t||!v1||!Number.isFinite(Number(t)))return false;
 if(Math.abs(Date.now()/1000-Number(t))>toleranceSec)return false;
 const expected=createHmac('sha256',secret).update(t+'.'+rawBody).digest('hex');
 const a=Buffer.from(expected),b=Buffer.from(v1);
 return a.length===b.length&&timingSafeEqual(a,b);
}

// THE paid update (Scott, Dec 17, 2026: a paid Stripe invoice must flip
// the vendor's record to PAID automatically). Matches the Stripe
// invoice id against, in order: bookings.invoice_reference,
// imported_attendees.stripe_invoice_id, vendor_invoices
// .stripe_invoice_id. Monthly fallback (Dec 29, 2026): when the stored
// stripe_invoice_id is stale, match vendor_invoices.id against the
// invoice's metadata.monthly_invoice_id tag (every app-created monthly
// invoice carries it) and heal the stored link to the invoice actually
// paid. Idempotent — an already-paid record is a no-op,
// so duplicate webhook deliveries are safe. Returns what matched.
export async function settleStripeInvoicePaid(sql,actor,invoice,auditAction='stripe payment received'){
 if(!invoice?.id)return null;
 const [b]=await sql`select id,status from market.bookings where invoice_reference=${invoice.id}`;
 if(b){
  if(!['approved','held','expired'].includes(b.status))return {kind:'booking',id:b.id,already:true};
  await sql.begin(async tx=>{await tx`update market.bookings set status='paid',payment_reference=${invoice.id},payment_method='Stripe',paid_at=coalesce(paid_at,now()),hold_until=null where id=${b.id} and status in ('approved','held','expired')`;await audit(tx,actor,auditAction,{id:b.id,invoice_id:invoice.id,status:invoice.status});});
  return {kind:'booking',id:b.id};
 }
 await ensureStripeColumns(sql);
 const [i]=await sql`select id,payment_status,cancelled from market.imported_attendees where stripe_invoice_id=${invoice.id}`;
 if(i){
  // §138 belt-and-braces: a cancelled imported record (e.g. a manual
  // booking) never flips back to paid, even if its invoice somehow
  // still got paid — void-on-cancel is the primary guard.
  if(i.cancelled)return {kind:'imported',id:i.id,already:true,cancelled:true};
  if(i.payment_status==='paid')return {kind:'imported',id:i.id,already:true};
  await sql.begin(async tx=>{await tx`update market.imported_attendees set payment_status='paid',payment_method='Stripe',payment_reference=${invoice.id},paid_at=coalesce(paid_at,now()),payment_recorded_at=now(),payment_recorded_by=${(actor&&actor.email)||'stripe'} where id=${i.id}`;await audit(tx,actor,auditAction,{id:i.id,invoice_id:invoice.id,imported:true});});
  return {kind:'imported',id:i.id};
 }
 let [mi]=await sql`select * from market.vendor_invoices where stripe_invoice_id=${invoice.id}`;
 let relinked=false;
 if(!mi){
  const metaId=String(invoice.metadata?.monthly_invoice_id||'');
  if(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(metaId)){
   [mi]=await sql`select * from market.vendor_invoices where id=${metaId}::uuid`;
   if(mi)relinked=true;
  }
 }
 if(mi){
  const total=Math.max(0,Number(mi.amount||0)-Number(mi.discount||0)+Number(mi.late_fee||0));
  const amountPaid=Number(invoice.amount_paid||total);
  let settled=false;
  await sql.begin(async tx=>{
   if(relinked)await tx`update market.vendor_invoices set stripe_invoice_id=${invoice.id},updated_at=now() where id=${mi.id}`;
   const [dupe]=await tx`select id from market.vendor_payments where monthly_invoice_id=${mi.id} and note=${'Stripe invoice '+invoice.id}`;
   if(!dupe){
    let vendorId=mi.vendor_id||null;
    if(!vendorId){const master=await tx`select id from market.vendors where lower(trim(email))=${String(mi.vendor_email||'').trim().toLowerCase()} limit 2`;if(master.length===1)vendorId=master[0].id;}
    await tx`insert into market.vendor_payments(monthly_invoice_id,vendor_id,amount,payment_method,paid_at,note,recorded_by) values(${mi.id},${vendorId},${amountPaid},'Stripe',now(),${'Stripe invoice '+invoice.id},${(actor&&actor.email)||'stripe'})`;
   }
   const [s]=await tx`select coalesce(sum(amount),0)::bigint as paid from market.vendor_payments where monthly_invoice_id=${mi.id}`;
   if(Number(s?.paid||0)>=total&&total>0){await tx`update market.vendor_invoices set status='paid',paid_at=coalesce(paid_at,now()),updated_at=now() where id=${mi.id}`;settled=true;}
   else if(Number(s?.paid||0)>0){await tx`update market.vendor_invoices set status='partial',updated_at=now() where id=${mi.id} and status<>'cancelled'`;}
   await audit(tx,actor,auditAction,{invoice_id:mi.id,stripe_invoice_id:invoice.id,amount:amountPaid,settled,relinked});
  });
  return {kind:'monthly',id:mi.id,settled,relinked};
 }
 return null;
}
