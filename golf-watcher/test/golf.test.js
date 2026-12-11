// Golf watcher tests (node --test). Real cases from Nov 19, 2026: "watch stop all" not understood, "watch stop thursday" created a watch,
// alerts listed tee times that had already passed, the same Kennedy time twice, and 9-hole-only times.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path'), cp = require('child_process');
const dir = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(dir, 'watch.js'), 'utf8');
const W = new Function('TZ', src.slice(src.indexOf('const nowMinDenver'), src.indexOf('const todayDenver')) + '; return { normCourse, dedupeTimes, alertText };')('America/Denver');
const fmt = m => { const h = Math.floor(m / 60), mm = String(m % 60).padStart(2, '0'); return `${((h + 11) % 12) + 1}:${mm} ${h < 12 ? 'AM' : 'PM'}`; };
const nice = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const L = 'https://app.membersports.com/tee-times/3629/20573/1/1/0';
const row = (course, min, spots, price, date = '2026-11-19') => ({ date, course, min, spots, price, link: L });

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
  const ex = new RegExp(JSON.parse(fs.readFileSync(path.join(dir, 'wants.json'), 'utf8')).exclude, 'i');
  assert.ok(ex.test('Kennedy (Creek 9 only)')); assert.ok(!ex.test('Kennedy (Babe Lind / West)'));
});

test('Discord commands: "watch stop …" stops, never creates a watch', () => {
  const orig = fs.readFileSync(path.join(dir, 'wants.json'), 'utf8');
  const run = (text) => {
    const c = JSON.parse(orig); c.wants = [{ date: '2099-11-21', from: '09:00', to: '10:00', players: 4, courses: ['Kennedy'] }, { date: '2099-11-19', from: '05:00', to: '21:00', players: 2 }];
    fs.writeFileSync(path.join(dir, 'wants.json'), JSON.stringify(c));
    const { spawnSync } = require('child_process');   // exit 3 = "changed" (the workflow commits), not an error
    const r = spawnSync('node', ['commands.js', '--text', text], { cwd: dir, env: { ...process.env, GCAL_SA_KEY: '' } });
    assert.ok([0, 3].includes(r.status), String(r.stderr)); const out = String(r.stdout);
    return { out, wants: JSON.parse(fs.readFileSync(path.join(dir, 'wants.json'), 'utf8')).wants };
  };
  try {
    assert.strictEqual(run('watch stop all').wants.length, 0);
    assert.strictEqual(run('stop').wants.length, 0);
    assert.strictEqual(run('please cancel everything').wants.length, 0);
    assert.deepStrictEqual(run('watch stop Kennedy').wants.map(w => w.date), ['2099-11-19']);
    const r = run('stop watching Thursday please'); assert.ok(!/Got it – watching/.test(r.out), 'never creates a watch');
  } finally { fs.writeFileSync(path.join(dir, 'wants.json'), orig); }
});

// Plain-English watch requests → the exact window, party size and courses saved. Each line is a way Bradley actually
// phrases it (Discord or Pocket); a regression in commands.js's lenient parser shows up here as one clear row.
test('Discord commands: plain-English watches parse to the right window, players and courses', () => {
  const orig = fs.readFileSync(path.join(dir, 'wants.json'), 'utf8');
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
  try {
    for (const [text, from, to, players, courses] of cases) {
      const c = JSON.parse(orig); c.wants = []; fs.writeFileSync(path.join(dir, 'wants.json'), JSON.stringify(c));
      const r = cp.spawnSync('node', ['commands.js', '--text', text], { cwd: dir, env: { ...process.env, GCAL_SA_KEY: '' } });
      assert.ok([0, 3].includes(r.status), String(r.stderr));
      const w = JSON.parse(fs.readFileSync(path.join(dir, 'wants.json'), 'utf8')).wants.pop() || {};
      assert.deepStrictEqual({ from: w.from, to: w.to, players: w.players, courses: w.courses }, { from, to, players, courses }, text);
    }
  } finally { fs.writeFileSync(path.join(dir, 'wants.json'), orig); }
});

// Winter daylight tee times end around 2:30 PM here, so "6-8pm" or "twilight" in December can never match. The bot used to
// say "Got it" and then watch nothing; now it says so right away, and "list" marks it.
test('Discord commands: a window that is all after dark gets a heads-up with that day\'s daylight hours', () => {
  const orig = fs.readFileSync(path.join(dir, 'wants.json'), 'utf8');
  const run = (text, wants = []) => {
    const c = JSON.parse(orig); c.wants = wants; fs.writeFileSync(path.join(dir, 'wants.json'), JSON.stringify(c));
    const r = cp.spawnSync('node', ['commands.js', '--text', text], { cwd: dir, env: { ...process.env, GCAL_SA_KEY: '', DISCORD_WEBHOOK_URL: '' }, encoding: 'utf8' });
    assert.ok([0, 3].includes(r.status), r.stderr); return r.stdout;
  };
  try {
    const dark = run('watch 2099-12-12 6-8pm for 4');
    assert.match(dark, /Got it – watching Sat, Dec 12 6:00 PM–8:00 PM for 4/);
    assert.match(dark, /⚠ Sat, Dec 12: tee times only count from 7:\d\d AM to 2:\d\d PM that day \(sunrise to 2 hours before sunset\), so 6:00 PM–8:00 PM can't match\. Send an earlier window to replace it, e\.g\. "watch Sat 10-1 for 4"/);
    assert.doesNotMatch(run('watch 2099-12-12 9-11 for 4'), /⚠/, 'a daylight window gets no warning');
    assert.doesNotMatch(run('watch 2099-06-13 6-8pm for 2'), /⚠/, 'in June 6 PM is still daylight (sunset ~8:30 PM)');
    const list = run('list', [{ date: '2099-12-12', from: '18:00', to: '20:00', players: 4 }, { date: '2099-12-13', from: '09:00', to: '11:00', players: 2 }]);
    assert.match(list, /• Sat, Dec 12 .* ⚠ outside daylight \(7:\d\d AM to 2:\d\d PM\), can't match/);
    assert.strictEqual((list.match(/⚠/g) || []).length, 1, 'only the dark one is marked');
  } finally { fs.writeFileSync(path.join(dir, 'wants.json'), orig); }
});
