// Preloaded (node -r ./test/fake-google.js) into a script run by test/calendar.test.js: replaces fetch with a scripted
// Google (token + Calendar API) whose events live in the JSON file named by FAKE_GOOGLE. Never reaches the network.
// File shape: { events: [{ id, summary, description }], fail: ['POST', …] (each entry fails the next call of that
// method once with a 503, AFTER applying it – "Google saved it but the answer was lost"), calls: [] (filled in here) }.
'use strict';
const fs = require('fs');
const FILE = process.env.FAKE_GOOGLE;
process.env.RETRY_BASE_MS = '0';
const load = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
const save = s => fs.writeFileSync(FILE, JSON.stringify(s, null, 1));
const res = (status, o) => ({ ok: status < 300, status, headers: new Map(), json: async () => o });

global.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.startsWith('https://oauth2.googleapis.com/token')) return res(200, { access_token: 'fake', expires_in: 3600 });
  const m = /^https:\/\/www\.googleapis\.com\/calendar\/v3\/calendars\/[^/]+\/events(?:\/([^?]+))?(?:\?(.*))?$/.exec(url);
  if (!m) throw new TypeError('fake-google: no network in tests (' + url.slice(0, 60) + ')');
  const s = load(), method = opts.method || 'GET', id = m[1] && decodeURIComponent(m[1]), body = opts.body ? JSON.parse(opts.body) : null;
  s.calls.push({ method, id: id || null, q: new URLSearchParams(m[2] || '').get('q') });
  let out;
  if (method === 'GET' && !id) {
    const q = (new URLSearchParams(m[2] || '').get('q') || '').toLowerCase();
    out = res(200, { items: s.events.filter(e => `${e.summary}\n${e.description || ''}`.toLowerCase().includes(q)) });
  } else if (method === 'GET') {
    const ev = s.events.find(e => e.id === id);
    out = ev ? res(200, ev) : res(404, { error: { message: 'Not Found' } });
  } else if (method === 'POST') {
    if (s.events.some(e => e.id === body.id)) out = res(409, { error: { message: 'The requested identifier already exists.' } });
    else { s.events.push({ id: body.id, summary: body.summary, description: body.description }); out = res(200, body); }
  } else if (method === 'PATCH') {
    const ev = s.events.find(e => e.id === id);
    if (ev) { Object.assign(ev, body); out = res(200, ev); } else out = res(404, { error: { message: 'Not Found' } });
  } else out = res(405, { error: { message: method } });
  const i = s.fail.indexOf(method);
  if (i > -1 && out.ok) { s.fail.splice(i, 1); out = res(503, { error: { message: 'Backend Error' } }); }
  save(s);
  return out;
};
