// gcal.js against a scripted Google (token + Calendar API): retries, a retried insert never duplicates an event, and
// every gcal.* member the scripts here use is still exported. gcal.js and net.js are byte-for-byte copies of the canonical
// ones in lostak/powder-report (powder-report/gcal.js, net.js); never the real API: a throwaway key and a fake fetch.
'use strict';
const test = require('node:test'), assert = require('node:assert'), crypto = require('crypto');
const path = require('path'), { spawnSync } = require('child_process');
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.GCAL_SA_KEY = JSON.stringify({ client_email: 'demo@example.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
process.env.GCAL_CALENDAR_ID = 'demo-calendar@example.com';
process.env.RETRY_BASE_MS = '0';
const gcal = require('../gcal');

const ok = (o, status = 200) => ({ ok: true, status, headers: new Map(), json: async () => o });
const fail = (status, message = '') => ({ ok: false, status, headers: new Map(), json: async () => ({ error: { message } }) });
/** handler(req) → response for calendar calls; the token call always succeeds. Returns the calendar requests seen. */
function google(handler, tokens = []) {
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    url = String(url);
    if (url.startsWith('https://oauth2.googleapis.com/token')) { tokens.push(opts.body); return ok({ access_token: 'tok', expires_in: 3600 }); }
    const req = { url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null };
    calls.push(req);
    return handler(req, calls.length);
  };
  return calls;
}

test('ready with a service-account key and calendar id', () => assert.strictEqual(gcal.ready, true));

test('a Calendar 503 is retried', async () => {
  const calls = google((req, n) => n === 1 ? fail(503) : ok({ items: [{ summary: 'Personal: life settings' }] }));
  const ev = await gcal.findByTitle('Personal: life settings', 'life settings');
  assert.strictEqual(ev.summary, 'Personal: life settings');
  assert.strictEqual(calls.length, 2);
});

test('insert sends its own event id; a retry after a saved-but-5xx insert returns the event instead of duplicating', async () => {
  const saved = new Map();
  const calls = google(req => {
    if (req.method === 'POST') {
      if (saved.has(req.body.id)) return fail(409, 'The requested identifier already exists.');
      saved.set(req.body.id, { id: req.body.id, summary: req.body.summary });
      return fail(503);   // Google saved it but the answer was lost
    }
    const id = decodeURIComponent(req.url.split('/events/')[1]);
    return saved.has(id) ? ok(saved.get(id)) : fail(404);
  });
  const ev = await gcal.insert({ summary: 'Personal: tee time open – Demo Links Sat, Dec 19 7:10 AM', description: 'demo' });
  assert.strictEqual(saved.size, 1, 'one event, not two');
  assert.match(ev.id, /^[0-9a-f]{32}$/);
  assert.strictEqual(ev.summary, 'Personal: tee time open – Demo Links Sat, Dec 19 7:10 AM');
  assert.deepStrictEqual(calls.map(c => c.method), ['POST', 'POST', 'GET']);
});

test('a 4xx is not retried and carries Google\'s message', async () => {
  const calls = google(() => fail(403, 'Forbidden: calendar not shared'));
  await assert.rejects(gcal.get('abc'), /Calendar GET \/events\/abc: 403 Forbidden: calendar not shared/);
  assert.strictEqual(calls.length, 1);
});

test('every gcal member the scripts here use still exists (watch, commands, gate, powder-morning, watchdog)', () => {
  const fs = require('fs'), dir = path.join(__dirname, '..'), used = new Set();
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.js') && f !== 'gcal.js')) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const names = [...src.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*require\('\.\/gcal'\)/g)].map(m => m[1]);
    assert.doesNotMatch(src, /\{[^}]*\}\s*=\s*require\('\.\/gcal'\)/, f + ': destructured require – the scan below would miss it');
    for (const n of names) for (const m of src.matchAll(new RegExp(`\\b${n}\\.(\\w+)`, 'g'))) used.add(m[1]);
  }
  for (const fn of ['ready', 'findByTitle', 'get', 'patch', 'insert', 'search', 'nextQuarter', 'nowLocal', 'todayLocal']) assert.ok(used.has(fn), 'scan found ' + fn);
  for (const name of used) assert.notStrictEqual(gcal[name], undefined, `gcal.${name} is used but not exported`);
  // and the union every watcher repo's copy exports (golf-watcher, game-price-watcher, my-life/picks, powder-report)
  for (const fn of ['api', 'search', 'findByTitle', 'get', 'patch', 'insert', 'nextQuarter', 'replaceLines', 'ensureSilent', 'todayLocal', 'nowLocal'])
    assert.strictEqual(typeof gcal[fn], 'function', fn);
  assert.strictEqual(gcal.TZ, 'America/Denver');
});

test('a malformed key means not ready (calendar features off), not a crash', () => {
  const r = spawnSync(process.execPath, ['-e', "const g = require('./gcal'); console.log(g.ready)"],
    { cwd: path.join(__dirname, '..'), encoding: 'utf8', env: { ...process.env, GCAL_SA_KEY: '{not json', GCAL_CALENDAR_ID: 'x@example.com' } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout.trim(), 'false');
});

test('api(): raw calls with a query (null / undefined left out); one token for many calls', async () => {
  const tokens = [];
  const calls = google(() => ok({ items: [{ id: 'a' }] }), tokens);
  const j = await gcal.api('GET', '/events', null, { updatedMin: '2026-12-01T00:00:00.000Z', q: undefined, pageToken: null, maxResults: 250 });
  await gcal.api('GET', '/events', null, { maxResults: 5 });
  assert.deepStrictEqual(j.items, [{ id: 'a' }]);
  const u = new URL(calls[0].url);
  assert.strictEqual(u.pathname, '/calendar/v3/calendars/demo-calendar%40example.com/events');
  assert.deepStrictEqual([...u.searchParams.keys()], ['updatedMin', 'maxResults']);
  assert.ok(tokens.length <= 1, 'the access token is cached between calls');
});

test('a 204 (delete / no content) answers null', async () => {
  google(() => ({ ok: true, status: 204, headers: new Map(), json: async () => { throw new Error('no body'); } }));
  assert.strictEqual(await gcal.api('DELETE', '/events/abc'), null);
});

test('findByTitle: exact title (case-insensitive, regex characters literal), newest first', async () => {
  google(() => ok({ items: [
    { summary: 'Personal: powder day – A-Basin 7" overnight', id: 'old' },
    { summary: 'Personal: powder day – A-Basin 7" overnight (copy)', id: 'near-miss' },
    { summary: 'personal: POWDER DAY – A-Basin 7" overnight', id: 'new' },
  ] }));
  const ev = await gcal.findByTitle('Personal: powder day – A-Basin 7" overnight', 'powder day');
  assert.strictEqual(ev.id, 'new');
  assert.strictEqual(await gcal.findByTitle('Personal: powder day (.*)', 'powder day'), null, 'parentheses and .* are matched literally');
});

test('insert: a popup reminder by default; popup null makes a silent event', async () => {
  const calls = google(req => ok({ id: req.body.id }));
  await gcal.insert({ summary: 'Personal: powder alert – demo', when: new Date('2026-12-12T13:00:00Z'), minutes: 30 });
  await gcal.insert({ summary: 'Personal: demo log', popup: null });
  assert.deepStrictEqual(calls[0].body.reminders, { useDefault: false, overrides: [{ method: 'popup', minutes: 0 }] });
  assert.strictEqual(calls[0].body.end.dateTime, '2026-12-12T13:30:00.000Z');
  assert.strictEqual(calls[0].body.start.timeZone, 'America/Denver');
  assert.deepStrictEqual(calls[1].body.reminders, { useDefault: false, overrides: [] });
  assert.notStrictEqual(calls[0].body.id, calls[1].body.id);
});

test('ensureSilent finds the existing log event, or creates a silent one', async () => {
  let calls = google(() => ok({ items: [{ id: 'log1', summary: 'Personal: demo log' }] }));
  assert.strictEqual((await gcal.ensureSilent('Personal: demo log', ['HEADER'], 'END')).id, 'log1');
  assert.strictEqual(new URL(calls[0].url).searchParams.get('q'), 'demo log');
  calls = google(req => req.method === 'GET' ? ok({ items: [] }) : ok({ id: req.body.id, description: req.body.description }));
  const made = await gcal.ensureSilent('Personal: demo log', ['HEADER'], 'END');
  assert.strictEqual(made.description, 'HEADER\nEND');
  assert.deepStrictEqual(calls[1].body.reminders.overrides, []);
});

test('replaceLines swaps matching lines and keeps the end marker last', () => {
  assert.strictEqual(gcal.replaceLines('A: 1\nB: 2\nEND\nB: 3', /^B:/, ['B: 9'], 'END'), 'A: 1\nB: 9\nEND');
  assert.strictEqual(gcal.replaceLines('', /^B:/, ['B: 1'], 'END'), 'B: 1\nEND', 'an empty description gets no blank first line');
});

test('nextQuarter is the next :00/:15/:30/:45 at least a minute away', () => {
  const q = gcal.nextQuarter();
  assert.strictEqual(q.getMinutes() % 15, 0);
  assert.strictEqual(q.getSeconds(), 0);
  assert.ok(q - Date.now() > 0 && q - Date.now() <= 16 * 60e3);
});

test('a token error is not retried and carries Google\'s reason', async () => {
  delete require.cache[require.resolve('../gcal')];
  const fresh = require('../gcal');   // no cached token
  let n = 0;
  global.fetch = async () => { n++; return { ok: false, status: 400, headers: new Map(), json: async () => ({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }) }; };
  await assert.rejects(fresh.search('x'), /Google token: Invalid JWT Signature\./);
  assert.strictEqual(n, 1);
});
