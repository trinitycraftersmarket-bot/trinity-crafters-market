// server/counts.mjs — THE counting module (rebuild audit §1 rule 3, P1-2).
//
// Every capacity / category / availability number in the product comes from
// here. Before this module, the same counts were re-implemented in at least
// five places (publicData, apply, recover-application, event save,
// organizer-tools reschedule, vendor-credit, move-space) with different
// status lists — most included 'pending', none deduplicated the
// booking/imported twin records, so a vendor existing as both records was
// counted twice (the "10 active vendors in 9 booths" bug, audit §5 R-1).
//
// Semantics (owner decision, audit §13.1): a pending application does NOT
// reserve a booth. Active = bookings that are approved/paid or held with an
// unexpired hold (server/rules.mjs `active()`), plus imported attendees that
// are not cancelled. A booking and an imported_attendees row for the same
// vendor + event — matched on the shared identity keys — count ONCE.
//
// The dedupe/aggregation itself runs in JS over the candidate rows so the
// semantics live in exactly one implementation, shared by every caller
// (SQL-side copies of this logic are what diverged last time). Row volumes
// are small (per-event vendor lists; a few thousand rows for all upcoming
// events in publicData), so this is not a performance concern.
import {active as bookingActive} from './rules.mjs';

// The one place the messy stored space vocabulary is normalized
// (audit §8.9): bookings use indoor/outdoor; imported rows use
// Inside/Outside with arbitrary casing/whitespace from PDF imports.
export function normalizeSpace(value){
 const s=String(value||'').trim().toLowerCase();
 if(s==='indoor'||s==='inside')return 'indoor';
 if(s==='outdoor'||s==='outside')return 'outdoor';
 if(s==='hallway')return 'hallway'; // §55
 return null;
}

// Mirror of the client-side vendorIdentityKey (public/app.js): vendor_id
// first, then lowercased email (trailing commas stripped), then phone
// digits, then the normalized business/name. Two records — one in each
// table, or two in the same table — are the same vendor for an event iff
// their keys are equal.
export function vendorIdentityKey(v={}){
 const email=String(v.email||'').trim().toLowerCase().replace(/,+$/,'');
 const phone=String(v.phone||'').replace(/\D/g,'');
 const name=String(v.business||v.name||'').trim().toLowerCase().replace(/[^a-z0-9]/g,'');
 return v.vendor_id?'vendor:'+v.vendor_id:email?'email:'+email:phone?'phone:'+phone:name?'name:'+name:'row:'+v.id;
}

// Winner rank when twins disagree, mirroring the client's dedupeVendorRows
// (paid > held > approved); an imported row is a confirmed attendee, ranked
// just below an approved booking so the booking — the system of record for
// space/category — wins ties.
const BOOKING_RANK={paid:5,held:4,approved:3};
const IMPORTED_RANK=2;

function unifyBooking(b){
 return {source:'booking',id:b.id,event_id:b.event_id,space:normalizeSpace(b.space),category_id:b.category_id||null,
  key:vendorIdentityKey({vendor_id:b.vendor_id,email:b.email,phone:b.phone,business:b.business,name:b.name,id:b.id}),
  rank:BOOKING_RANK[b.status]||0};
}
function unifyImported(i){
 return {source:'imported',id:i.id,event_id:i.event_id,space:normalizeSpace(i.space),category_id:i.category_id||null,
  key:vendorIdentityKey({vendor_id:i.vendor_id,email:i.email,phone:i.phone,business:i.business,name:i.name,id:i.id}),
  rank:IMPORTED_RANK};
}

// Dedupe unified rows by identity key, keeping the highest-ranked record
// (first record wins ties; callers pass bookings before imported rows).
export function dedupeVendors(rows){
 const map=new Map();
 for(const r of rows||[]){
  const old=map.get(r.key);
  if(!old||r.rank>old.rank)map.set(r.key,r);
 }
 return [...map.values()];
}

async function candidateRows(sql,eventId){
 const bookings=eventId
  ? await sql`select b.id,b.event_id,b.space,b.status,b.hold_until,a.email,a.phone,a.business,a.name,a.vendor_id,a.category_id from market.bookings b join market.applications a on a.id=b.application_id where b.event_id=${eventId}`
  : await sql`select b.id,b.event_id,b.space,b.status,b.hold_until,a.email,a.phone,a.business,a.name,a.vendor_id,a.category_id from market.bookings b join market.applications a on a.id=b.application_id`;
 const imported=eventId
  ? await sql`select i.id,i.event_id,i.space,i.cancelled,i.email,i.phone,i.business,i.name,i.vendor_id,i.category_id from market.imported_attendees i where i.event_id=${eventId}`
  : await sql`select i.id,i.event_id,i.space,i.cancelled,i.email,i.phone,i.business,i.name,i.vendor_id,i.category_id from market.imported_attendees i`;
 return [
  ...bookings.filter(b=>bookingActive(b)).map(unifyBooking),
  ...imported.filter(i=>!i.cancelled).map(unifyImported)
 ];
}

// The deduped active vendors for one event:
// [{source:'booking'|'imported', id, event_id, space:'indoor'|'outdoor'|null, category_id, key}]
export async function activeVendors(sql,eventId){
 return dedupeVendors(await candidateRows(sql,eventId));
}

// {indoor, outdoor, hallway, categories: Map<category_id, used>, vendors: [activeVendors rows]}
export function inventoryOf(vendors){
 const categories=new Map();
 let indoor=0,outdoor=0,hallway=0;
 for(const v of vendors||[]){
  if(v.space==='indoor')indoor++;
  else if(v.space==='outdoor')outdoor++;
  else if(v.space==='hallway')hallway++; // §55
  if(v.category_id)categories.set(String(v.category_id),(categories.get(String(v.category_id))||0)+1);
 }
 return {indoor,outdoor,hallway,categories,vendors:vendors||[]};
}

export async function eventInventory(sql,eventId){
 return inventoryOf(await activeVendors(sql,eventId));
}

export async function spaceUsed(sql,eventId,space){
 const inv=await eventInventory(sql,eventId);
 const s=normalizeSpace(space);
 return s?inv[s]:0;
}

export async function categoryUsed(sql,eventId,categoryId){
 const inv=await eventInventory(sql,eventId);
 return inv.categories.get(String(categoryId))||0;
}

// THE category-cap rule (§54). A vendor's category is full when their
// effective limit is a real cap and the used count has reached it. A limit
// of 0 (or no limit row at all) means NO cap — never full (owner ruling,
// Holly case) — and a vendor holding a category exception is never blocked
// by the cap. Every category gate must express fullness through this one
// predicate — the waitlist offer scan (server/waitlist.mjs), the waitlist
// accept re-check (assertCapacity below), the application flow — so the
// rule that decides "gets offered" can never drift from the rule that
// decides "can accept" (the Rosalind case: offered a spot her full
// category would have refused at accept time).
export function categoryFull(used, limit, exception=false, closed=false){
 if(exception)return false;
 // §152 (Scott, Dec 30, 2026): a category the organizer has CLOSED for
 // a date (event_category_limits.closed) is full at any count — even
 // zero bookings — so no new vendor can book it for that date. This is
 // the one state the limit numbers alone could never express (a limit
 // only caps how many; an unbooked category always read open).
 if(closed)return true;
 if(limit==null||Number(limit)<=0)return false;
 return Number(used||0)>=Number(limit);
}

// §152: the closed flag lives on market.event_category_limits. The
// column is added lazily in the same add-column-if-not-exists pattern
// as the §35/§42 columns (identityWithBan runs its ALTER per call).
// Deliberately NOT flag-guarded: several callers run inside a
// transaction that can roll back, which would undo the DDL — running
// the idempotent ALTER every time keeps every reader self-healing.
export async function ensureCategoryClosedColumn(sql){
 await sql`alter table market.event_category_limits add column if not exists closed boolean not null default false`;
}

// §152: the set of category ids CLOSED for one event (per-date override
// rows flagged closed). Companion to effectiveCategoryLimits — the
// waitlist engine and capacity guard read closures from here.
export async function effectiveCategoryClosures(sql,eventId){
 await ensureCategoryClosedColumn(sql);
 const rows=await sql`select category_id from market.event_category_limits where event_id=${eventId} and closed`;
 return new Set(rows.map(r=>String(r.category_id)));
}

// Effective per-category limits for one event: the per-event override
// (market.event_category_limits) when one exists, else the category
// default. Map<category_id, limit|null>. The single resolver — the
// waitlist engine reads limits from here, never from its own SQL copy.
export async function effectiveCategoryLimits(sql,eventId){
 const rows=await sql`select c.id, coalesce(l.vendor_limit, c.vendor_limit) as lim from market.categories c left join market.event_category_limits l on l.event_id = ${eventId} and l.category_id = c.id`;
 return new Map(rows.map(r=>[String(r.id),r.lim]));
}

// §135 (Scott, Dec 9, 2026) — one-time correction. Scott's rule: "max
// vendors per category and date is 1." Most category defaults already
// sat at 1 (the Setup bulk action), but 13 active categories still had
// vendor_limit 0 — NO cap, a leftover of the §54 Holly-era ruling — so
// any number of vendors in those categories could book the same date
// (Scott's screenshot: Art, Candles, the Crochet categories showing
// "No cap" while everything else showed 1). This sets every active
// category whose default is 0 back to 1. Defaults already at a real
// cap are untouched (501c at 1, §63; 'Other' at 4), and per-date
// overrides in market.event_category_limits are never touched.
// Guarded by an audit marker so it runs exactly once — a limit Scott
// changes by hand afterwards stays changed. Rides publicData's ensure
// chain, like ensureHallway / ensureCoupons.
export async function ensureCategoryCapsOnePerDate(sql){
 await sql.begin(async tx=>{
  await tx`select pg_advisory_xact_lock(708821)`;
  const [done]=await tx`select id from market.audit where action='category caps set to one per date' limit 1`;
  if(done)return;
  const changed=await tx`update market.categories set vendor_limit=1 where active and vendor_limit=0 returning id`;
  await tx`insert into market.audit(actor,action,detail) values('system','category caps set to one per date',${tx.json({count:changed.length,section:'§135'})})`;
 });
}

// §152 (Scott, Dec 30, 2026) — one-time closure. Kiss my Crumb (Ciara
// Taylor: artisan breads, challahs, cookies, pies, brownies, pretzels,
// cakes) is booked into Bread Baked Goods on Jun 12 / Jul 17 / Sep 11,
// 2027, and Scott ruled: no other bakers on those dates. Her own
// category is already full (cap 1, she is the 1), but "Cookies,
// Cinnamon Rolls etc." — the other category her products fit — sat
// open on all three dates, and on Jun 12 a leftover override set it
// to 0 = NO CAP, so any number of cookie bakers could have booked
// June. This closes Cookies on the three dates via the §152 closed
// flag and normalizes the June override's limit to the category
// default of 1, so reopening June later restores the normal cap,
// not the no-cap leftover. Audit-guarded, runs exactly once — a
// date Scott reopens by hand afterwards stays reopened.
export async function ensureCookiesClosedForKissMyCrumb(sql){
 await ensureCategoryClosedColumn(sql);
 await sql.begin(async tx=>{
  await tx`select pg_advisory_xact_lock(708821)`;
  const [done]=await tx`select id from market.audit where action='cookies closed for Kiss my Crumb dates' limit 1`;
  if(done)return;
  const [cat]=await tx`select id from market.categories where name='Cookies, Cinnamon Rolls etc.' limit 1`;
  const events=cat?await tx`select id,to_char(date,'YYYY-MM-DD') as d from market.events where date::text in ('2027-06-12','2027-07-17','2027-09-11')`:[];
  for(const e of events){
   await tx`insert into market.event_category_limits(event_id,category_id,vendor_limit,closed) values(${e.id},${cat.id},1,true) on conflict(event_id,category_id) do update set vendor_limit=1,closed=true`;
  }
  await tx`insert into market.audit(actor,action,detail) values('system','cookies closed for Kiss my Crumb dates',${tx.json({count:events.length,section:'§152',category:'Cookies, Cinnamon Rolls etc.',dates:events.map(e=>e.d)})})`;
 });
}

// §136 (Scott, Dec 9, 2026) — one-time correction. Firefly Fiber Studio
// ("Crochet amigurumi and home decor") sits in Crochet & Knit Goods on
// the May 15 / Jun 12 / Jul 17, 2027 dates, so Knit Goods reads full
// while Crochet Plush Toys — what amigurumi actually is — reads open.
// Scott: move Firefly to Crochet Plush Toys for May–Jul. Toys then
// reads full (1 of 1, sold out) and Knit Goods reopens. Scoped to those
// three dates only: an application that also covers other dates is
// CLONED for the in-scope bookings, never retagged wholesale, and
// imported attendee rows move per-date. The May 15 Plush Toys date
// override of 0 (no cap) is deleted with the move — it was the one row
// keeping Toys uncapped that day; every other override is untouched.
// The vendor master record keeps its category (future applications are
// Scott's call, not this fix's). Audit-guarded, runs exactly once.
export async function ensureFireflyPlushToysMove(sql){
 await sql.begin(async tx=>{
  await tx`select pg_advisory_xact_lock(708821)`;
  const [done]=await tx`select id from market.audit where action='firefly moved to crochet plush toys' limit 1`;
  if(done)return;
  const [knit]=await tx`select id from market.categories where name='Crochet & Knit Goods (Not Plush Toys)'`;
  const [plush]=await tx`select id from market.categories where name='Crochet Plush Toys'`;
  let retagged=0,cloned=0,bookingsMoved=0,importedMoved=0,mayOverrideRemoved=0;
  if(knit&&plush){
   const imported=await tx`update market.imported_attendees set category_id=${plush.id}, category='Crochet Plush Toys' where category_id=${knit.id} and not coalesce(cancelled,false) and event_id in (select id from market.events where date::text in ('2027-05-15','2027-06-12','2027-07-17')) and (lower(trim(coalesce(business,''))) like '%firefly%' or lower(trim(coalesce(name,''))) like '%firefly%') returning id`;
   importedMoved=imported.length;
   const apps=await tx`select distinct a.id from market.applications a join market.bookings b on b.application_id=a.id where a.category_id=${knit.id} and b.status in ('pending','waitlist','approved','held','paid') and b.event_id in (select id from market.events where date::text in ('2027-05-15','2027-06-12','2027-07-17')) and (lower(trim(coalesce(a.business,''))) like '%firefly%' or lower(trim(coalesce(a.name,''))) like '%firefly%')`;
   for(const app of apps){
    const [outside]=await tx`select count(*)::int as n from market.bookings where application_id=${app.id} and status in ('pending','waitlist','approved','held','paid') and event_id not in (select id from market.events where date::text in ('2027-05-15','2027-06-12','2027-07-17'))`;
    if(outside.n===0){
     await tx`update market.applications set category_id=${plush.id} where id=${app.id}`;
     const moved=await tx`select id from market.bookings where application_id=${app.id} and status in ('pending','waitlist','approved','held','paid') and event_id in (select id from market.events where date::text in ('2027-05-15','2027-06-12','2027-07-17'))`;
     retagged++;bookingsMoved+=moved.length;
    }else{
     await tx`create temp table firefly_clone on commit drop as select * from market.applications where id=${app.id}`;
     await tx`update firefly_clone set id=gen_random_uuid(), category_id=${plush.id}`;
     const [clone]=await tx`insert into market.applications select * from firefly_clone returning id`;
     await tx`drop table firefly_clone`;
     const moved=await tx`update market.bookings set application_id=${clone.id} where application_id=${app.id} and status in ('pending','waitlist','approved','held','paid') and event_id in (select id from market.events where date::text in ('2027-05-15','2027-06-12','2027-07-17')) returning id`;
     cloned++;bookingsMoved+=moved.length;
    }
   }
   const may=await tx`delete from market.event_category_limits where category_id=${plush.id} and vendor_limit=0 and event_id in (select id from market.events where date::text='2027-05-15') returning event_id`;
   mayOverrideRemoved=may.length;
  }
  await tx`insert into market.audit(actor,action,detail) values('system','firefly moved to crochet plush toys',${tx.json({section:'§136',applications_retagged:retagged,applications_cloned:cloned,bookings_moved:bookingsMoved,imported_moved:importedMoved,may_override_removed:mayOverrideRemoved})})`;
 });
}

// Capacity guard with the same messages as server/rules.mjs checkCapacity,
// but computed from the unified (deduped, bookings + imported) counts.
// `selfKey` is the vendorIdentityKey of the vendor being added: if that
// vendor is already counted (e.g. approving a booking whose imported twin
// holds the spot), adding them does not consume another booth/category slot.
export async function assertCapacity(sql,event,{space,categoryId,limit,exception=false,selfKey=null}={}){
 const inv=await eventInventory(sql,event.id);
 const s=normalizeSpace(space)||space;
 const selfInSpace=!!selfKey&&inv.vendors.some(v=>v.key===selfKey&&v.space===s);
 if(inv[s]>=Number(event[s+'_capacity']||0)&&!selfInSpace)throw Error('This space is sold out.');
 // Fullness itself is the shared §54 predicate (categoryFull above):
 // callers may pass the raw effective limit (event override ?? category
 // default). The selfKey exemption stays local to this guard: a vendor
 // already counted in the category does not consume a second slot.
 // §152: a category closed for this date blocks like a full one, with
 // its own message so the organizer sees WHY.
 const closures=categoryId?await effectiveCategoryClosures(sql,event.id):new Set();
 const isClosed=closures.has(String(categoryId||''));
 if(categoryFull(inv.categories.get(String(categoryId))||0,limit,exception,isClosed)){
  const selfInCategory=!!selfKey&&inv.vendors.some(v=>v.key===selfKey&&String(v.category_id||'')===String(categoryId||''));
  if(!selfInCategory)throw Error(isClosed?'Category is closed for this date. Explicitly approve a category exception to continue.':'Category is full. Explicitly approve a category exception to continue.');
 }
 return inv;
}

// Counts for every event at once (publicData). Returns
// {spaces: Map<event_id, {indoor, outdoor, hallway}>, categories: Map<event_id, Map<category_id, used>>}
export async function publicCounts(sql){
 const spaces=new Map(),categories=new Map();
 // Dedupe is per event: a vendor active at two different events counts at
 // both, so group the candidates by event before deduping.
 const byEvent=new Map();
 for(const r of await candidateRows(sql,null)){
  const k=String(r.event_id);
  if(!byEvent.has(k))byEvent.set(k,[]);
  byEvent.get(k).push(r);
 }
 for(const [eventId,list] of byEvent){
  const inv=inventoryOf(dedupeVendors(list));
  spaces.set(eventId,{indoor:inv.indoor,outdoor:inv.outdoor,hallway:inv.hallway});
  categories.set(eventId,inv.categories);
 }
 return {spaces,categories};
}

// Shape the per-(event, category) rows publicData returns:
// [{event_id, category_id, used, vendor_limit}] where vendor_limit is the
// per-event override when one exists, else the category default. Pairs whose
// category no longer exists are dropped (the old SQL inner-joined categories).
export function categoryCountRows(counts,categories,categoryLimits){
 const catById=new Map((categories||[]).map(c=>[String(c.id),c]));
 const override=new Map((categoryLimits||[]).map(o=>[String(o.event_id)+'|'+String(o.category_id),o.vendor_limit]));
 const rows=[];
 for(const [eventId,catMap] of counts.categories){
  for(const [categoryId,used] of catMap){
   const cat=catById.get(String(categoryId));
   if(!cat)continue;
   rows.push({event_id:eventId,category_id:categoryId,used,vendor_limit:override.get(eventId+'|'+categoryId)??cat.vendor_limit});
  }
 }
 return rows;
}
