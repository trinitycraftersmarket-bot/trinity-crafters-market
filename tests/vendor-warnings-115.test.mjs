// §115 (Scott, Nov 28, 2026): the Attendees card gains a Pack-up
// warning and a Ban vendor button. The warning emails the vendor
// Scott's official warning letter AND records it — with the
// organizer's "why" note — permanently on the vendor's account,
// where it renders on their card at every future event. The card
// ban (unlike the silent §42 Applications ban) emails the vendor
// the reason, cancels all future bookings with NO refunds, and can
// be lifted again (unban) in case of error — lifting never restores
// the cancelled bookings. §118 moved the sheets into the shared
// discipline.js so every vendor card can carry them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const att = readFileSync(new URL('../public/v2/js/attendees.js', import.meta.url), 'utf8');
const disc = readFileSync(new URL('../public/v2/js/discipline.js', import.meta.url), 'utf8');
const api = readFileSync(new URL('../netlify/functions/api.mjs', import.meta.url), 'utf8');
const perm = readFileSync(new URL('../server/permissions.mjs', import.meta.url), 'utf8');
const codify = readFileSync(new URL('../database/codify-live-schema.sql', import.meta.url), 'utf8');

test('§115: the More sheet offers pack-up warning, ban and unban', () => {
  assert.ok(att.includes('data-more="warn"'), 'warn row exists');
  assert.ok(att.includes('<b>Pack-up warning</b>'), 'warn row is labelled');
  assert.ok(att.includes('data-more="ban"'), 'ban row exists');
  assert.ok(att.includes('<b>Ban vendor</b>'), 'ban row is labelled');
  assert.ok(att.includes('data-more="unban"'), 'unban row exists when a ban is active');
  assert.ok(att.includes('<b>Unban vendor</b>'), 'unban row is labelled');
  assert.ok(disc.includes("api('vendor-warn'"), 'warn posts to vendor-warn');
  assert.ok(disc.includes("api('ban-vendor'"), 'ban posts to ban-vendor');
  assert.ok(disc.includes("api('ban', { id: ban.id, active: false })"), 'unban reuses the §42 ban toggle');
});

test('§115: the ban sheet takes a reason and states the no-refund rule', () => {
  const sheet = disc.slice(disc.indexOf('export function banSheet'), disc.indexOf('export function unbanSheet'));
  assert.ok(sheet.includes('Reason (included in the email to the vendor)'), 'the reason box says it goes in the email');
  assert.ok(sheet.includes('name="reason"'), 'reason field exists');
  assert.ok(sheet.includes('required'), 'reason is required');
  assert.ok(sheet.includes('No refunds are issued for the cancelled bookings'), 'sheet states the no-refund rule');
  assert.ok(sheet.includes('cancels ALL their future bookings'), 'sheet states future bookings cancel');
});

test('§115: the warning sheet takes a why note, prefilled for pack-up', () => {
  const sheet = disc.slice(disc.indexOf('export function warnSheet'), disc.indexOf('export function banSheet'));
  assert.ok(sheet.includes('name="note"'), 'note field exists');
  assert.ok(sheet.includes('Packed up and left before the market ended.'), 'note is prefilled with the pack-up why');
  assert.ok(sheet.includes('stays on their account'), 'sheet says the warning persists');
});

test('§115: warnings and bans render on the vendor card and in the More sheet', () => {
  assert.ok(att.includes('warningsFor'), 'rows resolve their warnings');
  assert.ok(att.includes('banFor'), 'rows resolve their active ban');
  assert.ok(disc.includes('vendorWarnings'), 'matching reads the admin payload warnings');
  assert.ok(att.includes('warning${warns.length > 1'), 'the chip counts warnings');
  assert.ok(att.includes('on account</span>'), 'the chip says the warnings are on the account');
  assert.ok(att.includes('🚫 Banned</span>'), 'a banned vendor is badged on the card');
  assert.ok(att.includes('Warnings on their account'), 'the More sheet lists the warning history');
  assert.ok(att.includes('w.note'), 'the history shows WHY they were warned');
  assert.ok(att.includes('nice(w.event_date || w.created_at)'), 'the history dates each warning');
});

test('§115: the server stores warnings on the vendor account and emails them', () => {
  assert.ok(api.includes('create table if not exists market.vendor_warnings'), 'warnings table is ensured');
  assert.ok(api.includes("action==='vendor-warn'"), 'vendor-warn action exists');
  assert.ok(api.includes('insert into market.vendor_warnings'), 'the warning is recorded');
  assert.ok(api.includes('Written warning — '), 'the warning email is queued');
  assert.ok(api.includes('official warning regarding this violation of vendor event rules'), "the email is Scott's official-warning letter");
  assert.ok(api.includes('Dear ${v.name'), 'the greeting is personalized with the vendor name');
  assert.ok(api.includes('Trinity Crafters Market Management'), 'the letter signs as Management');
  assert.ok(api.includes('vendorWarnings:await sql`select * from market.vendor_warnings'), 'the admin payload carries warnings');
  assert.ok(codify.includes('create table if not exists market.vendor_warnings'), 'the schema is codified');
});

test('§115: the card ban bans, cancels future bookings and never refunds', () => {
  const ban = api.slice(api.indexOf("action==='ban-vendor'"), api.indexOf("action==='ban'"));
  assert.ok(ban.includes('insert into market.bans'), 'the ban is the shared §42 record');
  assert.ok(ban.includes('e.date>current_date'), 'only future bookings are cancelled');
  assert.ok(ban.includes("cancellation_reason='Vendor banned'"), 'cancellations carry the ban reason');
  assert.ok(ban.includes('No refunds will be issued for cancelled future bookings'), 'the ban email states the no-refund rule');
  assert.ok(ban.includes('Reason: ${reason}'), 'the email includes the organizer reason');
  assert.ok(ban.includes('already banned'), 'a double ban is refused');
  assert.ok(ban.includes('scanWaitlist'), 'freed spaces go back to the waitlist');
});

test('§115: warning is staff-with-attendees work; the card ban stays organizer-only', () => {
  assert.ok(perm.includes("'vendor-warn':'attendees'"), 'managers with attendees permission can warn');
  assert.ok(!perm.includes("'ban-vendor'"), 'ban-vendor is not delegated — admin only, like the §42 ban');
});
