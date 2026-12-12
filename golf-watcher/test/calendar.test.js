// The scripts that use Bradley's calendar (commands.js, gate.js), run end to end against a fake Google
// (test/fake-google.js, preloaded): Discord/Pocket commands write the "Personal: golf watch" event, the gate counts its
// WANT days, and Google's bad moments (a 503, a saved-but-lost insert) neither lose a change nor make a second event.
// Synthetic events only; a throwaway generated key, so CI's real secrets are never used.
'use strict';
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process'), crypto = require('crypto');
const dir = path.join(__dirname, '..');
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = JSON.stringify({ client_email: 'demo@example.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'golf-cal-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;

/** Runs `node <script> …args` with a fake Google holding `events`; `fail` = methods whose next call answers 503 once. */
function run(script, args, { events = [], fail = [] } = {}) {
  const cwd = fs.mkdtempSync(path.join(tmp, 'run-')), google = path.join(cwd, 'google.json'), wants = path.join(cwd, 'wants.json');
  fs.mkdirSync(path.join(cwd, 'state'));
  fs.writeFileSync(google, JSON.stringify({ events, fail, calls: [] }));
  fs.writeFileSync(wants, JSON.stringify({ timezone: 'America/Denver', radiusMiles: 40, wants: [] }));
  const r = cp.spawnSync(process.execPath, ['-r', path.join(__dirname, 'fake-google.js'), path.join(dir, script), ...args], { cwd, encoding: 'utf8',
    env: { ...process.env, FAKE_GOOGLE: google, GOLF_WANTS_FILE: wants, GCAL_SA_KEY: KEY, GCAL_CALENDAR_ID: `demo-${++n}@example.com`, DISCORD_WEBHOOK_URL: '', DISCORD_BOT_TOKEN: '', DISCORD_CHANNEL_ID: '' } });
  return { ...r, google: JSON.parse(fs.readFileSync(google, 'utf8')), wantsFile: JSON.parse(fs.readFileSync(wants, 'utf8')) };
}
const golfWatch = description => ({ id: 'golfwatch1', summary: 'Personal: golf watch', description });

test('a command with no golf watch event yet creates exactly one, even when Google saves it but the answer is lost', () => {
  const r = run('commands.js', ['--text', 'watch Sat 7-11 for 4'], { fail: ['POST'] });
  assert.strictEqual(r.status, 3, r.stderr);   // 3 = changed
  const evs = r.google.events.filter(e => e.summary === 'Personal: golf watch');
  assert.strictEqual(evs.length, 1, 'one event, not two');
  assert.match(evs[0].description, /^WANT: \d{4}-\d{2}-\d{2} 07:00-11:00 4 players$/m);
  assert.match(evs[0].description, /GOLF-WATCH$/);
  assert.deepStrictEqual(r.google.calls.map(c => c.method), ['GET', 'POST', 'POST', 'GET'], 'search, insert (503), retry (409), read it back');
  assert.deepStrictEqual(r.wantsFile.wants, [], 'calendar mode: wants.json is left alone');
});

test('a command patches the existing event: COURSE lines and notes kept, the new WANT line added', () => {
  const r = run('commands.js', ['--text', 'watch Sun 13-16 for 2 at Wellshire'], { events: [golfWatch('Demo note\nCOURSE: Demo Links\nWANT: 2099-06-13 07:00-11:00 4 players\nGOLF-WATCH')], fail: ['PATCH'] });
  assert.strictEqual(r.status, 3, r.stderr);
  assert.strictEqual(r.google.events.length, 1);
  const d = r.google.events[0].description.split('\n');
  assert.deepStrictEqual(d.slice(0, 2), ['Demo note', 'COURSE: Demo Links']);
  assert.ok(d.includes('WANT: 2099-06-13 07:00-11:00 4 players'), 'the earlier want is kept');
  assert.ok(d.some(l => /^WANT: \d{4}-\d{2}-\d{2} 13:00-16:00 2 players at Wellshire$/.test(l)), d.join(' | '));
  assert.strictEqual(d.at(-1), 'GOLF-WATCH');
  assert.deepStrictEqual(r.google.calls.filter(c => c.method === 'PATCH').map(c => c.id), ['golfwatch1', 'golfwatch1'], 'a 503 on the patch is retried');
});

test('"list" reads the calendar and changes nothing', () => {
  const r = run('commands.js', ['--text', 'list'], { events: [golfWatch('COURSE: Demo Links\nWANT: 2099-06-13 07:00-11:00 4 players\nGOLF-WATCH')] });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /Sat, Jun 13 7:00 AM–11:00 AM for 4/);
  assert.deepStrictEqual(r.google.calls.map(c => c.method), ['GET']);
});

test('gate.js counts the calendar WANT days, through a Calendar 503', () => {
  const r = run('gate.js', [], { events: [golfWatch('WANT: 2099-06-13 07:00-11:00 4 players\nWANT: 2099-06-14 11:00-09:00 2 players\nGOLF-WATCH')], fail: ['GET'] });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout.trim(), '1', 'the backwards window is skipped');
  assert.match(r.stderr, /Skipping .*2099-06-14/);
  assert.strictEqual(r.google.calls.length, 2, 'the 503 was retried');
});

test('a price cap goes to the calendar as a MAX PRICE line under its WANT line; other days\' caps are kept, a stopped day\'s goes with it', () => {
  const before = 'Demo note\nCOURSE: Demo Links\nWANT: 2099-06-13 07:00-11:00 4 players\nMAX PRICE: 2099-06-13 07:00-11:00 $50\nWANT: 2099-06-14 08:00-10:00 2 players\nMAX PRICE: 2099-06-14 08:00-10:00 $35\nGOLF-WATCH';
  const r = run('commands.js', ['--text', 'watch Sun 13-16 for 2 at Wellshire under $40'], { events: [golfWatch(before)] });
  assert.strictEqual(r.status, 3, r.stderr);
  const d = r.google.events[0].description.split('\n');
  assert.deepStrictEqual(d.slice(0, 2), ['Demo note', 'COURSE: Demo Links']);
  const under = (want, cap) => { const k = d.indexOf(want); return k > 0 && d[k + 1] === cap; };
  assert.ok(under('WANT: 2099-06-13 07:00-11:00 4 players', 'MAX PRICE: 2099-06-13 07:00-11:00 $50') && under('WANT: 2099-06-14 08:00-10:00 2 players', 'MAX PRICE: 2099-06-14 08:00-10:00 $35'), d.join(' | '));
  assert.strictEqual(d.filter(l => l.startsWith('MAX PRICE:')).length, 3, 'existing caps kept once');
  const i = d.findIndex(l => / 13:00-16:00 2 players at Wellshire$/.test(l));
  assert.ok(i > 0 && /^MAX PRICE: \d{4}-\d{2}-\d{2} 13:00-16:00 \$40$/.test(d[i + 1]), d.join(' | '));
  const stop = run('commands.js', ['--text', 'stop 2099-06-13'], { events: [golfWatch(before)] });
  assert.strictEqual(stop.status, 3, stop.stderr);
  assert.doesNotMatch(stop.google.events[0].description, /2099-06-13/, 'the WANT line and its cap both go');
  assert.match(stop.google.events[0].description, /MAX PRICE: 2099-06-14 08:00-10:00 \$35/);
  const list = run('commands.js', ['--text', 'list'], { events: [golfWatch(before)] });
  assert.match(list.stdout, /Sat, Jun 13 7:00 AM–11:00 AM for 4 up to \$50/);
});

test('gate.js counts a capped calendar watch like any other (the cap never makes a WANT line unreadable)', () => {
  const r = run('gate.js', [], { events: [golfWatch('WANT: 2099-06-13 07:00-11:00 4 players\nMAX PRICE: 2099-06-13 07:00-11:00 $50\nWANT: 2099-06-14 07:00-11:00 2 players under $40\nGOLF-WATCH')] });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout.trim(), '2');
  assert.doesNotMatch(r.stderr, /Skipping/);
});
