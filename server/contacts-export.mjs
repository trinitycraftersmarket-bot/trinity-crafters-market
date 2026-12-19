// §147 (Scott, Dec 19, 2026): organizer-only Export Contacts — one CSV
// of every market contact with an email, for upload to Scott's travel
// CRM with duplicates already removed.
//
// Schema audit (where contact emails actually live):
//   market.vendors               vendor accounts        -> 'vendor'
//   market.vendor_profiles       vendor profiles (§13.7, keyed by
//                                email; the same vendor identity)
//                                                             -> 'vendor'
//   market.applications          vendor applications    -> 'applicant'
//                                (an application whose bookings are
//                                ALL waitlist reads 'waitlist' — the
//                                waitlist has no email store of its
//                                own; waitlist entries ARE bookings
//                                joined to applications)
//   market.food_truck_applications  food-truck applications -> 'applicant'
//   market.imported_attendees    PDF/manual imports     -> 'import'
//   market.shopper_rsvps         shopper RSVPs          -> 'rsvp'
//   market.chat_sessions         website live-chat visitors -> 'chat'
// Deliberately NOT sources: market.bans (a blocklist, not contacts),
// market.staff (Scott's own team), market.vendor_surveys (each survey
// was generated from a booking/imported record, so its email is a copy
// of a vendor email already pulled above).
//
// Dedupe: one row per normalized email (trimmed of surrounding spaces
// and the stray ',' / ';' the imports pick up, lowercased). The
// winning row is the RICHEST record — most contact fields present,
// then the strongest source (a vendor record with name+phone beats a
// bare RSVP) — while most_recent_market is the latest market date
// seen for that email across EVERY source. Records with no email, or
// an email that is not syntactically valid, are skipped and counted.

export const CONTACT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeContactEmail(raw) {
  return String(raw ?? '').replace(/^[\s;,]+|[\s;,]+$/g, '').toLowerCase();
}

export function validContactEmail(email) {
  return CONTACT_EMAIL_RE.test(String(email ?? ''));
}

const SOURCE_RANK = { vendor: 6, applicant: 5, import: 4, waitlist: 3, chat: 2, rsvp: 1 };

const cleanText = v => String(v ?? '').replace(/\s+/g, ' ').trim();
const dateOnly = v => {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v ?? '').match(/\d{4}-\d{2}-\d{2}/)?.[0] || '';
};

// One candidate per source record. Richness: a present name and phone
// are what a CRM row is worth; business adds a little. Source rank
// breaks ties (vendor identity over an application over an import…),
// then the most recent market date.
function richness(c) {
  return (c.name ? 2 : 0) + (c.phone ? 2 : 0) + (c.business ? 1 : 0);
}

export function mergeContacts(candidates) {
  const byEmail = new Map();
  let skippedNoEmail = 0, skippedInvalidEmail = 0;
  for (const raw of candidates || []) {
    const email = normalizeContactEmail(raw?.email);
    if (!email) { skippedNoEmail++; continue; }
    if (!validContactEmail(email)) { skippedInvalidEmail++; continue; }
    const c = {
      name: cleanText(raw.name),
      business: cleanText(raw.business),
      phone: cleanText(raw.phone),
      source: SOURCE_RANK[raw.source] ? raw.source : 'applicant',
      market_date: dateOnly(raw.market_date)
    };
    const cur = byEmail.get(email);
    if (!cur) {
      byEmail.set(email, { ...c, email, latest: c.market_date });
      continue;
    }
    if (c.market_date > cur.latest) cur.latest = c.market_date;
    const better = richness(c) > richness(cur)
      || (richness(c) === richness(cur) && SOURCE_RANK[c.source] > SOURCE_RANK[cur.source])
      || (richness(c) === richness(cur) && SOURCE_RANK[c.source] === SOURCE_RANK[cur.source] && c.market_date > cur.market_date);
    if (better) byEmail.set(email, { ...c, email, latest: cur.latest });
  }
  const rows = [...byEmail.values()].map(c => ({
    name: c.name || c.business,
    email: c.email,
    phone: c.phone,
    source: c.source,
    most_recent_market: c.latest || ''
  }));
  rows.sort((a, b) => (a.name || a.email).toLowerCase().localeCompare((b.name || b.email).toLowerCase()) || a.email.localeCompare(b.email));
  return { rows, skippedNoEmail, skippedInvalidEmail };
}

// Same quoting + spreadsheet formula guard as the v2 Expenses export
// (public/v2/js/expenses.js csvDownload), so the file opens clean in
// Excel/Sheets and a name starting with = + @ - can't become a formula.
export function contactsCsv(rows) {
  const guard = v => { const s = String(v ?? ''); return /^[=+@-]/.test(s) ? ("'" + s) : s; };
  const quote = v => '"' + guard(v).replace(/"/g, '""') + '"';
  const lines = [['name', 'email', 'phone', 'source', 'most_recent_market']];
  for (const r of rows || []) lines.push([r.name, r.email, r.phone, r.source, r.most_recent_market]);
  return lines.map(row => row.map(quote).join(',')).join('\r\n');
}

export async function loadContactRows(sql) {
  const vendors = await sql`
    select v.name, v.business, v.email, v.phone, 'vendor'::text as source,
      nullif(greatest(
        coalesce((select max(e.date)::text from market.imported_attendees i join market.events e on e.id = i.event_id where i.vendor_id = v.id), ''),
        coalesce((select max(e.date)::text from market.applications a join market.bookings b on b.application_id = a.id join market.events e on e.id = b.event_id where a.vendor_id = v.id), '')
      ), '') as market_date
    from market.vendors v`;
  const profiles = await sql`
    select p.name, p.business, p.email, p.phone, 'vendor'::text as source, null::text as market_date
    from market.vendor_profiles p`;
  const applications = await sql`
    select a.name, a.business, a.email, a.phone,
      max(e.date)::text as market_date,
      coalesce(bool_or(b.status = 'waitlist'), false) as has_waitlist,
      coalesce(bool_or(b.status in ('pending', 'approved', 'held', 'paid')), false) as has_active
    from market.applications a
    left join market.bookings b on b.application_id = a.id
    left join market.events e on e.id = b.event_id
    group by a.id`;
  const foodTrucks = await sql`
    select f.name, null::text as business, f.email, f.phone, 'applicant'::text as source, e.date::text as market_date
    from market.food_truck_applications f
    left join market.events e on e.id = f.event_id`;
  const imported = await sql`
    select i.name, i.business, i.email, i.phone, 'import'::text as source, e.date::text as market_date
    from market.imported_attendees i
    join market.events e on e.id = i.event_id
    where not coalesce(i.cancelled, false)`;
  const rsvps = await sql`
    select r.name, null::text as business, r.email, null::text as phone, 'rsvp'::text as source, e.date::text as market_date
    from market.shopper_rsvps r
    join market.events e on e.id = r.event_id`;
  const chats = await sql`
    select c.visitor_name as name, null::text as business, c.visitor_email as email, c.visitor_phone as phone,
      'chat'::text as source, null::text as market_date
    from market.chat_sessions c`;
  return [
    ...vendors,
    ...profiles,
    ...applications.map(a => ({ ...a, source: a.has_waitlist && !a.has_active ? 'waitlist' : 'applicant' })),
    ...foodTrucks,
    ...imported,
    ...rsvps,
    ...chats
  ];
}

export async function buildContactsExport(sql) {
  const merged = mergeContacts(await loadContactRows(sql));
  return {
    csv: contactsCsv(merged.rows),
    count: merged.rows.length,
    skipped_no_email: merged.skippedNoEmail,
    skipped_invalid_email: merged.skippedInvalidEmail
  };
}
