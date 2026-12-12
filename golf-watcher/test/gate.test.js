// The gate decides whether a run starts a browser at all. It used to count every WANT date, so a broken watch
// (11:00-09:00, an unreadable calendar line, a window that's all after dark) kept the watcher running all day for
// nothing. These cases use synthetic wants only. Dates are far in the future so "past days are ignored" never bites.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const dir = path.join(__dirname, '..');
const { calendarWants, upcoming, checkWants, sun, overToday, localNow } = require('../config');
const TZ = 'America/Denver', today = '2099-06-01';
const W = (o = {}) => ({ date: '2099-06-13', from: '07:00', to: '11:00', players: 4, ...o });

test('calendar WANT lines parse the way the app, Pocket and Discord write them', () => {
  const r = calendarWants([
    'Tee-time watch for the Life app.',
    'COURSE: Kennedy',
    'WANT: 2099-06-13 7:00-11:00 4 players',
    '  want: 2099-06-14 13:00-16:30 1 player at Kennedy; Wellshire ',
    'WANT: 2099-06-15 09:00-10:00 2 players only City Park, Overland Park',
    'FOUND: 2099-06-13 Kennedy 7:10 AM 4 players $45 https://example.com',
    'LAST CHECKED: Jun 1 7:00 AM',
  ].join('\n'));
  assert.deepStrictEqual(r.problems, []);
  assert.deepStrictEqual(r.wants, [
    { date: '2099-06-13', from: '07:00', to: '11:00', players: 4, courses: undefined },
    { date: '2099-06-14', from: '13:00', to: '16:30', players: 1, courses: ['Kennedy', 'Wellshire'] },
    { date: '2099-06-15', from: '09:00', to: '10:00', players: 2, courses: ['City Park', 'Overland Park'] },
  ]);
  assert.deepStrictEqual(calendarWants(null), { wants: [], problems: [] });
  assert.deepStrictEqual(calendarWants(''), { wants: [], problems: [] });
});

test('an unreadable calendar WANT line is reported with an example of the right shape, not silently dropped', () => {
  for (const line of ['WANT: 2099-06-13 morning for 4', 'WANT: Sat 7-11 4 players', 'WANT: 2099-06-13 07:00-11:00', 'WANT:']) {
    const r = calendarWants('COURSE: Kennedy\n' + line);
    assert.deepStrictEqual(r.wants, [], line);
    assert.strictEqual(r.problems.length, 1, line);
    assert.match(r.problems[0], /isn't readable – write it like "WANT: 2026-12-12 07:00-11:00 4 players"/);
  }
});

test('sunrise and sunset for Denver land in the right place in winter and summer (MST and MDT)', () => {
  const near = (got, want, what) => assert.ok(Math.abs(got - want) <= 6, `${what}: ${got} vs ${want}`);
  const w = sun('2026-12-21', TZ), s = sun('2026-06-21', TZ);
  near(w.rise, 7 * 60 + 18, 'winter sunrise'); near(w.set, 16 * 60 + 39, 'winter sunset');
  near(s.rise, 5 * 60 + 32, 'summer sunrise'); near(s.set, 20 * 60 + 31, 'summer sunset');
});

test('a window that is all after dark or before sunrise is left out, with the daylight hours that day', () => {
  const r = checkWants([W({ date: '2099-12-12', from: '17:00', to: '19:00' }), W({ date: '2099-12-12', from: '05:00', to: '06:30' }),
    W({ date: '2099-12-12', from: '06:00', to: '09:00' }), W({ date: '2099-12-12', from: '13:00', to: '18:00' })], 'wants', { tz: TZ });
  assert.deepStrictEqual(r.wants.map(w => w.from), ['06:00', '13:00'], 'windows that overlap daylight are kept (they get trimmed, not dropped)');
  assert.strictEqual(r.problems.length, 2);
  assert.match(r.problems[0], /^wants\[0\] \(2099-12-12 17:00-19:00\): 17:00-19:00 is too close to or after sunset – on Sat, Dec 12 only tee times from 7:\d\d AM to 2:\d\d PM count/);
  assert.match(r.problems[1], /^wants\[1\] .*is before sunrise/);
  assert.deepStrictEqual(checkWants([W({ date: '2099-12-12', from: '17:00', to: '19:00' })]).problems, [], 'no tz → no daylight check (old callers unchanged)');
});

test('upcoming(): only good, future wants count, each day once, calendar and app wants together', () => {
  const calendarText = 'WANT: 2099-06-13 07:00-11:00 4 players\nWANT: 2099-06-14 11:00-09:00 2 players\nWANT: 2099-06-15 sometime\nWANT: 2099-05-01 07:00-11:00 2 players';
  const fileWants = [W({ date: '2099-06-13', from: '12:00', to: '15:00' }), W({ date: '2099-06-16', players: 6 }), W({ date: '2099-06-17' }), W({ date: '2099-05-20', players: 9 })];
  const r = upcoming({ fileWants, calendarText, tz: TZ, today });
  assert.deepStrictEqual(r.days, ['2099-06-13', '2099-06-17'], 'Jun 13 is wanted twice but is one day; Jun 14, 15, 16 are broken; May is past');
  assert.deepStrictEqual(r.wants.map(w => `${w.source} ${w.date} ${w.from}`), ['calendar 2099-06-13 07:00', 'app 2099-06-13 12:00', 'app 2099-06-17 07:00']);
  const p = r.problems.join('\n');
  assert.match(p, /calendar line "WANT: 2099-06-15 sometime" isn't readable/);
  assert.match(p, /calendar WANT\[1\] \(2099-06-14 11:00-09:00\): "from" 11:00 isn't before "to" 09:00/);
  assert.match(p, /wants\[1\] \(2099-06-16 07:00-11:00\): "players" 6/);
  assert.doesNotMatch(p, /2099-05-20/, 'a broken want for a day that has passed is not worth a log line');
  assert.strictEqual(r.problems.length, 3);
  assert.deepStrictEqual(upcoming({ fileWants: undefined, calendarText: null, tz: TZ, today }), { wants: [], days: [], problems: [] });
});

// gate.js end to end, with its own temp wants.json via GOLF_WANTS_FILE (no calendar: GCAL_* unset)
const gate = cfg => {   // cfg: the whole wants.json as an object, or raw text
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-')), file = path.join(tmp, 'wants.json');
  fs.writeFileSync(file, typeof cfg === 'string' ? cfg : JSON.stringify(cfg));
  const env = { ...process.env, GOLF_WANTS_FILE: file }; delete env.GCAL_SA_KEY; delete env.GCAL_CALENDAR_ID;
  try { return cp.spawnSync(process.execPath, ['gate.js'], { cwd: dir, env, encoding: 'utf8' }); }
  finally { fs.rmSync(tmp, { recursive: true, force: true }); }
};

test('node gate.js: a broken watch is not a day to watch, and says why on stderr', () => {
  const r = gate({ timezone: TZ, wants: [W({ date: '2099-06-13', from: '11:00', to: '09:00' })] });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout.trim(), '0', 'the only want is broken → nothing to watch → no browser run');
  assert.match(r.stderr, /Skipping wants\[0\] \(2099-06-13 11:00-09:00\): "from" 11:00 isn't before "to" 09:00/);
  const ok = gate({ timezone: TZ, wants: [W({ date: '2099-06-13' }), W({ date: '2099-06-13', from: '13:00', to: '15:00' }), W({ date: '2099-06-14', players: 5 }), W({ date: '2099-06-20' })] });
  assert.strictEqual(ok.stdout.trim(), '2', 'two good days (Jun 13 twice counts once), the 5-player want is skipped');
  assert.match(ok.stderr, /"players" 5/);
});

test('node gate.js: a wants.json the watcher would refuse exits 1 with the same plain-English reason', () => {
  const typo = gate('{\n "timezone": "America/Denver",\n "wants": [\n  {"date": "2099-06-13" "from": "07:00"}\n ]\n}');
  assert.strictEqual(typo.status, 1);
  assert.match(typo.stderr, /isn't valid JSON \(around line 4\)/);
  const badExclude = gate({ exclude: 'Par 3|(9 hole', wants: [W()] });
  assert.strictEqual(badExclude.status, 1);
  assert.match(badExclude.stderr, /wants.json needs a fix:\n  • "exclude" isn't a valid pattern/);
});

// Today's watch whose window is over can't alert (tee times need 20 minutes' lead), so it stops counting as a day to watch.
test('upcoming(): today\'s window, once over, is left out with the time; other days and earlier calls are unchanged', () => {
  const d = '2099-06-13', ws = [W({ date: d }), W({ date: d, from: '13:00', to: '15:00', players: 2 }), W({ date: '2099-06-14' })];
  const at = nowMin => upcoming({ fileWants: ws, calendarText: `WANT: ${d} 06:00-09:00 2 players`, tz: TZ, today: d, nowMin });
  assert.deepStrictEqual(at(10 * 60 + 39).days, [d, '2099-06-14'], '10:39: 11:00 is still 21 minutes out');
  const r = at(10 * 60 + 41);
  assert.deepStrictEqual(r.wants.map(w => `${w.date} ${w.from}`), ['2099-06-13 13:00', '2099-06-14 07:00']);
  assert.deepStrictEqual(r.problems, [
    "calendar WANT (2099-06-13 06:00-09:00): over for today – it's 10:41 AM and alerts need a tee time at least 20 minutes out",
    "wants (2099-06-13 07:00-11:00): over for today – it's 10:41 AM and alerts need a tee time at least 20 minutes out",
  ]);
  assert.deepStrictEqual(at(15 * 60).days, ['2099-06-14'], 'at 3 PM nothing is left today');
  assert.deepStrictEqual(upcoming({ fileWants: ws, calendarText: null, tz: TZ, today: d }).days, [d, '2099-06-14'], 'no nowMin: as before');
  // the window is trimmed to daylight first: in December the last tee time is ~2:30 PM even for a 13:00-17:00 watch
  assert.strictEqual(overToday({ date: '2099-12-12', from: '13:00', to: '17:00' }, TZ, { today: '2099-12-12', nowMin: 14 * 60 + 20 }), true);
  assert.strictEqual(overToday({ date: '2099-12-13', from: '13:00', to: '17:00' }, TZ, { today: '2099-12-12', nowMin: 23 * 60 }), false, 'only today');
});

test('localNow(): Denver date and minute, GOLF_NOW pins it for tests', () => {
  const was = process.env.GOLF_NOW;
  try {
    process.env.GOLF_NOW = '2099-06-14T05:30:00Z';   // 11:30 PM the evening before in Denver (MDT)
    assert.deepStrictEqual(localNow(TZ), { today: '2099-06-13', nowMin: 23 * 60 + 30 });
    process.env.GOLF_NOW = '2099-12-12T07:05:00Z';   // 12:05 AM MST
    assert.deepStrictEqual(localNow(TZ), { today: '2099-12-12', nowMin: 5 });
  } finally { if (was == null) delete process.env.GOLF_NOW; else process.env.GOLF_NOW = was; }
});

test('node gate.js: a day whose only watch is over for today is not counted', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-now-')), file = path.join(tmp, 'wants.json');
  fs.writeFileSync(file, JSON.stringify({ timezone: TZ, wants: [W({ date: '2099-06-13' })] }));
  const env = { ...process.env, GOLF_WANTS_FILE: file, GOLF_NOW: '2099-06-13T19:05:00Z' }; delete env.GCAL_SA_KEY; delete env.GCAL_CALENDAR_ID;
  try {
    const r = cp.spawnSync(process.execPath, ['gate.js'], { cwd: dir, env, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout.trim(), '0', 'no browser run for the rest of the day');
    assert.match(r.stderr, /Skipping wants \(2099-06-13 07:00-11:00\): over for today – it's 1:05 PM/);
    const morning = cp.spawnSync(process.execPath, ['gate.js'], { cwd: dir, env: { ...env, GOLF_NOW: '2099-06-13T14:00:00Z' }, encoding: 'utf8' });
    assert.strictEqual(morning.stdout.trim(), '1', '8 AM: still watching');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
