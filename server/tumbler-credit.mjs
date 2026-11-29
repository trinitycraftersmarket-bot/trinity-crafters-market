// §120: tumbler-credit logging + a one-time guarded correction
// (Scott, Nov 29, 2026). Ashley / Salty Luna Co is paid for the
// trip-gift tumblers in booth credit: every market date she would
// have paid for is credited back ONE tumbler at a time — $20 per
// tumbler, as separate expense rows dated on the market date itself,
// never one lumped row. The Tumbler Credit Report
// (public/v2/js/expenses.js) reads these rows back: category
// 'Tumbler Credit', tumbler_quantity 1 per row.
export const TUMBLER_CREDIT_CENTS = 2000;
export const TUMBLER_PAYEE = 'Ashley / Salty Luna Co';
export const TUMBLER_MAX_PER_LOG = 25;
export const TUMBLER_NOTE = '1 tumbler at $20; $20 non-cash credit against Salty Luna Co invoice.';

export async function ensureTumblerExpenseColumns(sql) {
  await sql`alter table market.expenses add column if not exists payee text not null default ''`;
  await sql`alter table market.expenses add column if not exists settled_at timestamptz`;
  await sql`alter table market.expenses add column if not exists settled_by text`;
  await sql`alter table market.expenses add column if not exists tumbler_quantity integer`;
  await sql`alter table market.expenses add column if not exists tumbler_source_type text`;
  await sql`alter table market.expenses add column if not exists tumbler_source_id uuid`;
}

const dayKey = v => (v instanceof Date ? v.toISOString() : String(v || '')).slice(0, 10);

async function insertTumblerRows(tx, ev, count) {
  for (let i = 0; i < count; i++)
    await tx`insert into market.expenses(expense_date, event_id, description, category, amount, notes, payee, tumbler_quantity) values(${dayKey(ev.date)}, ${ev.id}, 'Tumbler Credit', 'Tumbler Credit', ${TUMBLER_CREDIT_CENTS}, ${TUMBLER_NOTE}, ${TUMBLER_PAYEE}, 1)`;
}

// Log one market date's worth of tumbler credits: `amountCents` is
// what Ashley would have paid for that date ($40 a Trinity date,
// $60 for the Nov 28, 2026 Lutz date) and must be a whole number of
// $20 tumblers. Returns {count, total, expense_date}.
export async function logTumblerCredits(sql, { eventId, amountCents } = {}) {
  if (!eventId) throw Error('Choose a market date.');
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw Error('Enter what she would have paid for that date.');
  if (amountCents % TUMBLER_CREDIT_CENTS) throw Error('Tumbler credits log in $20 increments — enter a multiple of $20.');
  const count = amountCents / TUMBLER_CREDIT_CENTS;
  if (count > TUMBLER_MAX_PER_LOG) throw Error('That is more tumblers than one market date can carry — check the amount.');
  await ensureTumblerExpenseColumns(sql);
  const [ev] = await sql`select id, date from market.events where id = ${eventId}`;
  if (!ev) throw Error('Choose a market date.');
  if (sql.begin) await sql.begin(async tx => insertTumblerRows(tx, ev, count));
  else await insertTumblerRows(sql, ev, count);
  return { count, total: amountCents, expense_date: dayKey(ev.date) };
}

// The correction Scott specified on Nov 29, 2026: the credit runs
// from her earliest market date in this stretch, $40 per date ($60
// for Lutz on Nov 28), logged one $20 tumbler at a time.
export const TUMBLER_FIX_PLAN = [
  ['2026-10-10', 4000],
  ['2026-10-24', 4000],
  ['2026-11-07', 4000],
  ['2026-11-21', 4000],
  ['2026-11-28', 6000],
  ['2026-12-05', 4000]
];

// §121 (Scott, Nov 29, 2026): September extension. Ashley's last
// invoice payment covered August, so the September market dates are
// credited too — same rule as §120, $40 per Trinity date, one $20
// tumbler at a time, dated on the market date itself. September ran
// WEEKLY (invoice #000061, paid Aug 24, 2026: "Trinity Crafters
// Market 9/12 9/19 and 9/26", 3 × $40) — three dates, not the two
// the later every-other-Saturday cadence suggested (§122 correction,
// Scott's invoice screenshot, Nov 29, 2026).
export const TUMBLER_SEPTEMBER_PLAN = [
  ['2026-09-12', 4000],
  ['2026-09-19', 4000],
  ['2026-09-26', 4000]
];

// Adds the September rows ONLY on top of the exact §121 precondition:
// the live tumbler rows are precisely the §120 fix's output (13 rows,
// $260 / 13 tumblers, per-date counts matching TUMBLER_FIX_PLAN, every
// row $20 / qty 1 and expense-dated on its market date). Any deviation
// — including the September rows already being present — and it does
// nothing, so it can never run twice or stack onto a changed ledger.
// The September events resolve at the Oct 10 event's location (the
// Hampton Inn Trinity dates); ambiguity aborts untouched.
export async function addSeptemberTumblerCredits(sql) {
  await ensureTumblerExpenseColumns(sql);
  const work = async tx => {
    const rows = await tx`select x.id, x.amount, x.tumbler_quantity, x.expense_date::text as expense_date, x.event_id, e.date::text as event_date, e.location_id from market.expenses x left join market.events e on e.id = x.event_id where lower(trim(x.category)) = 'tumbler credit' or lower(x.description) like '%tumbler credit%'`;
    const total = rows.reduce((n, r) => n + Number(r.amount || 0), 0);
    const qty = rows.reduce((n, r) => n + Number(r.tumbler_quantity || 0), 0);
    if (rows.length !== 13 || total !== 26000 || qty !== 13) return { added: false };
    const counts = new Map();
    for (const r of rows) {
      if (!r.event_id || !r.event_date) return { added: false };
      if (Number(r.amount) !== TUMBLER_CREDIT_CENTS || Number(r.tumbler_quantity) !== 1) return { added: false };
      if (dayKey(r.expense_date) !== r.event_date) return { added: false };
      counts.set(r.event_date, (counts.get(r.event_date) || 0) + 1);
    }
    if (counts.size !== TUMBLER_FIX_PLAN.length) return { added: false };
    for (const [day, cents] of TUMBLER_FIX_PLAN)
      if (counts.get(day) !== cents / TUMBLER_CREDIT_CENTS) return { added: false };
    const anchor = rows.find(r => r.event_date === '2026-10-10');
    if (!anchor || !anchor.location_id) return { added: false };
    const events = [];
    for (const [day, cents] of TUMBLER_SEPTEMBER_PLAN) {
      const found = await tx`select id, date from market.events where date = ${day} and location_id = ${anchor.location_id}`;
      if (found.length !== 1) return { added: false };
      events.push([found[0], cents / TUMBLER_CREDIT_CENTS]);
    }
    for (const [ev, count] of events) await insertTumblerRows(tx, ev, count);
    return { added: true };
  };
  if (sql.begin) return sql.begin(work);
  return work(sql);
}

// §122 (Scott, Nov 29, 2026): Sep 19 catch-up for the case where the
// original two-date §121 already fired before the three-date
// correction shipped. Applies ONLY on that exact intermediate state
// (17 rows, $340 / 17 tumblers: the §120 output plus Sep 12 + Sep 26,
// every row $20 / qty 1 dated on its market date, no Sep 19 rows yet)
// and adds Sep 19's two $20 rows, bringing the ledger to $380 / 19.
// Any other state — including the §121 three-date result — no-ops.
export async function addSeptember19TumblerCredit(sql) {
  await ensureTumblerExpenseColumns(sql);
  const work = async tx => {
    const rows = await tx`select x.id, x.amount, x.tumbler_quantity, x.expense_date::text as expense_date, x.event_id, e.date::text as event_date, e.location_id from market.expenses x left join market.events e on e.id = x.event_id where lower(trim(x.category)) = 'tumbler credit' or lower(x.description) like '%tumbler credit%'`;
    const total = rows.reduce((n, r) => n + Number(r.amount || 0), 0);
    const qty = rows.reduce((n, r) => n + Number(r.tumbler_quantity || 0), 0);
    if (rows.length !== 17 || total !== 34000 || qty !== 17) return { added: false };
    const counts = new Map();
    for (const r of rows) {
      if (!r.event_id || !r.event_date) return { added: false };
      if (Number(r.amount) !== TUMBLER_CREDIT_CENTS || Number(r.tumbler_quantity) !== 1) return { added: false };
      if (dayKey(r.expense_date) !== r.event_date) return { added: false };
      counts.set(r.event_date, (counts.get(r.event_date) || 0) + 1);
    }
    const expected = new Map(TUMBLER_FIX_PLAN.map(([day, cents]) => [day, cents / TUMBLER_CREDIT_CENTS]));
    expected.set('2026-09-12', 2);
    expected.set('2026-09-26', 2);
    if (counts.size !== expected.size) return { added: false };
    for (const [day, n] of expected) if (counts.get(day) !== n) return { added: false };
    const anchor = rows.find(r => r.event_date === '2026-10-10');
    if (!anchor || !anchor.location_id) return { added: false };
    const found = await tx`select id, date from market.events where date = '2026-09-19' and location_id = ${anchor.location_id}`;
    if (found.length !== 1) return { added: false };
    await insertTumblerRows(tx, found[0], 2);
    return { added: true };
  };
  if (sql.begin) return sql.begin(work);
  return work(sql);
}

// §123 (Scott, Nov 29, 2026): September top-up that tolerates the
// real live state. The exact-state guards in §121/§122 could never
// fire: the Sep 12, 2026 market day has NO event row in
// market.events (the app's seed calendar starts Sep 26, 2026; a
// Sep 19 event was re-created later, Sep 12 never was), so the
// September events never all resolved and the extension aborted
// whole. This top-up works per date instead: it requires the §120
// Oct–Dec output intact and no tumbler rows on any unexpected date,
// then for each September date adds only the rows still missing
// (2 per date = $40), resolving the day's event by date — and for a
// date with no event at all, recreating the missing market day from
// the Sep 19 event's setup (the Oct 10 event as fallback). Rows
// Scott logs by hand count toward a date's two, so manual and
// automatic logging can never stack past $40 a date.
export const TUMBLER_SEPTEMBER_DATES = ['2026-09-12', '2026-09-19', '2026-09-26'];

export async function topUpSeptemberTumblerCredits(sql) {
  await ensureTumblerExpenseColumns(sql);
  const work = async tx => {
    const rows = await tx`select x.amount, x.tumbler_quantity, x.expense_date::text as expense_date, x.event_id, e.date::text as event_date, e.location_id from market.expenses x left join market.events e on e.id = x.event_id where lower(trim(x.category)) = 'tumbler credit' or lower(x.description) like '%tumbler credit%'`;
    const counts = new Map();
    for (const r of rows) {
      if (Number(r.amount) !== TUMBLER_CREDIT_CENTS || Number(r.tumbler_quantity) !== 1) return { added: false };
      const day = r.event_date || dayKey(r.expense_date);
      counts.set(day, (counts.get(day) || 0) + 1);
    }
    const known = new Set([...TUMBLER_FIX_PLAN.map(([d]) => d), ...TUMBLER_SEPTEMBER_DATES]);
    for (const day of counts.keys()) if (!known.has(day)) return { added: false };
    for (const [day, cents] of TUMBLER_FIX_PLAN)
      if (counts.get(day) !== cents / TUMBLER_CREDIT_CENTS) return { added: false };
    const anchor = rows.find(r => r.event_date === '2026-10-10');
    if (!anchor || !anchor.location_id || !anchor.event_id) return { added: false };
    // Resolve every September event before inserting anything, so a
    // failure leaves the ledger untouched.
    const resolved = new Map();
    let template = null;
    for (const day of TUMBLER_SEPTEMBER_DATES) {
      const found = await tx`select * from market.events where date = ${day}`;
      const ev = found.length === 1 ? found[0] : found.find(e => e.location_id === anchor.location_id);
      if (!ev && found.length) return { added: false };
      if (ev) { resolved.set(day, ev); if (day === '2026-09-19') template = ev; }
    }
    if (!template) {
      const [anchorEv] = await tx`select * from market.events where id = ${anchor.event_id}`;
      template = anchorEv;
    }
    if (!template) return { added: false };
    let inserted = 0, createdEvent = false;
    for (const day of TUMBLER_SEPTEMBER_DATES) {
      let ev = resolved.get(day);
      if (!ev) {
        const [created] = await tx`insert into market.events(date, location_id, title, start_time, end_time, indoor_capacity, outdoor_capacity, indoor_price, outdoor_price, hallway_capacity, hallway_price, hallway_open, open, sold_out, indoor_open, outdoor_open) values(${day}, ${template.location_id}, ${template.title || 'Trinity Crafters Market'}, ${template.start_time || '10:00'}, ${template.end_time || '15:00'}, ${template.indoor_capacity}, ${template.outdoor_capacity}, ${template.indoor_price}, ${template.outdoor_price}, ${template.hallway_capacity ?? 0}, ${template.hallway_price ?? 4500}, ${template.hallway_open !== false}, ${template.open === true}, ${template.sold_out === true}, ${template.indoor_open !== false}, ${template.outdoor_open !== false}) returning id, date`;
        ev = created;
        createdEvent = true;
      }
      const need = 2 - (counts.get(day) || 0);
      if (need > 0) { await insertTumblerRows(tx, ev, need); inserted += need; }
    }
    return { added: inserted > 0, createdEvent };
  };
  if (sql.begin) return sql.begin(work);
  return work(sql);
}

// §124 (Scott, Nov 29, 2026): the other side of the barter ledger —
// the tumblers Ashley has actually MADE for Scott. Kept in its own
// table (not market.expenses) so made tumblers never pollute the
// expense reports; the Expenses screen nets them against the credit
// rows at $20 each and shows the final total still outstanding.
export async function ensureTumblerMadeTable(sql) {
  await sql`create table if not exists market.tumbler_made(id uuid primary key default gen_random_uuid(), made_date date not null, quantity integer not null check(quantity > 0), description text not null default '', created_at timestamptz not null default now())`;
  await sql`alter table market.tumbler_made enable row level security`;
}

export async function logTumblerMade(sql, { date, quantity, description } = {}) {
  const day = String(date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw Error('Enter the date she made them.');
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > 100) throw Error('Enter how many tumblers she made (1–100).');
  const desc = String(description || '').trim().slice(0, 300);
  await ensureTumblerMadeTable(sql);
  const [row] = await sql`insert into market.tumbler_made(made_date, quantity, description) values(${day}, ${qty}, ${desc}) returning id, made_date::text as made_date, quantity, description`;
  return row;
}

export async function deleteTumblerMade(sql, { id } = {}) {
  if (!id) throw Error('Choose an entry to remove.');
  await ensureTumblerMadeTable(sql);
  const rows = await sql`delete from market.tumbler_made where id = ${id} returning id`;
  if (!rows.length) throw Error('That entry is already gone.');
  return { ok: true };
}

export async function listTumblerMade(sql) {
  await ensureTumblerMadeTable(sql);
  return sql`select id, made_date::text as made_date, quantity, description, created_at from market.tumbler_made order by made_date, created_at`;
}

// One-time correction of the entries Scott flagged as "all wrong":
// four lumped rows, every one expense-dated Oct 20, 2026, totalling
// $120 / 6 tumblers, pointing at the Oct 10 / Nov 28 / Dec 5 /
// Jan 9 market dates. The fix applies ONLY while that exact state
// is present — any deviation and it does nothing — and replaces
// those rows with TUMBLER_FIX_PLAN ($260 / 13 tumblers) in one
// transaction, so it can never run twice or touch anything else.
// Dates the wrong rows already point at reuse those very events;
// the two dates in between (Oct 24, Nov 21) resolve at the Oct 10
// event's location, and any ambiguity aborts the fix untouched.
export async function fixTumblerCreditEntries(sql) {
  await ensureTumblerExpenseColumns(sql);
  const work = async tx => {
    const rows = await tx`select x.id, x.amount, x.tumbler_quantity, x.expense_date::text as expense_date, x.event_id, e.date::text as event_date, e.location_id from market.expenses x left join market.events e on e.id = x.event_id where lower(trim(x.category)) = 'tumbler credit' or lower(x.description) like '%tumbler credit%'`;
    const total = rows.reduce((n, r) => n + Number(r.amount || 0), 0);
    const qty = rows.reduce((n, r) => n + Number(r.tumbler_quantity || 0), 0);
    const byDate = new Map(rows.map(r => [r.event_date, r]));
    const wrongDates = ['2026-10-10', '2026-11-28', '2026-12-05', '2027-01-09'];
    if (rows.length !== 4 || total !== 12000 || qty !== 6 ||
        !rows.every(r => dayKey(r.expense_date) === '2026-10-20') ||
        !wrongDates.every(d => byDate.has(d))) return { fixed: false };
    const anchor = byDate.get('2026-10-10');
    if (!anchor.event_id || !anchor.location_id) return { fixed: false };
    const events = [];
    for (const [day, cents] of TUMBLER_FIX_PLAN) {
      let ev;
      if (byDate.has(day)) {
        const r = byDate.get(day);
        if (!r.event_id) return { fixed: false };
        ev = { id: r.event_id, date: day };
      } else {
        const found = await tx`select id, date from market.events where date = ${day} and location_id = ${anchor.location_id}`;
        if (found.length !== 1) return { fixed: false };
        ev = found[0];
      }
      events.push([ev, cents / TUMBLER_CREDIT_CENTS]);
    }
    for (const r of rows) await tx`delete from market.expenses where id = ${r.id}`;
    for (const [ev, count] of events) await insertTumblerRows(tx, ev, count);
    return { fixed: true };
  };
  if (sql.begin) return sql.begin(work);
  return work(sql);
}
