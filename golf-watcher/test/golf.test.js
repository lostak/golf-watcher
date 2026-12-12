// Golf watcher tests (node --test). Real cases from Nov 19, 2026: "watch stop all" not understood, "watch stop thursday" created a watch,
// alerts listed tee times that had already passed, the same Kennedy time twice, and 9-hole-only times.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const dir = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(dir, 'watch.js'), 'utf8');
const W = new Function('TZ', src.slice(src.indexOf('const nowMinDenver'), src.indexOf('const todayDenver')) + '; return { normCourse, dedupeTimes, alertText };')('America/Denver');
const fmt = m => { const h = Math.floor(m / 60), mm = String(m % 60).padStart(2, '0'); return `${((h + 11) % 12) + 1}:${mm} ${h < 12 ? 'AM' : 'PM'}`; };
const nice = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const L = 'https://app.membersports.com/tee-times/3629/20573/1/1/0';
const row = (course, min, spots, price, date = '2026-11-19') => ({ date, course, min, spots, price, link: L });

// Each Discord-command run gets its own temp wants.json (GOLF_WANTS_FILE). The tests used to rewrite the committed
// golf-watcher/wants.json and put it back afterwards; node --test runs the test files in parallel, so config.test.js
// could read it half-written (empty) or full of test wants, and a killed run left test wants in the file.
const committed = fs.readFileSync(path.join(dir, 'wants.json'), 'utf8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'golf-cmd-'));
let runs = 0;
// `app`: a synthetic state/app.json (the last tee-time check); the run then happens in its own temp folder
function command(text, wants = [], { env = {}, app } = {}) {
  const file = path.join(tmp, `wants-${++runs}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(committed), wants }));
  let cwd = dir;
  if (app !== undefined) {
    cwd = fs.mkdtempSync(path.join(tmp, 'cwd-')); fs.mkdirSync(path.join(cwd, 'state'));
    if (app) fs.writeFileSync(path.join(cwd, 'state', 'app.json'), JSON.stringify(app));
  }
  const r = cp.spawnSync(process.execPath, [path.join(dir, 'commands.js'), '--text', text], { cwd, encoding: 'utf8',
    env: { ...process.env, GOLF_WANTS_FILE: file, GCAL_SA_KEY: '', DISCORD_WEBHOOK_URL: '', ...env } });
  assert.ok([0, 3].includes(r.status), r.stderr);   // exit 3 = "changed" (the workflow commits), not an error
  return { out: r.stdout, wants: JSON.parse(fs.readFileSync(file, 'utf8')).wants };
}
test.after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.strictEqual(fs.readFileSync(path.join(dir, 'wants.json'), 'utf8'), committed, 'the tests never touch the committed wants.json');
});

test('past tee times are dropped (today needs 20 min lead); same start under two Kennedy names is one row with the most spots', () => {
  const out = W.dedupeTimes([row('Kennedy (Babe Lind / West)', 620, 4, 57), row('Kennedy (West / Babe Lind)', 870, 2, 25), row('Kennedy (Babe Lind / West)', 870, 4, 25), row('Wellshire', 812, 4, 28)], '2026-11-19', 13 * 60 + 19);
  assert.deepStrictEqual(out.map(f => `${f.course}|${f.min}|${f.spots}`), ['Kennedy (Babe Lind / West)|870|4']);
});

test('alert: one line per course per day, short, with a stop hint', () => {
  const m = [row('Wellshire', 850, 4, 28), row('Kennedy (Babe Lind / West)', 870, 4, 25), row('Kennedy (Babe Lind / West)', 880, 4, 51), row('City Park', 540, 4, 58, '2026-11-21')];
  const t = W.alertText(m, nice, fmt);
  assert.match(t, /• Kennedy \(Babe Lind \/ West\): 2:30 PM, 2:40 PM · \$25–51 · \[book\]/);
  assert.strictEqual((t.match(/^• /gm) || []).length, 3);
  assert.match(t, /Say "stop all" or "stop Thu"/);
});

test('9-hole-only times are excluded', () => {
  const ex = new RegExp(JSON.parse(committed).exclude, 'i');
  assert.ok(ex.test('Kennedy (Creek 9 only)')); assert.ok(!ex.test('Kennedy (Babe Lind / West)'));
});

test('Discord commands: "watch stop …" stops, never creates a watch', () => {
  const run = text => command(text, [{ date: '2099-11-21', from: '09:00', to: '10:00', players: 4, courses: ['Kennedy'] }, { date: '2099-11-19', from: '05:00', to: '21:00', players: 2 }]);
  assert.strictEqual(run('watch stop all').wants.length, 0);
  assert.strictEqual(run('stop').wants.length, 0);
  assert.strictEqual(run('please cancel everything').wants.length, 0);
  assert.deepStrictEqual(run('watch stop Kennedy').wants.map(w => w.date), ['2099-11-19']);
  const r = run('stop watching Thursday please'); assert.ok(!/Got it – watching/.test(r.out), 'never creates a watch');
});

// Plain-English watch requests → the exact window, party size and courses saved. Each line is a way Bradley actually
// phrases it (Discord or Pocket); a regression in commands.js's lenient parser shows up here as one clear row.
test('Discord commands: plain-English watches parse to the right window, players and courses', () => {
  const cases = [
    ['watch 2099-11-21 9-1 for 4 at kenedy', '09:00', '13:00', 4, ['Kennedy']],
    ['wellshire or city park 2099-11-22 after 2 for 2', '14:00', '21:00', 2, ['City Park', 'Wellshire']],
    ['2099-11-23 around 9 foursome', '08:30', '09:30', 4, undefined],
    ['murphy crk 2099-11-24 morning just me', '07:00', '11:00', 1, ['Murphy Creek']],
    ['2099-11-25 before 11 me and two friends', '05:00', '11:00', 3, undefined],
    ['2099-11-26 noon to 3 party of 3', '12:00', '15:00', 3, undefined],
    ['2099-11-21 7:30-9', '07:30', '09:00', 2, undefined],
    ['2099-11-21 11-1pm', '11:00', '13:00', 2, undefined],
    ['2099-11-21 twilight', '15:00', '19:00', 2, undefined],
    ['2099-11-21 9:15am', '08:45', '09:45', 2, undefined],
    ['2099-11-21 at 1', '12:30', '13:30', 2, undefined],
    ['2099-11-21 between 8 and 10 2 players', '08:00', '10:00', 2, undefined],
    ['2099-11-21 6-8pm', '18:00', '20:00', 2, undefined],
  ];
  for (const [text, from, to, players, courses] of cases) {
    const w = command(text).wants.pop() || {};
    assert.deepStrictEqual({ from: w.from, to: w.to, players: w.players, courses: w.courses }, { from, to, players, courses }, text);
  }
});

// Winter daylight tee times end around 2:30 PM here, so "6-8pm" or "twilight" in December can never match. The bot used to
// say "Got it" and then watch nothing; now it says so right away, and "list" marks it.
test('Discord commands: a window that is all after dark gets a heads-up with that day\'s daylight hours', () => {
  const run = (text, wants) => command(text, wants).out;
  const dark = run('watch 2099-12-12 6-8pm for 4');
  assert.match(dark, /Got it – watching Sat, Dec 12 6:00 PM–8:00 PM for 4/);
  assert.match(dark, /⚠ Sat, Dec 12: tee times only count from 7:\d\d AM to 2:\d\d PM that day \(sunrise to 2 hours before sunset\), so 6:00 PM–8:00 PM can't match\. Send an earlier window to replace it, e\.g\. "watch Sat 10-1 for 4"/);
  assert.doesNotMatch(run('watch 2099-12-12 9-11 for 4'), /⚠/, 'a daylight window gets no warning');
  assert.doesNotMatch(run('watch 2099-06-13 6-8pm for 2'), /⚠/, 'in June 6 PM is still daylight (sunset ~8:30 PM)');
  const list = run('list', [{ date: '2099-12-12', from: '18:00', to: '20:00', players: 4 }, { date: '2099-12-13', from: '09:00', to: '11:00', players: 2 }]);
  assert.match(list, /• Sat, Dec 12 .* ⚠ outside daylight \(7:\d\d AM to 2:\d\d PM\), can't match/);
  assert.strictEqual((list.match(/⚠/g) || []).length, 1, 'only the dark one is marked');
});

// "list" used to show only the watch windows; an alert that scrolled by (or came in while busy) was gone. Now each day says
// what the last check found open for it, with the time linked to the booking page. Synthetic data only.
test('Discord "list": what is open right now for each watched day, from the last check', () => {
  const want = (date, from, to, players, courses) => ({ date, from, to, players, ...(courses ? { courses } : {}) });
  const wants = [want('2099-06-13', '07:00', '11:00', 2), want('2099-06-14', '09:00', '12:00', 4, ['Kennedy']), want('2099-12-12', '18:00', '20:00', 2)];
  const t = (date, min, course, spots, price) => ({ date, min, course, spots, price, link: `https://example.com/${course.split(' ')[0].toLowerCase()}/${min}` });
  const app = {
    checked: new Date(Date.now() - 4 * 60000).toISOString(), errors: ['Saddle Rock'], wants,
    found: [
      t('2099-06-13', 480, 'Wellshire Golf Course', 2, null), t('2099-06-13', 430, 'Kennedy (Babe Lind / West)', 4, 45),
      t('2099-06-13', 750, 'City Park', 4, 40),                   // after the 11:00 window
      t('2099-06-13', 540, 'Foothills 18', 1, 30),                // 1 spot, the watch is for 2
      t('2099-06-14', 570, 'Wellshire Golf Course', 4, 50),       // not Kennedy
      t('2099-06-14', 600, 'Kennedy (West / Babe Lind)', 2, 50),  // 2 spots, the watch is for 4
    ],
  };
  const added = want('2099-06-15', '08:00', '10:00', 2);          // added after that check
  const out = command('list', [...wants.slice(0, 2), added, wants[2]], { app }).out;
  assert.match(out, /• Sat, Jun 13 7:00 AM–11:00 AM for 2 – your usual courses\n   ↳ 2 open now: Kennedy \(Babe Lind \/ West\) \[7:10 AM\]\(<https:\/\/example\.com\/kennedy\/430>\) \$45, Wellshire \[8:00 AM\]\(<https:\/\/example\.com\/wellshire\/480>\)\n/);
  assert.match(out, /• Sun, Jun 14 9:00 AM–12:00 PM for 4 – only Kennedy\n   ↳ nothing open yet/);
  assert.match(out, /• Mon, Jun 15 8:00 AM–10:00 AM for 2 – your usual courses\n   ↳ first check within 5 minutes/);
  assert.match(out, /• Sat, Dec 12 6:00 PM–8:00 PM for 2 – your usual courses ⚠ outside daylight/);
  assert.match(out, /Last checked 4 min ago \(couldn't read: Saddle Rock\)\./);
  assert.strictEqual((out.match(/↳/g) || []).length, 3, 'the after-dark watch gets its warning, not an open-times line');

  const many = command('list', [...wants.slice(0, 2), added, want('2099-06-16', '07:00', '11:00', 2), want('2099-06-17', '07:00', '11:00', 2)], { app }).out;
  assert.match(many, /↳ 2 open now: Kennedy \(Babe Lind \/ West\) \[7:10 AM\]\(<[^>]*>\) \$45, \+1 more\n/, 'five watches: one time each, so the reply fits one message');

  const never = command('list', wants.slice(0, 1), { app: null }).out;   // no check has run yet
  assert.doesNotMatch(never, /↳|Last checked/);
  assert.match(never, /• Sat, Jun 13 7:00 AM–11:00 AM for 2 – your usual courses\nYour usual courses:/);
});

// "watch Sat 7-11" sent on a Saturday afternoon used to make a watch for that same morning: it could never alert, and the
// gate kept starting a browser every 5 minutes until midnight. GOLF_NOW pins the clock: Sat, Jun 13 2099, 1:05 PM Denver.
test('Discord commands: a window already over today rolls to next week, or is not added', () => {
  const at = { env: { GOLF_NOW: '2099-06-13T19:05:00Z' } };
  const sat = command('watch Sat 7-11 for 4', [], at);
  assert.deepStrictEqual(sat.wants, [{ date: '2099-06-20', from: '07:00', to: '11:00', players: 4 }]);
  assert.match(sat.out, /Got it – watching Sat, Jun 20 7:00 AM–11:00 AM for 4 .*\n7:00 AM–11:00 AM today is already over \(it's 1:05 PM\), so that's next Sat\./);
  assert.match(sat.out, /"stop Sat" to cancel/);

  const today = command('watch today 7-11 for 4', [{ date: '2099-06-14', from: '09:00', to: '10:00', players: 2 }], at);
  assert.deepStrictEqual(today.wants, [{ date: '2099-06-14', from: '09:00', to: '10:00', players: 2 }], 'nothing changed');
  assert.match(today.out, /reply: 7:00 AM–11:00 AM today is already over \(it's 1:05 PM\), so nothing changed\. Name another day/);
  assert.doesNotMatch(today.out, /Got it/);

  const weekend = command('this weekend morning for 2', [], at);
  assert.deepStrictEqual(weekend.wants.map(w => w.date), ['2099-06-14'], 'Saturday is over, Sunday is kept');
  assert.match(weekend.out, /⚠ 7:00 AM–11:00 AM today is already over \(it's 1:05 PM\), so I didn't add it\./);

  const later = command('watch Sat 3-5pm for 4 at Kennedy', [], at);   // still ahead today: kept, no note
  assert.deepStrictEqual(later.wants.map(w => w.date), ['2099-06-13']);
  assert.doesNotMatch(later.out, /already over/);
  const close = command('watch today 11-1:20 for 2', [], { env: { GOLF_NOW: '2099-06-13T19:01:00Z' } });   // 1:20 PM is 19 min out at 1:01 PM
  assert.match(close.out, /already over \(it's 1:01 PM\)/, 'alerts need a tee time at least 20 minutes out');

  const list = command('list', [{ date: '2099-06-13', from: '07:00', to: '11:00', players: 4 }, { date: '2099-06-14', from: '07:00', to: '11:00', players: 2 }], at).out;
  assert.match(list, /• Sat, Jun 13 7:00 AM–11:00 AM for 4 – your usual courses\n   ↳ over for today, no longer checked\n• Sun, Jun 14/);
});
