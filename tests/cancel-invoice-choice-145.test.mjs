// §145 — the cancel-time invoice choice (Scott, Dec 19, 2026: "App
// asks me each time: when a booking cancels, I choose void or keep").
// §138 voided the Stripe invoice automatically on every cancellation.
// Now, when an ORGANIZER cancels interactively and the booking carries
// a live OPEN Stripe invoice, the app asks first — "Void the open
// Stripe invoice, or keep it open?" — with Void preselected as the
// default. The cancel completes either way; the choice is about the
// invoice only, and a 'keep' is written to the audit log.
//
// Wiring (netlify/functions/api.mjs): the v2 client opts in with
// invoice_choice_prompt; with no choice yet, the booking action, the
// imported-attendance remove, the mass no-show and the ban-vendor
// flow answer {needs_invoice_choice:true} and change NOTHING; the
// client shows the shared invoiceChoiceSheet and calls back with
// invoice_choice 'void' | 'keep'. 'void' runs the §138 void; 'keep'
// runs keepStripeInvoiceOnCancel (audit only — the invoice stays
// payable, and no sweep ever voids a cancelled booking's invoice).
// Clients that never opt in (the parked classic app) keep the exact
// §138 behavior. The automated paths are untouched: the 24h payment-
// hold auto-cancel and the monthly-billing auto-cancel still void
// (maintenance.mjs), Mark as comped still voids (§143), and the
// monthly-invoice row cancels still void (monthly-invoices.mjs).
//
// Behavioral tests stub fetch at the Stripe API boundary and run the
// real server/stripe.mjs against PGlite, like §137/§138.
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

test('§145: stripe.mjs exports the prompt gate and the audited keep', () => {
  const stripe = read('server/stripe.mjs');
  assert.ok(stripe.includes('export async function fetchOpenStripeInvoice('), 'the prompt gate exists');
  assert.ok(stripe.includes("if(!inv||inv.status!=='open')return null;"), "only a live 'open' invoice earns the question");
  assert.ok(stripe.includes('export async function keepStripeInvoiceOnCancel('), 'the audited keep exists');
  assert.ok(stripe.includes("'stripe invoice kept open on cancel'"), 'the keep audit action exists');
  assert.ok(stripe.includes('export async function voidStripeInvoiceOnCancel('), 'the §138 void is kept for the void choice');
});

test('§145: every interactive organizer cancel path asks, then applies the choice', () => {
  const api = read('netlify/functions/api.mjs');
  assert.ok(api.includes('fetchOpenStripeInvoice,keepStripeInvoiceOnCancel'), 'api.mjs imports the §145 helpers');
  // The gate: prompt-flagged, choiceless calls with an open invoice
  // answer needs_invoice_choice before any mutation.
  assert.ok(api.includes("if(p.status==='cancelled'&&p.invoice_choice_prompt===true&&!cancelInvoiceChoice)"),
    'the booking action gates the cancel on the choice');
  assert.ok(api.includes("if(p.invoice_choice_prompt===true&&!invoiceChoice)"),
    'the imported-attendance remove gates the cancel on the choice');
  assert.ok(api.includes('const noshowInvoiceChoice='), 'the mass no-show reads the batch choice');
  assert.ok(api.includes('const banInvoiceChoice='), 'the ban-vendor flow reads the batch choice');
  assert.ok((api.match(/needs_invoice_choice:true/g) || []).length >= 4,
    'all four interactive paths can answer needs_invoice_choice');
  // The choice applied after the cancel commits.
  assert.ok(api.includes("if(cancelInvoiceChoice==='keep')await keepStripeInvoiceOnCancel(sql,u,cancelStripeRef,{id:p.id});"),
    'booking cancel: keep audits instead of voiding');
  assert.ok(api.includes("if(invoiceChoice==='keep')await keepStripeInvoiceOnCancel(sql,u,cancelStripeRef,{id:p.id,imported:true});"),
    'imported remove: keep audits instead of voiding');
  assert.ok(api.includes("if(noshowInvoiceChoice==='keep')await keepStripeInvoiceOnCancel(sql,u,v.invoice_reference,{id:v.id,no_show:true});"),
    'mass no-show: keep audits instead of voiding');
  assert.ok(api.includes("if(banInvoiceChoice==='keep')await keepStripeInvoiceOnCancel(sql,u,r.invoice,"),
    'ban-vendor: keep audits instead of voiding');
});

test('§145: automated and out-of-scope paths still void exactly as before', () => {
  const maint = read('netlify/functions/maintenance.mjs');
  assert.ok(maint.includes("await voidStripeInvoiceOnCancel(sql,'system',b.invoice_reference,{id:b.id,auto_cancel:true});"),
    'the 24-hour payment-hold auto-cancel still voids — no human to ask');
  assert.ok(maint.includes('monthly_invoice_id:vi.id,auto_cancel:true'),
    'the monthly-billing bookings auto-cancel still voids');
  assert.ok(!maint.includes('invoice_choice'), 'maintenance never asks');
  const monthly = read('netlify/functions/monthly-invoices.mjs');
  assert.ok(monthly.includes('await voidStripeInvoiceOnCancel(sql,u,cur.stripe_invoice_id,{monthly_invoice_id:id});'),
    'cancelling a monthly invoice row still voids its Stripe invoice (monthly bills are not booking cancels)');
  assert.ok(!monthly.includes('invoice_choice'), 'monthly-invoices never asks');
  const payState = read('server/payment-state.mjs');
  assert.ok(payState.includes('await voidStripeInvoiceOnCancel(sql,actor,b.invoice_reference,{id:b.id,comped:true});'),
    'Mark as comped (§143) still voids — a comp is a deliberate action, not a cancel');
  assert.ok(!payState.includes('invoice_choice'), 'the comp path never asks');
});

test('§145: the v2 client asks with one shared, unmissable sheet', () => {
  const disc = read('public/v2/js/discipline.js');
  assert.ok(disc.includes('export function invoiceChoiceSheet('), 'the shared choice sheet exists');
  assert.ok(disc.includes('Void the open Stripe invoice, or keep it open?') || disc.includes('your choice is only about the invoice'),
    'the sheet frames the choice as invoice-only');
  assert.ok(disc.includes('btn danger big" id="v2-inv-choice-void"'), 'Void is the big danger button, first');
  assert.ok(disc.includes('btn big" id="v2-inv-choice-keep"'), 'Keep is the second big button');
  assert.ok(disc.includes('The cancellation has NOT happened yet.'), 'the sheet says plainly that nothing is cancelled yet');
  const css = read('public/v2/css/app.css');
  assert.ok(css.includes('.sheet-actions.stack{flex-direction:column;align-items:stretch}'), 'the choice buttons stack full-width');
  assert.ok(css.includes('.btn.big{min-height:58px'), 'the choice buttons are oversized for a phone');
  for (const f of ['public/v2/js/attendees.js', 'public/v2/js/eventday.js', 'public/v2/js/manager.js']) {
    const src = read(f);
    assert.ok(src.includes('invoice_choice_prompt: true'), f + ' opts its cancels into the prompt');
    assert.ok(src.includes('needs_invoice_choice'), f + ' handles the needs-choice answer');
    assert.ok(src.includes('invoiceChoiceSheet'), f + ' shows the shared choice sheet');
  }
  assert.ok(disc.includes("api('ban-vendor', { id: r.id, imported: r.imported, reason, invoice_choice_prompt: true"),
    'the ban sheet opts into the prompt too');
});

test('§145: version stamp is 20261219-146', () => {
  assert.ok(read('public/v2/js/version.js').includes("VERSION = '20261219-146'"), 'version.js carries the §145 stamp');
});

// A tiny fake Stripe: invoice statuses by id, GET-only replies with
// amount_due/currency, and a call log. Mirrors the §138 stub.
function stubStripe(invoices) {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url), method = opts.method || 'GET';
    calls.push({ url: u, method });
    const reply = v => ({ ok: true, status: 200, json: async () => v });
    const m = u.match(/\/v1\/invoices\/(in_[a-z0-9]+)$/i);
    if (!m || method !== 'GET') throw Error('unexpected Stripe call: ' + method + ' ' + u);
    const id = m[1];
    if (!(id in invoices)) return { ok: false, status: 404, json: async () => ({ error: { message: 'No such invoice' } }) };
    return reply({ id, status: invoices[id], amount_due: 4500, currency: 'usd' });
  };
  return { calls, restore: () => { globalThis.fetch = realFetch; } };
}

async function withKey(fn) {
  process.env.STRIPE_SECRET_KEY = 'sk_test_stub';
  try { return await fn(); }
  finally { delete process.env.STRIPE_SECRET_KEY; }
}

test('fetchOpenStripeInvoice: only a live open invoice earns the question', async () => {
  const { fetchOpenStripeInvoice } = await import('../server/stripe.mjs');
  await withKey(async () => {
    const invoices = { in_open1: 'open', in_paid1: 'paid', in_void1: 'void', in_draft1: 'draft', in_unc1: 'uncollectible' };
    const stub = stubStripe(invoices);
    try {
      assert.deepEqual(await fetchOpenStripeInvoice('in_open1'),
        { id: 'in_open1', status: 'open', amount_due: 4500, currency: 'usd' },
        'an open invoice returns its amount due for the prompt');
      assert.equal(await fetchOpenStripeInvoice('in_paid1'), null, 'a paid invoice never prompts (the §138 skip already covers it)');
      assert.equal(await fetchOpenStripeInvoice('in_void1'), null, 'an already-void invoice never prompts');
      assert.equal(await fetchOpenStripeInvoice('in_draft1'), null, 'a draft was never sent — no prompt, the §138 void deletes it');
      assert.equal(await fetchOpenStripeInvoice('in_unc1'), null, 'an uncollectible invoice never prompts');
      assert.equal(await fetchOpenStripeInvoice('in_missing'), null, 'a missing invoice never prompts');
      const before = stub.calls.length;
      assert.equal(await fetchOpenStripeInvoice('GD-12345'), null, 'a manual reference never prompts');
      assert.equal(await fetchOpenStripeInvoice(null), null);
      assert.equal(stub.calls.length, before, 'manual refs never reach Stripe');
    } finally { stub.restore(); }
  });
  assert.equal(await fetchOpenStripeInvoice('in_open1'), null,
    'without the key the gate reports null — the cancel falls through to the §138 void instead of stranding');
});

async function seededDb() {
  const db = new PGlite();
  await db.exec(`create schema market;
    create table market.audit(id uuid primary key default gen_random_uuid(), actor text, action text, detail jsonb, created_at timestamptz default now());`);
  return { db, sql: pgliteSql(db) };
}

test('keepStripeInvoiceOnCancel audits the choice and never throws', async () => {
  const { sql } = await seededDb();
  const { keepStripeInvoiceOnCancel } = await import('../server/stripe.mjs');
  const actor = { email: 'org@example.com' };
  const r = await keepStripeInvoiceOnCancel(sql, actor, 'in_keep1', { id: 'booking-9' });
  assert.deepEqual(r, { kept: true });
  assert.equal(await keepStripeInvoiceOnCancel(sql, actor, null, { id: 'booking-10' }), null);
  assert.equal(await keepStripeInvoiceOnCancel(sql, actor, 'GD-999', { id: 'booking-11' }), null, 'manual references are ignored silently');
  const rows = await sql`select action,detail from market.audit`;
  assert.equal(rows.length, 1, 'exactly one audit row — the kept invoice only');
  assert.equal(rows[0].action, 'stripe invoice kept open on cancel');
  assert.equal(rows[0].detail.stripe_invoice_id, 'in_keep1', 'the audit names the invoice');
  assert.equal(rows[0].detail.id, 'booking-9', 'the audit names the booking');
  assert.equal(rows[0].detail.choice, 'keep', 'the audit records the choice itself');
});
