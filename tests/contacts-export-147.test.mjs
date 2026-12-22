// §147 (Scott, Dec 19, 2026): "What about an export of contacts and
// upload to the CRM and delete duplicates" — an organizer-only Export
// Contacts (CSV) in Setup → Organizer Tools. One row per email for
// every market contact (vendor accounts + profiles, applications,
// food-truck applications, imported attendees, shopper RSVPs,
// waitlist-only applications, website chat visitors), deduped by
// normalized email with the richest record kept, most_recent_market
// aggregated across sources. Records with no/invalid email are
// skipped and counted. The endpoint lives in organizer-tools.mjs
// behind its u.admin gate — vendors and the public API can never
// reach the customer list.
import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');

function pgliteSql(db) {
  const sql = async (strings, ...values) => {
    let text = '', params = [];
    strings.forEach((s, i) => { text += s; if (i < values.length) { params.push(values[i]); text += '$' + params.length; } });
    return (await db.query(text, params)).rows;
  };
  sql.json = v => JSON.stringify(v);
  sql.begin = async fn => {
    await db.exec('begin');
    try { const r = await fn(sql); await db.exec('commit'); return r; }
    catch (e) { await db.exec('rollback'); throw e; }
  };
  return sql;
}

test('§147: the export endpoint is organizer-only in organizer-tools, audited, and absent from the vendor API', () => {
  const tools = read('netlify/functions/organizer-tools.mjs');
  assert.ok(tools.includes("if(!u.admin)return json({error:'Organizer access only.'},403)"), 'organizer-tools keeps its admin gate');
  assert.ok(tools.includes("import {buildContactsExport} from '../../server/contacts-export.mjs'"), 'organizer-tools imports the export builder');
  assert.ok(tools.includes("action==='export-contacts'"), 'the export-contacts action exists');
  assert.ok(tools.includes("'contacts exported'"), 'the export is audit-logged');
  assert.ok(!read('netlify/functions/api.mjs').includes('export-contacts'), 'the vendor-facing api function has no export-contacts action');
  assert.ok(!read('netlify/functions/api.mjs').includes('contacts-export'), 'the vendor-facing api function never imports the exporter');
});

test('§147: the exporter reads every email-bearing source and no blocklist/team table', () => {
  const src = read('server/contacts-export.mjs');
  for (const table of ['market.vendors', 'market.vendor_profiles', 'market.applications', 'market.food_truck_applications', 'market.imported_attendees', 'market.shopper_rsvps', 'market.chat_sessions']) {
    assert.ok(src.includes(table), 'exporter reads ' + table);
  }
  assert.ok(!src.includes('from market.bans'), 'bans are a blocklist, not a contact source');
  assert.ok(!src.includes('from market.staff'), "Scott's own team is not exported");
  assert.ok(src.includes("a.has_waitlist && !a.has_active ? 'waitlist' : 'applicant'"), 'waitlist-only applications are labelled waitlist');
});

test('§147: the Organizer Tools screen carries the export button and the Blob download', () => {
  const setup = read('public/v2/js/setup.js');
  assert.ok(setup.includes('id="su-export-contacts"'), 'the Export contacts button exists');
  assert.ok(setup.includes("toolsCall('export-contacts')"), 'the button calls the organizer endpoint');
  assert.ok(setup.includes("'trinity-market-contacts-'"), 'the download filename is set');
  assert.ok(setup.includes("new Blob(['\\ufeff' + (out.csv || '')]"), 'the CSV downloads via the established Blob pattern');
  assert.ok(read('public/v2/js/version.js').includes("VERSION = '20261222-150'"), 'version.js carries the §147 stamp');
});

test('§147: mergeContacts dedupes by normalized email, keeps the richest row, aggregates the latest market', async () => {
  const { mergeContacts } = await import('../server/contacts-export.mjs');
  const { rows, skippedNoEmail, skippedInvalidEmail } = mergeContacts([
    { name: 'Vera Vendor', business: 'Vera Crafts', email: ' Vera@Example.com ', phone: '555-1111', source: 'vendor', market_date: '' },
    { name: 'Vera Vendor', business: '', email: 'vera@example.com', phone: '', source: 'rsvp', market_date: '2026-11-01' },
    { name: 'Vera Vendor', business: '', email: 'vera@example.com', phone: '', source: 'import', market_date: '2026-12-05' },
    { name: '', business: '', email: '', phone: '', source: 'import', market_date: '2026-09-19' },
    { name: 'Bad Email', business: '', email: 'not-an-email', phone: '', source: 'chat', market_date: '' },
    { name: 'Rita Rsvp', business: '', email: 'rita@example.com', phone: '', source: 'rsvp', market_date: '2026-10-10' }
  ]);
  assert.equal(rows.length, 2, 'one row per email');
  const vera = rows.find(r => r.email === 'vera@example.com');
  assert.equal(vera.source, 'vendor', 'the vendor record wins over the bare RSVP');
  assert.equal(vera.phone, '555-1111', 'the richest row keeps its phone');
  assert.equal(vera.most_recent_market, '2026-12-05', 'most recent market aggregates across sources');
  assert.equal(skippedNoEmail, 1, 'the email-less record is counted as skipped');
  assert.equal(skippedInvalidEmail, 1, 'the invalid email is counted as skipped');
});

test('§147: contactsCsv quotes, guards formulas and emits the CRM columns', async () => {
  const { contactsCsv } = await import('../server/contacts-export.mjs');
  const csv = contactsCsv([
    { name: 'Doe, Jane', email: 'jane@example.com', phone: '555', source: 'vendor', most_recent_market: '2026-12-05' },
    { name: '=SUM(A1:A2)', email: 'evil@example.com', phone: '', source: 'chat', most_recent_market: '' }
  ]);
  const lines = csv.split('\r\n');
  assert.equal(lines[0], '"name","email","phone","source","most_recent_market"', 'header carries the five CRM columns');
  assert.ok(lines[1].startsWith('"Doe, Jane"'), 'a comma in a name is quoted');
  assert.ok(lines[2].startsWith('"\'=SUM(A1:A2)"'), 'a leading = is formula-guarded');
});

async function seededDb() {
  const db = new PGlite();
  await db.exec(`create schema market;
    create table market.events(id uuid primary key default gen_random_uuid(), date date not null);
    create table market.vendors(id uuid primary key default gen_random_uuid(), name text, business text, email text, phone text);
    create table market.vendor_profiles(id uuid primary key default gen_random_uuid(), name text not null default '', business text not null default '', email text not null, phone text not null default '');
    create table market.applications(id uuid primary key default gen_random_uuid(), vendor_id uuid, name text, business text, email text, phone text);
    create table market.bookings(id uuid primary key default gen_random_uuid(), application_id uuid, event_id uuid, status text);
    create table market.food_truck_applications(id uuid primary key default gen_random_uuid(), event_id uuid, name text, email text, phone text);
    create table market.imported_attendees(id uuid primary key default gen_random_uuid(), event_id uuid, vendor_id uuid, name text, business text, email text, phone text, cancelled boolean not null default false);
    create table market.shopper_rsvps(id uuid primary key default gen_random_uuid(), event_id uuid, name text, email text);
    create table market.chat_sessions(id uuid primary key default gen_random_uuid(), visitor_name text, visitor_email text, visitor_phone text);`);
  const sql = pgliteSql(db);
  const [e1] = await sql`insert into market.events(date) values('2026-10-10') returning id`;
  const [e2] = await sql`insert into market.events(date) values('2026-12-05') returning id`;
  const [e3] = await sql`insert into market.events(date) values('2027-01-09') returning id`;
  const [vera] = await sql`insert into market.vendors(name,business,email,phone) values('Vera Vendor','Vera Crafts','Vera@Example.com','555-1111') returning id`;
  await sql`insert into market.imported_attendees(event_id,vendor_id,name,email,phone) values(${e2.id},${vera.id},'Vera Vendor','vera@example.com','')`;
  await sql`insert into market.shopper_rsvps(event_id,name,email) values(${e1.id},'Vera Vendor','vera@example.com')`;
  const [andy] = await sql`insert into market.applications(name,business,email,phone) values('Andy Applicant','Andy Art','andy@example.com','555-2222') returning id`;
  await sql`insert into market.bookings(application_id,event_id,status) values(${andy.id},${e1.id},'paid')`;
  const [wendy] = await sql`insert into market.applications(name,business,email,phone) values('Wendy Wait','Wendy Wax','wendy@example.com','555-3333') returning id`;
  await sql`insert into market.bookings(application_id,event_id,status) values(${wendy.id},${e3.id},'waitlist')`;
  await sql`insert into market.imported_attendees(event_id,name,email,phone) values(${e1.id},'Ivan Import','ivan@example.com','555-4444')`;
  await sql`insert into market.imported_attendees(event_id,name,email,phone) values(${e1.id},'Ned Noemail','','')`;
  await sql`insert into market.shopper_rsvps(event_id,name,email) values(${e2.id},'Rita Rsvp','rita@example.com')`;
  await sql`insert into market.food_truck_applications(event_id,name,email,phone) values(${e2.id},'Fran Truck','fran@example.com','555-5555')`;
  await sql`insert into market.chat_sessions(visitor_name,visitor_email,visitor_phone) values('Chad Chat','chad@example.com','555-6666')`;
  await sql`insert into market.chat_sessions(visitor_name,visitor_email,visitor_phone) values('Bad Email','not-an-email','')`;
  return { db, sql };
}

test('§147: buildContactsExport pulls every source, dedupes and counts the skipped', async () => {
  const { sql } = await seededDb();
  const { buildContactsExport } = await import('../server/contacts-export.mjs');
  const out = await buildContactsExport(sql);
  assert.equal(out.count, 7, 'seven unique contacts export');
  assert.equal(out.skipped_no_email, 1, 'the email-less import is counted');
  assert.equal(out.skipped_invalid_email, 1, 'the invalid chat email is counted');
  const byEmail = {};
  for (const line of out.csv.split('\r\n').slice(1)) {
    const cells = line.split('","').map(s => s.replace(/^"|"$/g, ''));
    byEmail[cells[1]] = cells;
  }
  assert.equal(byEmail['vera@example.com'][3], 'vendor', 'Vera exports as a vendor');
  assert.equal(byEmail['vera@example.com'][2], '555-1111', 'Vera keeps the vendor phone');
  assert.equal(byEmail['vera@example.com'][4], '2026-12-05', 'Vera most recent market is her December import');
  assert.equal(byEmail['andy@example.com'][3], 'applicant', 'Andy exports as an applicant');
  assert.equal(byEmail['wendy@example.com'][3], 'waitlist', 'Wendy exports as waitlist — her only booking is a waitlist one');
  assert.equal(byEmail['ivan@example.com'][3], 'import', 'Ivan exports as an import');
  assert.equal(byEmail['rita@example.com'][3], 'rsvp', 'Rita exports as an RSVP');
  assert.equal(byEmail['fran@example.com'][3], 'applicant', 'Fran the food truck exports as an applicant');
  assert.equal(byEmail['chad@example.com'][3], 'chat', 'Chad exports as a chat visitor');
  assert.equal(byEmail['chad@example.com'][4], '', 'a chat contact has no market date');
});
