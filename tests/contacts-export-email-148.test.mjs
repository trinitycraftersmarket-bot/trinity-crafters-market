// §148 (Scott, Dec 19, 2026): "I push it and nothing happens." The
// §147 export itself worked — Scott's screenshot showed the note
// "Exported 132 contacts." — but the Blob download is silently
// swallowed by his Android app shell: capacitor.config.json loads the
// LIVE site in a remote-URL WebView with no download listener, and the
// installed shell carries no Filesystem/Share plugin (adding one would
// mean Scott rebuilding his app, which is out). The fix is delivery:
// a new organizer-only email-contacts action mails the same export to
// Scott's own organizer inbox as a base64 attachment through the app's
// outbox/Resend machinery, confirmed sent from the outbox before the
// app is told it worked; the note under the buttons now answers every
// tap (Preparing… / counts / plain error) so a tap can never look dead.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');

test('§148: the shell is a remote-URL WebView with no native file plugins — email is the delivery that works', () => {
  const cap = JSON.parse(read('capacitor.config.json'));
  assert.equal(cap.server.url, 'https://trinitylutzmarkets.com', 'the shell loads the live site, so web fixes reach Scott without a rebuild');
  const pkg = JSON.parse(read('package.json'));
  const deps = Object.keys({...pkg.dependencies, ...pkg.devDependencies});
  assert.ok(!deps.some(d => d.includes('filesystem') || d.includes('/share')), 'no Filesystem/Share plugin is installed — a native share sheet would need an app rebuild');
});

test('§148: email-contacts is organizer-gated, attaches the export, confirms delivery and audits', () => {
  const tools = read('netlify/functions/organizer-tools.mjs');
  assert.ok(tools.includes("if(!u.admin)return json({error:'Organizer access only.'},403)"), 'organizer-tools keeps its admin gate');
  assert.ok(tools.includes("action==='email-contacts'"), 'the email-contacts action exists');
  assert.ok(tools.includes('queue(tx,u.email,'), 'the export is emailed to the signed-in organizer himself');
  assert.ok(tools.includes("Buffer.from('\\ufeff'+out.csv,'utf8').toString('base64')"), 'the CSV rides as a base64 attachment, BOM included for Excel');
  assert.ok(tools.includes("'contacts export emailed'"), 'the emailed export is audit-logged');
  assert.ok(tools.includes('Contacts email was not sent'), 'an unconfirmed send fails loudly instead of pretending');
  assert.ok(tools.includes('select sent_at,error from market.outbox where id=${queued.id}'), 'delivery is confirmed from the outbox, like the monthly invoice email');
  assert.ok(!read('netlify/functions/api.mjs').includes('email-contacts'), 'the vendor-facing api function has no email-contacts action');
});

test('§148: the Organizer Tools card offers Download CSV and Email it to me, and the note answers every tap', () => {
  const setup = read('public/v2/js/setup.js');
  assert.ok(setup.includes('id="su-export-contacts"'), 'the download button remains');
  assert.ok(setup.includes('>Download CSV</button>'), 'the download button is plainly labelled');
  assert.ok(setup.includes('id="su-export-email"'), 'the email button exists');
  assert.ok(setup.includes('>Email it to me</button>'), 'the email button is plainly labelled');
  assert.ok(setup.includes("toolsCall('email-contacts', {})"), 'the email button calls the organizer endpoint');
  assert.ok(setup.includes("'Preparing your file…'"), 'a download tap immediately shows Preparing… in the note');
  assert.ok(setup.includes("'Emailing the file to you…'"), 'an email tap immediately shows progress in the note');
  assert.ok(setup.includes("'Export failed: ' + e.message"), 'a failed export writes the error into the note, not just a toast');
  assert.ok(setup.includes("'Email failed: ' + e.message"), 'a failed email writes the error into the note, not just a toast');
  assert.ok(setup.includes("'Emailed ' + (out.count || 0) + ' contacts to '"), 'a successful email reports the count and recipient in the note');
  assert.ok(read('public/v2/js/version.js').includes("VERSION = '20261222-150'"), 'version.js carries the §148 stamp');
});
