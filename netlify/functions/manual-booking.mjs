import {db,identity,queue,flushMail,audit} from '../../server/core.mjs';
import {ensureLocationRegularPrice,isRegularVendor,regularAwarePrice,regularIndoorPriceFor} from '../../server/pricing.mjs';
import {ensureHallwayColumns} from '../../server/hallway.mjs';
import {stripeConfigured,createAndSendStripeInvoiceImported,SEASTIDE_NOTE} from '../../server/stripe.mjs';
const json=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
const money=n=>'$'+(Number(n||0)/100).toFixed(2);
const dateOnly=v=>{const s=String(v??'');const m=s.match(/^(\d{4}-\d{2}-\d{2})/);if(m)return m[1];const d=new Date(s);return Number.isNaN(d.getTime())?'':d.toISOString().slice(0,10);};
export default async req=>{
 try{
  const u=await identity(req),sql=db();
  if(!u.admin)return json({error:'Organizer access only.'},403);
  if(req.method==='GET'){
   const params=new URL(req.url).searchParams;
   if(params.has('backfill')){
    const transactionId=String(params.get('transaction_id')||'').trim(),approvalCode=String(params.get('approval_code')||'').trim(),email=String(params.get('email')||'').trim().toLowerCase(),amount=Math.round(Number(params.get('amount'))*100);
    if(!transactionId||!approvalCode||!email||!Number.isFinite(amount))return json({error:'Backfill details are incomplete.'},400);
    const [row]=await sql`select i.id,i.name,i.business,i.email,i.invoice_amount,i.payment_method,e.date from market.imported_attendees i join market.events e on e.id=i.event_id where lower(trim(i.email))=${email} and i.invoice_amount=${amount} and lower(coalesce(i.payment_method,''))='credit card' order by i.created_at desc limit 1`;
    if(!row)return json({error:'Matching manual credit-card booking not found.'},404);
    await audit(sql,u,'GoDaddy payment receipt backfill',{booking_id:row.id,transaction_id:transactionId,approval_code:approvalCode,amount});
    return json({ok:true,booking:row,transaction_id:transactionId,approval_code:approvalCode});
   }
   if(params.has('q')){
    const q=String(params.get('q')||'').trim().toLowerCase().slice(0,150);
    if(q.length<2)return json({vendors:[]});
    const digits=q.replace(/\D/g,'');
    const vendors=await sql`with records as (
     select id,name,business,email,phone,description selling,category_id,created_at,'application' source from market.applications
     union all
     select id,name,business,email,phone,selling,category_id,created_at,'imported' source from market.imported_attendees
    ), identities as (
     select lower(trim(name)) person,lower(trim(business)) business_key,min(lower(trim(email))) email
     from records where nullif(trim(name),'') is not null and nullif(trim(business),'') is not null and nullif(trim(email),'') is not null
     group by lower(trim(name)),lower(trim(business)) having count(distinct lower(trim(email)))=1
    ), keyed as (
     select r.*,coalesce(nullif(lower(trim(r.email)),''),i.email,r.source||':'||r.id::text) vendor_key
     from records r left join identities i on nullif(trim(r.email),'') is null and lower(trim(r.name))=i.person and lower(trim(r.business))=i.business_key
    ), latest as (
     select (array_agg(id order by created_at desc nulls last,id))[1] id,
      (array_agg(nullif(trim(name),'') order by created_at desc nulls last,id) filter(where nullif(trim(name),'') is not null))[1] name,
      (array_agg(nullif(trim(business),'') order by created_at desc nulls last,id) filter(where nullif(trim(business),'') is not null))[1] business,
      (array_agg(nullif(lower(trim(email)),'') order by created_at desc nulls last,id) filter(where nullif(trim(email),'') is not null))[1] email,
      (array_agg(nullif(trim(phone),'') order by created_at desc nulls last,id) filter(where nullif(trim(phone),'') is not null))[1] phone,
      (array_agg(nullif(trim(selling),'') order by created_at desc nulls last,id) filter(where nullif(trim(selling),'') is not null))[1] selling,
      (array_agg(category_id order by created_at desc nulls last,id) filter(where category_id is not null))[1] category_id,
      (array_agg(source order by created_at desc nulls last,id))[1] source
     from keyed group by vendor_key
    ) select id,name,business,email,phone,selling,category_id,source from latest
    where strpos(lower(coalesce(name,'')),${q})>0 or strpos(lower(coalesce(business,'')),${q})>0
     or strpos(lower(coalesce(email,'')),${q})>0 or strpos(lower(coalesce(phone,'')),${q})>0
     or (length(${digits})>=3 and strpos(regexp_replace(coalesce(phone,''),'[^0-9]','','g'),${digits})>0)
    order by lower(coalesce(nullif(business,''),name,'')),id limit 25`;
    // §50: flag regular vendors so the form prices their rate.
    for(const v of vendors)v.regular_vendor=v.email?await isRegularVendor(sql,{email:v.email}):false;
    return json({vendors});
   }
   await ensureLocationRegularPrice(sql);await ensureHallwayColumns(sql);
   const events=await sql`select e.id,e.date,e.title,e.indoor_price,e.outdoor_price,e.hallway_price,e.hallway_capacity,l.regular_indoor_price,l.name location,l.market_name from market.events e join market.locations l on l.id=e.location_id where (e.date + coalesce(e.end_time,time '15:00') + interval '1 minute') > (now() at time zone 'America/New_York') order by e.date`;
   const categories=await sql`select id,name from market.categories where active order by name`;
   return json({events,categories});
  }
  if(req.method!=='POST')return json({error:'Method not allowed.'},405);
  const p=await req.json();
  let godaddyPayment=null;
  if(p.payment_method==='credit card'){
   const ref=String(p.payment_reference||'').trim();
   if(!ref)throw Error('Enter the GoDaddy transaction ID / payment reference after the card is approved.');
   const pat=Netlify.env.get('GODADDY_PAT'),storeId=Netlify.env.get('GODADDY_STORE_ID');
   if(!pat||!storeId)throw Error('GoDaddy Payments connection is not configured.');
   const headers={Authorization:'Bearer '+pat,Accept:'application/json'};
   const norm=v=>String(v??'').trim().toLowerCase().replace(/[^a-z0-9]/g,'');
   const wanted=norm(ref);
   const values=(obj,out=[])=>{if(obj==null)return out;if(Array.isArray(obj)){for(const v of obj)values(v,out);return out;}if(typeof obj==='object'){for(const [k,v] of Object.entries(obj)){if(/id|ref|reference|retrieval|transaction|trace|receipt|approval/i.test(k)&&['string','number'].includes(typeof v))out.push(String(v));values(v,out);}return out;}return out;};
   const matches=t=>values(t).some(v=>norm(v)===wanted);
   const request=async path=>{const rr=await fetch('https://api.godaddy.com'+path,{headers,signal:AbortSignal.timeout(12000)});if(rr.status===404)return null;if(!rr.ok)throw Error('Could not verify the GoDaddy payment (GoDaddy '+rr.status+').');return rr.json();};
   let transaction=null;
   if(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ref))transaction=await request('/v2/commerce/stores/'+encodeURIComponent(storeId)+'/transactions/'+encodeURIComponent(ref));
   if(!transaction){
    for(let page=1;page<=5&&!transaction;page++){
     const list=await request('/v2/commerce/stores/'+encodeURIComponent(storeId)+'/transactions?page='+page+'&pageSize=100&sortOrder=DESC');
     const items=Array.isArray(list?.items)?list.items:[];
     transaction=items.find(matches)||null;
     if(items.length<100)break;
    }
    if(transaction?.id){
     const detail=await request('/v2/commerce/stores/'+encodeURIComponent(storeId)+'/transactions/'+encodeURIComponent(transaction.id));
     if(detail)transaction=detail;
    }
   }
   if(!transaction)throw Error('Not Found — GoDaddy could not find that TRX / transaction reference. Check the number and try again.');
   const entered=Math.round(Number(p.amount)*100);
   const rawAmount=transaction.amount?.amount??transaction.amount?.value??transaction.processorResponse?.approvedAmount??transaction.legacyMetadata?.amounts?.amount;
   let verifiedAmount=Number(rawAmount);
   if(typeof rawAmount==='string'&&rawAmount.includes('.'))verifiedAmount=Math.round(Number(rawAmount)*100);
   else if(Number.isFinite(verifiedAmount)&&verifiedAmount>0&&verifiedAmount<1000&&Number.isFinite(entered)&&entered>=1000&&transaction.amount?.value!=null)verifiedAmount=Math.round(verifiedAmount*100);
   if(Number.isFinite(verifiedAmount)&&verifiedAmount!==entered)throw Error('Amount Mismatch — GoDaddy shows '+money(verifiedAmount)+' but this booking is '+money(entered)+'. Nothing was marked paid.');
   const status=String(transaction.status||transaction.legacyMetadata?.status||transaction.processorResponse?.legacyProcessorData?.status||'').trim();
   const statusKey=status.toUpperCase().replace(/[^A-Z]/g,'');
   const success=['COMPLETED','COMPLETE','CAPTURED','SETTLED','APPROVED','SUCCESS','SUCCESSFUL','PAID','SALE'];
   if(statusKey&&!success.some(x=>statusKey.includes(x)))throw Error('Payment Not Approved — GoDaddy status is '+status+'. Nothing was marked paid.');
   const last4=transaction.fundingSource?.cardDetail?.legacyData?.numberLast4||transaction.fundingSource?.cardDetail?.numberLast4||null;
   const brand=transaction.fundingSource?.cardDetail?.type||transaction.fundingSource?.cardDetail?.legacyData?.type||null;
   const approval=transaction.processorResponse?.approvalCode||transaction.legacyMetadata?.approvalCode||null;
   const txid=transaction.id||transaction.transactionId||ref;
   const txref=transaction.transactionRefNum||transaction.references?.find(x=>x?.value)?.value||ref;
   godaddyPayment={verified:true,verification_result:'Verified',transaction_id:txid,transaction_reference:txref,entered_reference:ref,amount:verifiedAmount,status:status||'Verified',last4,brand,approval_code:approval,created_at:transaction.createdAt||transaction.updatedAt||null};
  }
  const name=String(p.name||'').trim(),selling=String(p.selling||'').trim(),phone=String(p.phone||'').trim(),email=String(p.email||'').trim().toLowerCase(),business=String(p.business||'').trim();
  if(!name||!selling||!phone||!email)throw Error('Name, what they sell, phone number, and email address are required.');
  if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))throw Error('Enter a valid email address.');
  if(!p.event_id)throw Error('Choose a market date.');
  if(!['Inside','Outside','Hallway'].includes(p.space))throw Error('Choose Inside, Outside or Hallway.');
  if(!['cash','credit card','monthly billing','stripe invoice','comped','trade'].includes(p.payment_method))throw Error('Choose cash, credit card, Monthly Billing, Stripe invoice, Comped, or Trade/Barter.');
  if(p.payment_method==='stripe invoice'&&!stripeConfigured())throw Error('Stripe is not connected yet — Stripe invoice bookings cannot be created until Stripe is connected.');
  // 'stripe invoice' + 'monthly billing' bookings start unpaid (an
  // invoice goes out); cash / verified card bookings start paid.
  // §149: 'comped' + 'trade' bookings also start PAID — the space was
  // given on the house or settled in trade, so there is nothing to
  // invoice, remind about, or auto-cancel. The method is recorded on
  // the booking (payment_method 'Comped' / 'Trade-Barter') and in the
  // vendor_payments ledger below.
  const invoiced=p.payment_method==='monthly billing'||p.payment_method==='stripe invoice';
  const storedMethod=p.payment_method==='credit card'?'GoDaddy Payments':p.payment_method==='stripe invoice'?'Stripe':p.payment_method==='comped'?'Comped':p.payment_method==='trade'?'Trade-Barter':p.payment_method;
  // §149: methods settled at the door get a ledger row in
  // market.vendor_payments — the same ledger the vendor-payment
  // action writes (imported_attendee_id + amount + method + paid_at),
  // so the transaction is on the books in ledger/reports views.
  // Labels match the ledger's display style ('Cash' in PAY_METHODS).
  const ledgerMethod=p.payment_method==='cash'?'Cash':p.payment_method==='comped'?'Comped':p.payment_method==='trade'?'Trade-Barter':null;
  const [event]=await sql`select e.*,to_char(e.date,'YYYY-MM-DD') event_date,l.name location,l.address,l.market_name from market.events e join market.locations l on l.id=e.location_id where e.id=${p.event_id} and (e.date + coalesce(e.end_time,time '15:00') + interval '1 minute') > (now() at time zone 'America/New_York')`;
  if(!event)throw Error('That market date has ended or is no longer available.');
  const phoneKey=phone.replace(/[^0-9]/g,''),businessKey=String(business||name).trim().toLowerCase();
  const duplicate=await sql`select id from market.imported_attendees where event_id=${event.id} and not coalesce(cancelled,false) and ((lower(trim(email))=${email}) or (${phoneKey}<>'' and regexp_replace(phone,'[^0-9]','','g')=${phoneKey}) or (${businessKey}<>'' and lower(trim(coalesce(nullif(business,''),name)))=${businessKey})) limit 1`;
  if(duplicate.length)throw Error('This vendor is already booked for that market date. Use the existing record.');
  const onlineDuplicate=await sql`select b.id from market.bookings b join market.applications a on a.id=b.application_id where b.event_id=${event.id} and (b.status in ('pending','waitlist','approved','paid') or (b.status='held' and b.hold_until>now())) and ((lower(trim(a.email))=${email}) or (${phoneKey}<>'' and regexp_replace(a.phone,'[^0-9]','','g')=${phoneKey}) or (${businessKey}<>'' and lower(trim(coalesce(nullif(a.business,''),a.name)))=${businessKey})) limit 1`;
  if(onlineDuplicate.length)throw Error('This vendor already has a booking or application for that market date. Use the existing record.');
  let [cat]=p.category_id?await sql`select id,name from market.categories where id=${p.category_id} and active`:[];
  if(!cat)[cat]=await sql`select id,name from market.categories where active and lower(name) like 'other%' order by name limit 1`;
  if(!cat)throw Error('No active vendor category is available.');
  // §50: a regular-flagged vendor's Inside booking prices at the
  // location's regular rate. Three cases: (1) no amount sent — the
  // rate is computed here; (2) the amount sent IS the standard price
  // (both booking forms prefill it untouched) — the regular rate is
  // the truth, so it replaces the prefill for cash / monthly billing;
  // (3) any other amount is a deliberate override and stands. Credit
  // card is excluded from (2): the GoDaddy charge was already verified
  // against the amount sent, so the record must match the charge.
  await ensureHallwayColumns(sql);
  let amount;
  if(p.amount==null||p.amount===''){
   amount=await regularAwarePrice(sql,{locationId:event.location_id,space:p.space==='Inside'?'indoor':p.space==='Hallway'?'hallway':'outdoor',indoorPrice:event.indoor_price,outdoorPrice:event.outdoor_price,hallwayPrice:event.hallway_price,regular:await isRegularVendor(sql,{email})});
  }else{
   amount=Math.round(Number(p.amount)*100);
   // §55: the untouched-prefill swap applies to Hallway exactly as it
   // does to Inside — the prefill is the standard hallway price, and a
   // regular vendor's truth is the location's regular rate.
   if(p.payment_method!=='credit card'&&((p.space==='Inside'&&amount===Number(event.indoor_price))||(p.space==='Hallway'&&amount===Number(event.hallway_price)))&&await isRegularVendor(sql,{email})){
    const rp=await regularIndoorPriceFor(sql,event.location_id);
    if(rp!=null)amount=rp;
   }
  }
  if(!Number.isFinite(amount)||amount<0)throw Error('Enter a valid payment amount.');
  let vendorId=null;{
   // Email is required for manual bookings, so only an exact email match may attach an existing master vendor.
   // A phone-only match can belong to a different person and must never merge two vendor identities.
   const matches=await sql`select id from market.vendors where lower(trim(email))=lower(trim(${email})) limit 2`;
   if(matches.length===1)vendorId=matches[0].id;
   else if(matches.length===0){const [nv]=await sql`insert into market.vendors(name,business,email,phone,description,category_id) values(${name},${business||name},${email},${phone},${selling},${cat.id}) returning id`;vendorId=nv.id;}
  }
  await sql`alter table market.imported_attendees add column if not exists payment_reference text, add column if not exists approval_code text, add column if not exists card_brand text, add column if not exists card_last4 text, add column if not exists payment_processor_status text, add column if not exists paid_at timestamptz, add column if not exists payment_recorded_at timestamptz, add column if not exists payment_recorded_by text`;
  // §149: the offset book's lazy columns (same set
  // server/tumbler-credit.mjs ensures for Ashley's credit rows).
  const offsetBook=ledgerMethod==='Trade-Barter'||ledgerMethod==='Comped';
  if(offsetBook)await sql`alter table market.expenses add column if not exists payee text not null default '', add column if not exists settled_at timestamptz, add column if not exists settled_by text, add column if not exists tumbler_quantity integer, add column if not exists tumbler_source_type text, add column if not exists tumbler_source_id uuid`;
  const row=await sql.begin(async tx=>{
   const [r]=await tx`insert into market.imported_attendees(event_id,name,business,email,phone,category,category_id,category_sold_out,space,source_file,attendance_state,payment_status,invoice_amount,selling,payment_method,payment_reference,approval_code,card_brand,card_last4,payment_processor_status,paid_at,payment_recorded_at,payment_recorded_by,vendor_id)
   values(${event.id},${name},${business},${email},${phone},${cat.name},${cat.id},false,${p.space},'Manual booking','not_marked',${invoiced?'unpaid':'paid'},${amount},${selling},${storedMethod},${godaddyPayment?.transaction_reference||godaddyPayment?.transaction_id||null},${godaddyPayment?.approval_code||null},${godaddyPayment?.brand||null},${godaddyPayment?.last4||null},${godaddyPayment?.status||null},${invoiced?null:(godaddyPayment?.created_at||new Date().toISOString())},${invoiced?null:new Date().toISOString()},${invoiced?null:u.email},${vendorId}) returning id`;
   // §149: a booking settled at creation (Cash / Comped / Trade-Barter)
   // writes its vendor_payments ledger row in the same transaction —
   // §143's rule is that every path stamping a record paid has a
   // ledger row behind it. The amount is the booking amount, so a
   // comp/trade shows its value with the method that settled it.
   if(ledgerMethod&&amount>0)await tx`insert into market.vendor_payments(application_id,imported_attendee_id,booking_id,amount,payment_method,paid_at,note,vendor_id,recorded_by) values(null,${r.id},null,${amount},${ledgerMethod},now(),${'Manual booking'},${vendorId},${u.email})`;
   // §149: a Comped / Trade-Barter booking ALSO writes its offset
   // into the market.expenses book — the same non-cash offset ledger
   // family as Ashley's tumbler credits (§120: an expenses row dated
   // on the market date, linked to the event, payee named). Category
   // is 'Trade Credit' / 'Comped', deliberately NOT 'Tumbler Credit':
   // the Tumbler Credit Report's detector (expenses.js isTumblerRow)
   // sweeps category/description matches into Ashley's Salty Luna
   // reconciliation and would misstate her tumbler totals. These
   // rows surface on the Expenses screen and in Reports' per-market
   // P&L, where the paid booking (+income) and the offset (−expense)
   // net to zero — the two sides of the trade, on the books. The
   // source trace (tumbler_source_type/id) points back at this
   // booking, the same columns the tumbler rows carry.
   if(offsetBook&&amount>0){
    const offsetCategory=ledgerMethod==='Trade-Barter'?'Trade Credit':'Comped';
    const offsetNote=ledgerMethod==='Trade-Barter'
     ?'Trade/Barter settlement for a manual booking — '+money(amount)+' booth fee offset in trade; no cash collected.'
     :'Comped manual booking — '+money(amount)+' booth fee comped by the organizer; no cash collected.';
    await tx`insert into market.expenses(expense_date,event_id,description,category,amount,notes,payee,tumbler_source_type,tumbler_source_id) values(${String(event.event_date||'').trim()||dateOnly(event.date)},${event.id},${offsetCategory},${offsetCategory},${amount},${offsetNote},${business||name},'manual-booking',${r.id})`;
   }
   return r;
  });
  const ymd=String(event.event_date||'').trim()||dateOnly(event.date);
  if(!ymd)throw Error('Market date is invalid.');
  const [yy,mm,dd]=ymd.split('-').map(Number);const d=new Intl.DateTimeFormat('en-US',{weekday:'long',month:'long',day:'numeric',year:'numeric',timeZone:'America/New_York'}).format(new Date(Date.UTC(yy,mm-1,dd,17)));
  const body=`TRINITY CRAFTERS MARKET\nBOOKING CONFIRMATION\n\nHi ${name},\n\nYour vendor space is confirmed.\n\nMarket: ${event.market_name||event.title||'Trinity Crafters Market'}\nDate: ${d}\nLocation: ${event.location}\nAddress: ${event.address||''}\nSpace: ${p.space}\nWhat you sell: ${selling}\nPayment: ${p.payment_method==='stripe invoice'?'You will receive a Stripe invoice by email for '+money(amount)+' — you can pay it by card on Stripe\'s secure payment page. '+SEASTIDE_NOTE:p.payment_method==='monthly billing'?'Monthly Billing — '+money(amount)+' due; an invoice will be sent.':p.payment_method==='comped'?'Comped — no charge for this space.':p.payment_method==='trade'?'Trade/Barter — settled by trade; no payment due.':money(amount)+' by '+p.payment_method}\n\nPlease keep this email for your records. Additional setup instructions will be sent before the market.\n\nTrinity Crafters Market\ntrinitycraftersmarket@gmail.com`;
  await sql.begin(async tx=>{await queue(tx,email,'Trinity Crafters Market Booking Confirmation — '+d,body);await audit(tx,u,'manual vendor booking',{id:row.id,event_id:event.id,email,space:p.space,payment_method:p.payment_method,amount,godaddy_payment:godaddyPayment});});
  await flushMail();
  // Never report a successful manual booking email unless this specific confirmation was actually accepted by the mail service.
  const subject='Trinity Crafters Market Booking Confirmation — '+d;
  let [delivery]=await sql`select sent_at,error from market.outbox where recipient=${email} and subject=${subject} order by created_at desc limit 1`;
  for(let attempt=0;attempt<3&&!delivery?.sent_at&&!delivery?.error;attempt++){await flushMail();[delivery]=await sql`select sent_at,error from market.outbox where recipient=${email} and subject=${subject} order by created_at desc limit 1`;}
  // Stripe invoice bookings: create + send the Stripe invoice for the
  // record just created (server/stripe.mjs stores the invoice id on
  // it); the Stripe webhook flips the record to PAID when the vendor
  // pays — the same automatic paid update as every other Stripe
  // invoice. A send failure is reported, not fatal: the booking stands
  // unpaid and the invoice can be sent from the Invoice Center.
  let stripeInvoice=null,stripeError=null;
  if(p.payment_method==='stripe invoice'){
   try{const inv=await createAndSendStripeInvoiceImported(sql,u,row.id);stripeInvoice={id:inv.id};}
   catch(e){stripeError=String(e.message||e).slice(0,500);await audit(sql,u,'stripe invoice failed',{id:row.id,error:stripeError});}
  }
  return json({ok:true,id:row.id,amount,godaddy_payment:godaddyPayment,stripe_invoice:stripeInvoice,stripe_error:stripeError,email_delivery:{sent:!!delivery?.sent_at,sent_at:delivery?.sent_at||null,error:delivery?.error||null}});
 }catch(e){console.error(e);return json({error:e.message||'Could not save manual booking.'},400);}
};
