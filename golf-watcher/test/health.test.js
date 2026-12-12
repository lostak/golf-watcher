// Tee-sheet outages (health.js): a source that keeps failing gets ONE Discord notice and one "back" notice; a single bad
// check stays quiet. Before, a broken GolfNow just stopped alerting with no word, and an all-sources failure warned every
// 5 minutes. Synthetic times only.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const H = require('../health');
const dir = path.join(__dirname, '..');
const TZ = 'America/Denver';
const at = (hhmm, day = '2099-06-13') => new Date(`${day}T${hhmm}:00-06:00`);   // Denver summer time
// run the tracker over a list of checks: each is [time, failed-map, ok-list, day]; returns every check's result
function checks(list, start = {}) {
  let state = start; const out = [];
  for (const [t, failed, ok = ['Denver Golf'], day] of list) { const r = H.track(state, { ok, failed, now: at(t, day) }); state = r.state; out.push(r); }
  return out;
}

test('one failed check is quiet; 3 in a row over 15 minutes gets one notice, then nothing more while it stays down', () => {
  const r = checks([
    ['09:10', { GolfNow: 'timeout 60000ms exceeded' }],
    ['09:15', { GolfNow: 'timeout 60000ms exceeded' }],
    ['09:20', { GolfNow: 'no course-search call seen' }],   // 3 checks but only 10 minutes: still quiet
    ['09:25', { GolfNow: 'no course-search call seen' }],   // 15 minutes: say it
    ['09:30', { GolfNow: 'no course-search call seen' }],
    ['10:30', { GolfNow: 'no course-search call seen' }],
  ]);
  assert.deepStrictEqual(r.map(x => x.down.length), [0, 0, 0, 1, 0, 0]);
  assert.strictEqual(r[3].down[0].source, 'GolfNow');
  assert.strictEqual(r[3].down[0].fails, 4);
  assert.strictEqual(r[5].state.GolfNow.since, at('09:10').toISOString(), 'the outage keeps its start time');
  assert.ok(r.every(x => !x.back.length));
});

test('a blip that recovers before the notice says nothing either way', () => {
  const r = checks([['09:10', { GolfNow: 'x' }], ['09:15', { GolfNow: 'x' }], ['09:20', {}, ['GolfNow']]]);
  assert.ok(r.every(x => !x.down.length && !x.back.length));
  assert.deepStrictEqual(r[2].state, {});
});

test('an announced outage gets one "back" notice when the source loads again', () => {
  const r = checks([['09:00', { Foothills: 'x' }], ['09:05', { Foothills: 'x' }], ['09:10', { Foothills: 'x' }], ['09:15', { Foothills: 'x' }], ['09:20', {}, ['Foothills']], ['09:25', {}, ['Foothills']]]);
  assert.deepStrictEqual(r.map(x => x.down.length), [0, 0, 0, 1, 0, 0]);
  assert.deepStrictEqual(r.map(x => x.back.length), [0, 0, 0, 0, 1, 0]);
  assert.deepStrictEqual(r[4].back[0], { source: 'Foothills', since: at('09:00').toISOString() });
});

test('a streak broken by a long pause (no watches overnight) starts over; an announced one is not announced twice', () => {
  const quiet = checks([['20:50', { GolfNow: 'x' }], ['20:55', { GolfNow: 'x' }], ['06:00', { GolfNow: 'x' }, [], '2099-06-14']]);
  assert.strictEqual(quiet[2].state.GolfNow.fails, 1, '9 hours later the count restarts');
  const told = checks([['20:30', { GolfNow: 'x' }], ['20:35', { GolfNow: 'x' }], ['20:40', { GolfNow: 'x' }], ['20:45', { GolfNow: 'x' }]]);
  assert.strictEqual(told[3].down.length, 1);
  const morning = H.track(told[3].state, { failed: { GolfNow: 'x' }, now: at('06:00', '2099-06-14') });
  for (const t of ['06:05', '06:10', '06:20']) Object.assign(morning, H.track(morning.state, { failed: { GolfNow: 'x' }, now: at(t, '2099-06-14') }));
  assert.strictEqual(morning.down.length, 0, 'still down the next morning: no second warning');
  assert.strictEqual(H.track(morning.state, { ok: ['GolfNow'], now: at('07:00', '2099-06-14') }).back.length, 1, 'but it does say when it is back');
});

test('a source not tried this run is kept for a while, then forgotten', () => {
  const s = { 'Old Club': { since: at('09:00').toISOString(), last: at('09:00').toISOString(), fails: 1, reason: 'x' } };
  assert.ok(H.track(s, { ok: ['GolfNow'], now: at('12:00') }).state['Old Club']);
  assert.ok(!H.track(s, { ok: ['GolfNow'], now: at('12:00', '2099-06-16') }).state['Old Club']);
});

test('the Discord notice names the source, since when, what still works, and the reason', () => {
  const [, , , r] = checks([['09:10', { GolfNow: 'all 24 tee-sheet requests failed (403)' }], ['09:15', { GolfNow: 'x' }], ['09:20', { GolfNow: 'x' }], ['09:25', { GolfNow: 'all 24 tee-sheet requests failed (403)' }]]);
  const msg = H.noticeText({ ...r, reading: 13, tz: TZ, now: at('09:25') });
  assert.match(msg, /^⚠️ \*Golf watcher can't read GolfNow\* \(since 9:10 AM, 4\+ checks in a row\)\. New tee times there won't alert until it loads again – I'll post here when it does\. Still reading 13 other tee sheets\.\n_GolfNow: all 24 tee-sheet requests failed \(403\)_$/);
  const none = H.noticeText({ down: [{ source: 'GolfNow', since: at('09:10').toISOString(), fails: 3, reason: 'x' }, { source: 'Denver Golf', since: at('09:12').toISOString(), fails: 3, reason: 'y' }], reading: 0, tz: TZ, now: at('09:30') });
  assert.match(none, /can't read GolfNow and Denver Golf\* \(since 9:10 AM, 3\+ checks in a row\)\. New tee times there won't alert until they load again – I'll post here when they do\. Nothing else loaded either/);
  const back = H.noticeText({ back: [{ source: 'GolfNow', since: at('09:10').toISOString() }], tz: TZ, now: at('11:00', '2099-06-14') });
  assert.strictEqual(back, '✅ *GolfNow is readable again* (out since Jun 13, 9:10 AM). Anything that opened there in the meantime alerts now if it is still open.');
  assert.strictEqual(H.noticeText({ down: [], back: [], tz: TZ }), null);
});

test('watch.js: every source goes through the tracker; no more "could not read any tee sheets" every run; club names read well', () => {
  const src = fs.readFileSync(path.join(dir, 'watch.js'), 'utf8');
  assert.ok(!/could not read any tee sheets/.test(src), 'the every-run warning is gone');
  assert.match(src, /health\.track\(healthPrev, \{ ok: okSources, failed \}\)/);
  assert.match(src, /all \$\{tried\} tee-sheet requests failed/, 'GolfNow counts as down when every course request fails');
  const chronoName = new Function(src.match(/const chronoName = [^\n]+/)[0] + '; return chronoName;')();
  assert.strictEqual(chronoName('fox-hollow-golf-club--2'), 'Fox Hollow Golf Club');
  assert.strictEqual(chronoName('south-suburban-golf-club'), 'South Suburban Golf Club');
});

test('Discord "list" says how long a tee sheet has been unreadable', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'golf-health-'));
  try {
    fs.mkdirSync(path.join(tmp, 'state'));
    const wants = [{ date: '2099-06-14', from: '07:00', to: '11:00', players: 2 }];
    fs.writeFileSync(path.join(tmp, 'wants.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dir, 'wants.json'), 'utf8')), wants }));
    fs.writeFileSync(path.join(tmp, 'state', 'app.json'), JSON.stringify({ checked: at('09:58').toISOString(), wants, found: [],
      errors: ['GolfNow', 'Foothills'], down: { GolfNow: at('08:05').toISOString(), Foothills: at('09:58').toISOString() } }));
    const r = cp.spawnSync(process.execPath, [path.join(dir, 'commands.js'), '--text', 'list'], { cwd: tmp, encoding: 'utf8',
      env: { ...process.env, GOLF_WANTS_FILE: path.join(tmp, 'wants.json'), GOLF_NOW: at('10:00').toISOString(), GCAL_SA_KEY: '', DISCORD_WEBHOOK_URL: '' } });
    assert.ok([0, 3].includes(r.status), r.stderr);
    assert.match(r.stdout, /\(couldn't read: GolfNow since 8:05 AM, Foothills; "sources" for details\)\./, 'a long outage says since when; a one-off just names it');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('"sources" status: failing tee sheets first with since when, checks in a row and why; then the ones reading', () => {
  const app = { checked: at('09:58').toISOString(), read: ['Denver Golf', 'Foothills', 'Arvada'], errors: ['GolfNow', 'Lake Arbor'] };
  const health = { GolfNow: { since: at('08:05').toISOString(), last: at('09:58').toISOString(), fails: 23, reason: 'all 24 tee-sheet requests failed (403)', told: at('08:20').toISOString() },
    'Lake Arbor': { since: at('09:53').toISOString(), last: at('09:58').toISOString(), fails: 2, reason: 'timeout   60000ms\nexceeded' } };
  const msg = H.statusText({ app, health, tz: TZ, now: at('10:00') });
  assert.strictEqual(msg, [
    'Tee sheets at the last check (2 min ago): 3 of 5 reading.',
    '⚠️ GolfNow – down since 8:05 AM, 23 checks in a row',
    '   ↳ all 24 tee-sheet requests failed (403)',
    '⚠️ Lake Arbor – down since 9:53 AM, 2 checks in a row (no alert yet: a blip clears on its own)',
    '   ↳ timeout 60000ms exceeded',
    '✅ Reading: Denver Golf, Foothills, Arvada',
    "I post here once when a tee sheet stays down 3+ checks (15+ min), and again when it's back.",
  ].join('\n'));
  // a one-check failure, and a health file that doesn't know the source (older state): just "failed the last check"
  assert.match(H.statusText({ app: { ...app, errors: ['GolfNow'] }, health: {}, tz: TZ, now: at('10:00') }), /^⚠️ GolfNow – failed the last check$/m);
  assert.strictEqual(H.statusText({ app: { checked: at('09:58').toISOString(), read: ['GolfNow'], errors: [] }, tz: TZ, now: at('10:00') }),
    'Tee sheets at the last check (2 min ago): 1 of 1 reading.\n✅ Reading: GolfNow');
  assert.match(H.statusText({ app: { checked: at('06:00').toISOString(), read: ['GolfNow'], errors: [] }, tz: TZ, now: at('10:00') }), /\(4 h ago\).*\n.*\nNo check for a while: that is normal when nothing is being watched\./);
  assert.match(H.statusText({ app: {}, tz: TZ }), /^No tee-sheet check has run yet/);
  // app.json from before "read" was saved: count only the failures
  assert.match(H.statusText({ app: { checked: at('09:58').toISOString(), errors: ['GolfNow'] }, tz: TZ, now: at('10:00') }), /^Tee sheets at the last check \(2 min ago\): 1 not reading\.$/m);
});

test('Discord "sources" / "is golfnow down?" reply with the tee-sheet status; "help" lists it', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'golf-health-'));
  try {
    fs.mkdirSync(path.join(tmp, 'state'));
    fs.writeFileSync(path.join(tmp, 'wants.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dir, 'wants.json'), 'utf8')), wants: [] }));
    fs.writeFileSync(path.join(tmp, 'state', 'app.json'), JSON.stringify({ checked: at('09:58').toISOString(), wants: [], found: [], read: ['Denver Golf'], errors: ['GolfNow'] }));
    fs.writeFileSync(path.join(tmp, 'state', 'health.json'), JSON.stringify({ GolfNow: { since: at('08:05').toISOString(), last: at('09:58').toISOString(), fails: 23, reason: 'blocked', told: at('08:20').toISOString() } }));
    const say = text => cp.spawnSync(process.execPath, [path.join(dir, 'commands.js'), '--text', text], { cwd: tmp, encoding: 'utf8',
      env: { ...process.env, GOLF_WANTS_FILE: path.join(tmp, 'wants.json'), GOLF_NOW: at('10:00').toISOString(), GCAL_SA_KEY: '', DISCORD_WEBHOOK_URL: '' } });
    for (const text of ['sources', 'tee sheets', 'is golfnow down?', 'health']) {
      const r = say(text);
      assert.strictEqual(r.status, 0, r.stderr);
      assert.match(r.stdout, /reply: Tee sheets at the last check \(\d+ (min|h) ago\): 1 of 2 reading\.\n⚠️ GolfNow – down since 8:05 AM, 23 checks in a row\n   ↳ blocked\n✅ Reading: Denver Golf/, text);
    }
    assert.match(say('help').stdout, /sources \(which tee sheets are loading\)/);
    assert.ok(!fs.readFileSync(path.join(tmp, 'wants.json'), 'utf8').includes('"date"'), '"sources" never adds a watch');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('watch.js: the last check saves which tee sheets loaded; a "back" notice that fails to send goes out next run', () => {
  const src = fs.readFileSync(path.join(dir, 'watch.js'), 'utf8');
  assert.match(src, /read: okSources/);
  assert.match(src, /for \(const b of h\.back\) h\.state\[b\.source\] = healthPrev\[b\.source\]/);
  // and that restore really re-announces: the restored record + the source loading again = "back" again
  const prev = { GolfNow: { since: at('09:00').toISOString(), last: at('09:20').toISOString(), fails: 5, reason: 'x', told: at('09:15').toISOString() } };
  const first = H.track(prev, { ok: ['GolfNow'], now: at('09:25') });
  assert.strictEqual(first.back.length, 1);
  first.state.GolfNow = prev.GolfNow;
  assert.strictEqual(H.track(first.state, { ok: ['GolfNow'], now: at('09:30') }).back.length, 1);
});
