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
  assert.match(out, /Last checked 4 min ago \(couldn't read: Saddle Rock; "sources" for details\)\./);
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

// "weekends this month", "every Saturday in July", "Sat and Sun mornings for the next 3 weeks": one ordinary watch per day
// (plain WANT lines, so the calendar, My Life and the Tee Watch app need nothing new). GOLF_NOW: Wed, Jun 10 2099, 9 AM Denver.
test('Discord commands: repeating days ("weekends this month", "every Saturday in July") become one watch per day', () => {
  const at = { env: { GOLF_NOW: '2099-06-10T15:00:00Z' } };
  const cases = [
    ['weekends this month 7-11 for 4', ['06-13', '06-14', '06-20', '06-21', '06-27', '06-28'], '07:00', '11:00', 4],
    ['every Saturday in July morning', ['07-04', '07-11', '07-18', '07-25'], '07:00', '11:00', 2],
    ['Sat and Sun mornings for the next 3 weeks', ['06-13', '06-14', '06-20', '06-21', '06-27', '06-28'], '07:00', '11:00', 2],   // "3 weeks" is not a party of 3
    ['next 2 Sundays after 12', ['06-14', '06-21'], '12:00', '21:00', 2],                                                         // "2 Sundays" is not 2 o'clock
    ['next 2 weekends 7-11 foursome', ['06-13', '06-14', '06-20', '06-21'], '07:00', '11:00', 4],
    ['weekdays next week before 10', ['06-15', '06-16', '06-17', '06-18', '06-19'], '05:00', '10:00', 2],
    ['every day this week 8-10', ['06-10', '06-11', '06-12', '06-13', '06-14'], '08:00', '10:00', 2],
    ['Sundays 1-4 for 3', ['06-14', '06-21', '06-28', '07-05'], '13:00', '16:00', 3],                                           // no span: the next 4 weeks
    ['Tue next week 7-11', ['06-16'], '07:00', '11:00', 2],
    ['this weekend morning', ['06-13', '06-14'], '07:00', '11:00', 2],                                                          // unchanged: one weekend
    ['watch Sat 7-11 for 4', ['06-13'], '07:00', '11:00', 4],                                                                   // unchanged: one Saturday
  ];
  for (const [text, days, from, to, players] of cases) {
    const { wants } = command(text, [], at);
    assert.deepStrictEqual(wants.map(w => w.date.slice(5)), days, text);
    for (const w of wants) assert.deepStrictEqual({ from: w.from, to: w.to, players: w.players }, { from, to, players }, text);
  }
  const r = command('weekends this month 7-11 for 4 at Kennedy', [], at);
  assert.match(r.out, /Got it – watching 6 days, 7:00 AM–11:00 AM for 4 – only Kennedy: Sat, Jun 13 · Sun, Jun 14 · Sat, Jun 20 · Sun, Jun 21 · Sat, Jun 27 · Sun, Jun 28\./);
  assert.match(r.out, /"stop weekends" to cancel/);
  assert.ok(r.wants.every(w => w.courses.join() === 'Kennedy'));

  const many = command('every weekday 8-10', [], at);
  assert.strictEqual(many.wants.length, 10, 'capped at 10 days: each one is another tee-sheet read every 5 minutes');
  assert.match(many.out, /That's the first 10 .*the other 10 come after Tue, Jun 23, so send it again closer to then\./);

  const mixed = command('weekends this month 2-4pm', [{ date: '2099-06-13', from: '07:00', to: '11:00', players: 4 }], at);
  assert.match(mixed.out, /watching 6 days, 2:00 PM–4:00 PM: Sat, Jun 13 \(for 4\) · Sun, Jun 14 \(for 2\)/, 'a day that kept its party size says so');

  const late = command('weekends this month', [], { env: { GOLF_NOW: '2099-06-29T15:00:00Z' } });
  assert.deepStrictEqual(late.wants, []);
  assert.match(late.out, /No weekends left this month, so nothing changed\./);
});

test('Discord commands: "stop Saturdays" stops every watched Saturday; a span stops only those', () => {
  const at = { env: { GOLF_NOW: '2099-06-10T15:00:00Z' } };
  const w = (date, courses) => ({ date, from: '07:00', to: '11:00', players: 2, ...(courses ? { courses } : {}) });
  const wants = [w('2099-06-13'), w('2099-06-14'), w('2099-06-20', ['Kennedy']), w('2099-07-11'), w('2099-09-05'), w('2099-06-16')];
  assert.deepStrictEqual(command('stop Saturdays', wants, at).wants.map(x => x.date), ['2099-06-14', '2099-06-16'], 'Jul 11 and Sep 5 too, not just the next 4 weeks');
  assert.deepStrictEqual(command('stop weekends in July', wants, at).wants.map(x => x.date), ['2099-06-13', '2099-06-14', '2099-06-20', '2099-09-05', '2099-06-16']);
  assert.deepStrictEqual(command('stop every weekend', wants, at).wants.map(x => x.date), ['2099-06-16']);
  const none = command('stop all Fridays', wants, at);
  assert.strictEqual(none.wants.length, wants.length, '"all" next to a day name is not "stop all"');
  assert.match(none.out, /Nothing matched that\./);
});

// Today's window is over (Sat 1:05 PM): a repeating watch just starts with the next day instead of rolling to next week.
test('Discord commands: a repeating watch skips today once today\'s window is over', () => {
  const r = command('weekends this month 7-11 for 4', [], { env: { GOLF_NOW: '2099-06-13T19:05:00Z' } });
  assert.deepStrictEqual(r.wants.map(w => w.date.slice(5)), ['06-14', '06-20', '06-21', '06-27', '06-28']);
  assert.match(r.out, /7:00 AM–11:00 AM today is already over \(it's 1:05 PM\), so today is skipped\./);
});

// Ten watched days, each with a long booking link, ran past Discord's 2,000-character limit and the reply was cut mid-line.
test('Discord "list" and "stop" replies stay inside one Discord message', () => {
  const at = '2099-06-10T15:00:00Z', dates = Array.from({ length: 10 }, (_, i) => `2099-06-${String(11 + i).padStart(2, '0')}`);
  const wants = dates.map(date => ({ date, from: '07:00', to: '11:00', players: 2 }));
  const link = n => `https://www.example.com/tee-times/facility/12345-a-very-long-demo-course-name-golf-club/search#date=Jun+${n}+2099&players=2&holes=18&rate=all`;
  const app = { checked: new Date(Date.now() - 60000).toISOString(), wants,
    found: dates.flatMap(date => [480, 500, 520].map(min => ({ date, min, course: 'Demo Links Golf Course', spots: 4, price: 40, link: link(date.slice(8)) }))) };
  const reply = out => (out.match(/reply: ([\s\S]*?)\n\d+ message\(s\)/) || out.match(/reply: ([\s\S]*?)\nwants\.json changed/))[1];
  const list = reply(command('list', wants, { env: { GOLF_NOW: at }, app }).out);
  assert.ok(list.length <= 1990, `list is ${list.length} characters`);
  assert.match(list, /• Sun, Jun 14 7:00 AM–11:00 AM for 2 – your usual courses\n   ↳ 3 open now: Demo Links 8:00 AM \$40, \+2 more/, 'links dropped, every day still listed');
  assert.match(list, /Last checked 1 min ago\.\nYour usual courses:/);

  const big = Array.from({ length: 40 }, (_, i) => ({ date: `2099-${String(7 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + i % 28).padStart(2, '0')}`, from: '07:00', to: '11:00', players: 4, courses: ['Kennedy', 'Wellshire', 'City Park'] }));
  const stop = reply(command('stop Sat', [...wants, ...big], { env: { GOLF_NOW: at } }).out);
  assert.ok(stop.length <= 1990, `stop reply is ${stop.length} characters`);
  assert.match(stop, /\n…and \d+ more days \(the Tee Watch app shows them all\)$/);
});

// ---- price caps: "watch Sat 7-11 for 4 under $50" ----
test('Discord commands: a price cap is kept with the watch, changed on its own, and cleared with "any price"', () => {
  const r = command('watch Sat 7-11 for 4 under $50');
  assert.deepStrictEqual(r.wants.map(w => [w.from, w.to, w.players, w.maxPrice]), [['07:00', '11:00', 4, 50]], 'the $50 is not read as a time or a party');
  assert.match(r.out, /watching \w{3}, \w{3} \d+ 7:00 AM–11:00 AM for 4 up to \$50 at your usual courses/);
  assert.match(r.out, /a course whose tee sheet shows no price still comes through, marked "price not listed"/);
  const sat = r.wants[0].date;
  assert.deepStrictEqual(command('$45 or less sunday morning for 2 at Kennedy').wants.map(w => [w.from, w.to, w.players, w.courses, w.maxPrice]), [['07:00', '11:00', 2, ['Kennedy'], 45]]);
  // a cap alone changes only the cap; a new window or party keeps the cap; "any price" clears it
  assert.deepStrictEqual(command('Sat max $40', r.wants).wants.map(w => [w.date, w.from, w.to, w.players, w.maxPrice]), [[sat, '07:00', '11:00', 4, 40]]);
  assert.deepStrictEqual(command('watch Sat 8-12 for 3', r.wants).wants.map(w => [w.from, w.to, w.players, w.maxPrice]), [['08:00', '12:00', 3, 50]]);
  assert.deepStrictEqual(command('Sat any price', r.wants).wants.map(w => [w.from, w.to, w.players, w.maxPrice]), [['07:00', '11:00', 4, undefined]]);
  // many days at once all get the cap, and the reply says it once
  const many = command('every Saturday in January 7-11 for 4 under $60');
  assert.ok(many.wants.length >= 4 && many.wants.every(w => w.maxPrice === 60 && w.from === '07:00' && w.to === '11:00'), 'the month is the span: "January 7" no longer eats the 7 of 7-11');
  assert.match(many.out, /\d+ days, 7:00 AM–11:00 AM for 4 up to \$60/);
  assert.match(command('under $50').out, /Which day\? I got up to \$50/);
});

test('Discord "list": a capped watch shows its cap, leaves out times over it, and marks ones with no price', () => {
  const want = { date: '2099-06-13', from: '07:00', to: '11:00', players: 2, maxPrice: 50 };
  const t = (min, course, price) => ({ date: '2099-06-13', min, course, spots: 4, price, link: `https://example.com/${min}` });
  const app = { checked: new Date().toISOString(), wants: [want], found: [t(430, 'Kennedy (Babe Lind / West)', 45), t(450, 'Wellshire Golf Course', 75), t(480, 'City Park', null)] };
  const out = command('list', [want], { app }).out;
  assert.match(out, /• Sat, Jun 13 7:00 AM–11:00 AM for 2 up to \$50 – your usual courses\n   ↳ 2 open now: Kennedy \(Babe Lind \/ West\) \[7:10 AM\]\(<[^>]+>\) \$45, City Park \[8:00 AM\]\(<[^>]+>\) \(price not listed\)\n/);
  assert.doesNotMatch(out, /Wellshire/, '$75 is over the cap');
});

test('watch: a tee time over its watch\'s cap is left out; one with no price is kept and marked; the alert says so', () => {
  const at = src.indexOf('function windowsFor'), end = src.indexOf('// ---------- MemberSports');
  const cfg = { wants: [{ date: '2099-06-13', from: '07:00', to: '11:00', players: 2, maxPrice: 50 }, { date: '2099-06-14', from: '07:00', to: '11:00', players: 2 }] };
  const hm = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
  const config = require('../config');
  const F = new Function('cfg', 'hm', 'sun', 'courseRe', 'GLOBAL', 'config', src.slice(at, end) + '; return { fitting, markPrice };')(cfg, hm, d => config.sun(d, 'America/Denver'), null, null, config);
  const pick = list => list.map(f => { const ws = F.fitting(f); return ws.length ? F.markPrice(f, ws) : null; }).filter(Boolean);
  const got = pick([row('Kennedy', 480, 4, 45, '2099-06-13'), row('Wellshire', 490, 4, 75, '2099-06-13'), row('City Park', 500, 4, undefined, '2099-06-13'),
    row('Wellshire', 490, 4, 75, '2099-06-14'), row('City Park', 500, 4, undefined, '2099-06-14')]);
  assert.deepStrictEqual(got.map(f => `${f.date} ${f.course} ${f.noPrice ? 'no price' : f.price}`),
    ['2099-06-13 Kennedy 45', '2099-06-13 City Park no price', '2099-06-14 Wellshire 75', '2099-06-14 City Park undefined'], 'the uncapped Sunday takes any price, unmarked');
  const t = W.alertText(got, nice, fmt);
  assert.match(t, /• City Park: 8:20 AM · price not listed · \[book\]/);
  assert.match(t, /• Kennedy: 8:00 AM · \$45 · \[book\]/);
  assert.strictEqual((t.match(/price not listed/g) || []).length, 1);
  assert.match(W.alertText([{ ...row('Kennedy', 480, 4, 45), noPrice: false }, { ...row('Kennedy', 490, 4, undefined), noPrice: true }], nice, fmt), /\$45 · some prices not listed/);
});
