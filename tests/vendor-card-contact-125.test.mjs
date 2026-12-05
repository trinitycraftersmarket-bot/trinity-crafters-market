// §125 (Scott, Dec 4, 2026): vendor cards carry enough info to
// identify a vendor from an inbound email. A vendor wrote to the
// market address the night before a market under a bare surname
// ("Welderman" <welderman4778@gmail.com> — Covid, can't come
// tomorrow) and Scott could not tell who it was: the Event Day
// card showed only business, name and category — no email, no
// phone, no spot — even though the row data (and the search)
// already carried all three.
// Pins:
//  - the Event Day card renders the spot beside name/category;
//  - the Event Day card renders an email · phone contact line
//    (only when the row carries either);
//  - the Event Day search box says it searches email/phone too;
//  - the Online Check-In card adds the phone to its contact
//    line (it already showed the email);
//  - the version stamp moved to 20261204-125.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const read = f => readFile(join(root, f), 'utf8');

test('eventday card: spot rides the name line; email + phone get their own line', async () => {
  const src = await read('public/v2/js/eventday.js');
  assert.match(src, /r\.category \? ' · ' \+ esc\(r\.category\) : ''\}\$\{r\.space \? ' · ' \+ esc\(r\.space\) : ''\}/,
    'the spot shows beside name and category');
  assert.match(src, /\(r\.email \|\| r\.phone\) \? `<div class="contact">\$\{esc\(r\.email/,
    'an email/phone contact line renders when the row carries either');
  assert.match(src, /Search business, name, email or phone…/,
    'the search box advertises that email and phone match');
});

test('checkin card: the phone joins the contact line', async () => {
  const src = await read('public/v2/js/checkin.js');
  assert.match(src, /esc\(r\.email \|\| ''\)\}\$\{r\.phone \? ' · ' \+ esc\(r\.phone\) : ''\}/,
    'the Online Check-In card shows the phone beside name and email');
});

test('version stamp: moved past 20261129-124', async () => {
  const v = await read('public/v2/js/version.js');
  assert.match(v, /VERSION = '20261204-\d+'/);
  assert.doesNotMatch(v, /20261129-124/);
});
