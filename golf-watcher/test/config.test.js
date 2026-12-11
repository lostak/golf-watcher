// wants.json checks (node --test). Each case is a mistake that's easy to make by hand or from the app, and the message
// has to say what to change, not just that something failed.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const dir = path.join(__dirname, '..');
const { checkWant, checkWants, checkConfig, loadConfig, openFor } = require('../config');
const W = (o = {}) => ({ date: '2099-12-12', from: '07:00', to: '11:00', players: 4, ...o });

test('the committed wants.json is valid (a bad hand edit turns this red on the push)', () => {
  const cfg = loadConfig(path.join(dir, 'wants.json'));
  assert.deepStrictEqual(checkConfig(cfg), []);
  assert.deepStrictEqual(checkWants(cfg.wants).problems, []);
});

test('a good want is kept and normalized: "9:00" → "09:00", "Kennedy, Wellshire" → a list, players default 2', () => {
  assert.deepStrictEqual(checkWant(W({ from: '9:00', to: '13:30', players: undefined, courses: 'Kennedy, Wellshire' })).want,
    { date: '2099-12-12', from: '09:00', to: '13:30', players: 2, courses: ['Kennedy', 'Wellshire'] });
  assert.deepStrictEqual(checkWant(W({ courses: [] })).want, W(), 'an empty course list means "my usual courses"');
  assert.strictEqual(checkWant(W({ source: 'app' })).want.source, 'app', 'extra fields are kept');
  assert.strictEqual(checkWant(W({ players: '3' })).want.players, 3);
});

test('each broken want gets one plain-English reason that says what to change', () => {
  const cases = [
    [{ date: '2026-02-30' }, /"date" "2026-02-30" isn't a real date – use YYYY-MM-DD/],
    [{ date: '12/12/2026' }, /isn't a real date – use YYYY-MM-DD/],
    [{ date: undefined }, /"date" is missing/],
    [{ from: '7am' }, /"from" "7am" isn't a time – use 24-hour HH:MM/],
    [{ to: '25:00' }, /"to" "25:00" isn't a time/],
    [{ from: '11:00', to: '09:00' }, /"from" 11:00 isn't before "to" 09:00 – swap them\?/],
    [{ from: '10:00', to: '1:00' }, /times are 24-hour, so 1 PM is "13:00"/],
    [{ players: 5 }, /"players" 5 should be a whole number from 1 to 4/],
    [{ players: 0 }, /"players" 0/],
    [{ players: 2.5 }, /"players" 2.5/],
    [{ courses: 42 }, /"courses" should be a list of course names/],
    [{ courses: ['Kennedy', 7] }, /every entry in "courses" should be a course name/],
  ];
  for (const [change, re] of cases) {
    const r = checkWant(W(change), 3);
    assert.ok(!r.want, JSON.stringify(change) + ' should be rejected');
    assert.strictEqual(r.problems.length, 1, JSON.stringify(r.problems));
    assert.match(r.problems[0], /^wants\[3\]/);
    assert.match(r.problems[0], re);
  }
  assert.match(checkWant('Sat 7-11', 0).problems[0], /should be an object like/);
});

test('checkWants keeps the good wants when one is broken, and labels the bad one by its place in the list', () => {
  const r = checkWants([W({ date: '2099-12-12' }), W({ date: '2099-12-13', from: '11:00', to: '09:00' }), W({ date: '2099-12-14' })]);
  assert.deepStrictEqual(r.wants.map(w => w.date), ['2099-12-12', '2099-12-14']);
  assert.deepStrictEqual(r.problems.length, 1);
  assert.match(r.problems[0], /^wants\[1\] \(2099-12-13 11:00-09:00\)/);
  assert.match(checkWants([W({ players: 9 })], 'calendar WANT').problems[0], /^calendar WANT\[0\]/);
  assert.deepStrictEqual(checkWants(undefined), { wants: [], problems: [] });
  assert.match(checkWants({ date: '2099-12-12' }).problems[0], /"wants" should be a list/);
});

test('area settings: bad patterns, numbers as text and unknown time zones are caught before they crash the watcher', () => {
  assert.deepStrictEqual(checkConfig({ timezone: 'America/Denver', center: { lat: 39.7, lng: -104.8 }, radiusMiles: 40, exclude: 'Par 3|9 Hole', minHoles: 18 }), []);
  const p = checkConfig({ timezone: 'Mountain', center: { lat: '39.7', lng: -104.8 }, radiusMiles: '40', exclude: 'Par 3|(9 hole', courses: ['Kennedy'],
    minHoles: 12, memberSports: [{ page: 'app.membersports.com/x' }], chronogolf: ['South Suburban'] }).join('\n');
  for (const re of [/"timezone" "Mountain" isn't a time zone/, /"center" should be/, /"radiusMiles" "40" should be a number/,
    /"exclude" isn't a valid pattern \(Unterminated group\)/, /"courses" should be text like "Kennedy\|Wellshire"/, /"minHoles" 12 should be 9 or 18/,
    /"memberSports"\[0\] needs a page and label/, /"chronogolf" should be a list of club slugs/]) assert.match(p, re);
  assert.match(checkConfig([])[0], /should be one JSON object/);
});

test('node config.js: names the line of a JSON typo, lists every problem, exits 1; a good file exits 0', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'golf-cfg-'));
  const run = (name, text) => { const f = path.join(tmp, name); fs.writeFileSync(f, text); return cp.spawnSync('node', ['config.js', f], { cwd: dir, encoding: 'utf8' }); };
  try {
    let r = run('typo.json', '{\n "radiusMiles": 40,\n "wants": [\n  {"date": "2099-12-12",}\n ]\n}\n');
    assert.strictEqual(r.status, 1); assert.match(r.stderr, /isn't valid JSON \(around line 4\) – check for a missing comma or quote, or a trailing comma/);
    r = run('bad.json', JSON.stringify({ radiusMiles: 40, wants: [W({ from: '11:00', to: '09:00' }), W({ players: 6 })] }));
    assert.strictEqual(r.status, 1); assert.match(r.stderr, /2 problems/); assert.match(r.stderr, /• wants\[0\].*swap them/); assert.match(r.stderr, /• wants\[1\].*"players" 6/);
    r = run('good.json', JSON.stringify({ radiusMiles: 40, wants: [W(), W({ date: '2099-12-13', from: '9:00' })] }));
    assert.strictEqual(r.status, 0, r.stderr); assert.match(r.stdout, /looks good: 2 wants/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('openFor: a found tee time fits a watch only inside its daylight window, with the spots and course it asks for', () => {
  const f = (min, course = 'Kennedy (Babe Lind / West)', spots = 4, date = '2099-12-12') => ({ date, min, course, spots });
  const found = [f(400), f(450), f(500, 'Wellshire Golf Course'), f(520, 'Kennedy (Creek 9 only)', 2), f(530, 'City Park', 1), f(900), f(600, 'Kennedy', 4, '2099-12-13')];
  const at = r => r.map(x => `${x.min} ${x.course}`);
  // 07:00-16:00 in December is trimmed to ~7:15 AM – ~2:40 PM; 400 (6:40 AM) is before sunrise, 900 (3 PM) too late
  assert.deepStrictEqual(at(openFor(W({ from: '06:00', to: '16:00', players: 2 }), found, 'America/Denver')), ['450 Kennedy (Babe Lind / West)', '500 Wellshire Golf Course', '520 Kennedy (Creek 9 only)']);
  assert.deepStrictEqual(at(openFor(W({ from: '06:00', to: '16:00', players: 4, courses: ['Wellshire'] }), found, 'America/Denver')), ['500 Wellshire Golf Course']);
  assert.deepStrictEqual(at(openFor(W({ from: '06:00', to: '16:00', players: 2 }), found, 'America/Denver', { today: '2099-12-12', nowMin: 490 })), ['500 Wellshire Golf Course', '520 Kennedy (Creek 9 only)'], 'today, times already gone are left out');
  assert.deepStrictEqual(openFor(W(), undefined, 'America/Denver'), []);
});
