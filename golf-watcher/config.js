// Checks wants.json (hand edits, the Tee Watch app, Discord commands) and says exactly what's wrong, in plain English.
//   node config.js [file]   → "wants.json looks good …" or one line per problem (exit 1)
// watch.js uses checkWants() to skip a broken want (and log why) instead of silently never matching it,
// and checkConfig() to stop with a clear message instead of a bare SyntaxError from a bad regex.
'use strict';
const fs = require('fs');

const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  new Date(s + 'T12:00:00Z').toISOString().slice(0, 10) === s;                  // rejects 2026-02-30, 2026-13-01
// "9:00", "09:00", "21:30" → "HH:MM"; anything else → null
const clock = s => { const m = typeof s === 'string' && s.trim().match(/^(\d{1,2}):(\d{2})$/); return m && +m[1] < 24 && +m[2] < 60 ? m[1].padStart(2, '0') + ':' + m[2] : null; };
const regexError = s => { try { new RegExp(s, 'i'); return null; } catch (e) { return e.message.replace(/^Invalid regular expression: (\/.*\/\w*: )?/, ''); } };
const label = (w, i, name = 'wants') => `${name}[${i}]` + (w && typeof w === 'object' && w.date ? ` (${w.date}${w.from || w.to ? ' ' + (w.from || '?') + '-' + (w.to || '?') : ''})` : '');

// NOAA sunrise/sunset for Denver, returns minutes after local midnight (MST/MDT per date, from `tz`)
function sun(dateStr, TZ = 'America/Denver') {
  const lat = 39.74, lon = -104.99, [y, mo, d] = dateStr.split('-').map(Number);
  const N = Math.floor(275 * mo / 9) - 2 * Math.floor((mo + 9) / 12) + d - 30;
  const rad = Math.PI / 180, out = {};
  for (const [k, rising] of [['rise', true], ['set', false]]) {
    const lng = lon / 15, t = N + ((rising ? 6 : 18) - lng) / 24;
    const M = 0.9856 * t - 3.289;
    let L = M + 1.916 * Math.sin(M * rad) + 0.02 * Math.sin(2 * M * rad) + 282.634; L = (L % 360 + 360) % 360;
    let RA = Math.atan(0.91764 * Math.tan(L * rad)) / rad; RA = (RA % 360 + 360) % 360;
    RA = (RA + (Math.floor(L / 90) * 90 - Math.floor(RA / 90) * 90)) / 15;
    const sinDec = 0.39782 * Math.sin(L * rad), cosDec = Math.cos(Math.asin(sinDec));
    const cosH = (Math.cos(90.833 * rad) - sinDec * Math.sin(lat * rad)) / (cosDec * Math.cos(lat * rad));
    let H = Math.acos(cosH) / rad; if (rising) H = 360 - H; H /= 15;
    const T = H + RA - 0.06571 * t - 6.622;
    const utc = ((T - lng) % 24 + 24) % 24;
    const probe = new Date(Date.UTC(y, mo - 1, d, 12));
    const off = (new Date(probe.toLocaleString('en-US', { timeZone: TZ })) - new Date(probe.toLocaleString('en-US', { timeZone: 'UTC' }))) / 3600000;
    out[k] = Math.round((((utc + off) % 24) + 24) % 24 * 60);
  }
  return out;
}

const fmtMin = m => { const h = Math.floor(m / 60), mm = String(m % 60).padStart(2, '0'); return `${((h + 11) % 12) + 1}:${mm} ${h < 12 ? 'AM' : 'PM'}`; };
const hm = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
// The watcher only counts tee times from sunrise to 2 hours before sunset. A want that sits entirely outside that
// ("17:00-19:00" in December) can never match, so it's a broken watch.
const daylight = (date, tz) => { const { rise, set } = sun(date, tz); return { first: rise, last: set - 120, text: `${fmtMin(rise)} to ${fmtMin(set - 120)}` }; };
const allDark = (w, tz) => { const d = daylight(w.date, tz); return Math.max(hm(w.from), d.first) > Math.min(hm(w.to), d.last); };
// Tee times from the last check (state/app.json "found") that still fit one want: same day, inside its window trimmed to
// daylight, enough open spots, one of its own courses if it names any, and not already gone (today, before `nowMin`).
// Used by the Discord "list" reply, so a missed alert can still be found and booked.
const courseKey = c => String(c).replace(/\s*\(.*\)\s*$/, '').replace(/\b(golf|course|club|the)\b/gi, '').replace(/\s+/g, ' ').trim().toLowerCase();
function openFor(w, found, tz, { today, nowMin } = {}) {
  const d = daylight(w.date, tz), from = Math.max(hm(w.from), d.first), to = Math.min(hm(w.to), d.last);
  const keys = (w.courses || []).map(courseKey).filter(Boolean);
  return (Array.isArray(found) ? found : []).filter(f => f && f.date === w.date && f.min >= from && f.min <= to && f.spots >= (w.players || 2) &&
    (!keys.length || keys.some(k => courseKey(f.course).includes(k))) && priceFits(f.price, w.maxPrice) && !(f.date === today && nowMin != null && f.min < nowMin))
    .sort((a, b) => a.min - b.min);
}

// ---- price caps: "watch Sat 7-11 for 4 under $50" ----
// A cap is per player, like the greens fee the tee sheets list (GolfNow's rate, Chronogolf's and ForeUP's green fee,
// MemberSports' price). A tee time over the cap is left out; one whose tee sheet lists no price is kept and marked
// "price not listed", so a cap never hides a time you can't judge.
// "$45", 45, "45.50" → 45 / 45.5; nothing, 0, "free", NaN → undefined (no price listed)
const money = v => { const n = typeof v === 'string' ? parseFloat(v.replace(/[$,\s]/g, '')) : v; return typeof n === 'number' && isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : undefined; };
const priceFits = (price, max) => !(max > 0) || money(price) == null || money(price) <= max;
// a tee time that a capped watch let through without a price
const priceUnknown = (price, max) => max > 0 && money(price) == null;
const fmtMoney = n => '$' + (Number.isInteger(n) ? n : n.toFixed(2));
// The cap phrases Discord commands and calendar lines understand: "under $50", "max $50", "$50 or less", "up to 50 bucks",
// "no more than $60", "$40 max". Returns { max, match } or null; "any price" / "no max" gives { max: 0 } (clears a cap).
const CAP_PHRASES = [
  /\b(?:under|max(?:imum)?|below|less than|up to|no more than|at most|cap(?:ped)?(?: (?:at|of))?|price cap|budget(?: of)?)\s*\$\s*(\d{1,4}(?:\.\d{1,2})?)/i,
  /(?:<=?|≤)\s*\$\s*(\d{1,4}(?:\.\d{1,2})?)/i,
  /\$\s*(\d{1,4}(?:\.\d{1,2})?)\s*(?:or (?:less|under|cheaper|below)|and under|max(?:imum)?|tops|cap|or so max)\b/i,
  /\b(?:under|max(?:imum)?|below|less than|up to|no more than|at most)\s+(\d{1,4}(?:\.\d{1,2})?)\s*(?:dollars|bucks)\b/i,
  /\b(\d{1,4}(?:\.\d{1,2})?)\s*(?:dollars|bucks)\s+(?:or (?:less|under)|max|tops)\b/i,
];
function parseCap(text) {
  const s = String(text || '');
  for (const re of CAP_PHRASES) { const m = s.match(re); if (m && +m[1] > 0) return { max: Math.round(+m[1] * 100) / 100, match: m[0] }; }
  // "for 4 under 50": with no $, a number too big to be a time or a party size (22+) is a price too
  const bare = s.match(/\b(?:under|max(?:imum)?|below|less than|up to|no more than|at most)\s+(\d{2,3})\b(?!\s*(?::|am|pm|a\b|p\b|min|minutes|holes?|players?|people))/i);
  if (bare && +bare[1] >= 22) return { max: +bare[1], match: bare[0] };
  const any = s.match(/\b(?:any price|no (?:price )?(?:cap|max|limit)|whatever (?:it )?costs?|price doesn'?t matter)\b/i);
  return any ? { max: 0, match: any[0] } : null;
}

// "Now" where the watcher lives: today's date and minutes after local midnight. GOLF_NOW (an ISO time) stands in for the
// clock in tests, the way GOLF_WANTS_FILE stands in for wants.json; it is never set on GitHub Actions.
function localNow(tz = 'America/Denver') {
  const d = process.env.GOLF_NOW ? new Date(process.env.GOLF_NOW) : new Date();
  const [h, m] = d.toLocaleTimeString('en-GB', { timeZone: tz, hour12: false }).split(':').map(Number);
  return { today: d.toLocaleDateString('en-CA', { timeZone: tz }), nowMin: (h % 24) * 60 + m };
}
// A watch for today whose window has closed can't match anymore: alerts only go out for tee times at least LEAD minutes
// away (watch.js dedupeTimes), so "07:00-11:00" is over at 10:41 AM. Counting it kept the gate starting a browser every
// 5 minutes for the rest of the day, and "watch Sat 7-11" sent on a Saturday afternoon made a watch that could never fire.
const LEAD = 20;
const overToday = (w, tz, { today, nowMin } = {}) =>
  w.date === today && nowMin != null && Math.min(hm(w.to), daylight(w.date, tz).last) < nowMin + LEAD;

function darkProblem(w, tz, where) {
  if (!allDark(w, tz)) return null;
  const day = new Date(w.date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${where}: ${w.from}-${w.to} is ${hm(w.to) < daylight(w.date, tz).first ? 'before sunrise' : 'too close to or after sunset'} – on ${day} only tee times from ${daylight(w.date, tz).text} count (sunrise to 2 hours before sunset)`;
}

// Calendar "Personal: golf watch" event → wants. Each line looks like "WANT: 2026-12-12 07:00-11:00 4 players [at Kennedy; Wellshire]".
// A WANT line that doesn't fit that shape is reported (it used to be ignored by the watcher but still counted by the gate).
// A price cap is its own line, "MAX PRICE: 2026-12-12 07:00-11:00 $50", matched to the WANT line by day and window: a
// watcher from before caps reads WANT lines strictly and keeps lines it doesn't know, so this shape never breaks one.
// My Life (web, Android, desktop) writes the same lines. A cap on the WANT line itself ("4 players under $50") is read too.
const WANT_LINE = /^\s*WANT:\s*(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})-(\d{1,2}:\d{2})\s+(\d)\s*players?(?:\s+(?:at|only)\s+(.+?))?\s*$/i;
const CAP_LINE = /^\s*MAX PRICE:\s*(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})-(\d{1,2}:\d{2})\s+\$?\s*(\d+(?:\.\d+)?)/i;
const winKey = (date, from, to) => `${date} ${String(from).padStart(5, '0')}-${String(to).padStart(5, '0')}`;
function calendarWants(text) {
  const wants = [], problems = [], lines = String(text || '').split('\n'), caps = {};
  for (const line of lines) { const m = line.match(CAP_LINE); if (m && +m[4] > 0) caps[winKey(m[1], m[2], m[3])] = Math.round(+m[4] * 100) / 100; }
  for (const line of lines) {
    if (!/^\s*WANT:/i.test(line)) continue;
    const cap = parseCap(line.replace(/^\s*WANT:\s*\S+\s+\S+/, ' '));   // after the day and window, so "07:00-11:00" is never read as one
    const m = (cap ? line.replace(cap.match, ' ') : line).match(WANT_LINE);
    if (!m) { problems.push(`calendar line "${line.trim().slice(0, 80)}" isn't readable – write it like "WANT: 2026-12-12 07:00-11:00 4 players" (add " at Kennedy; Wellshire" for only those courses)`); continue; }
    const w = { date: m[1], from: m[2].padStart(5, '0'), to: m[3].padStart(5, '0'), players: +m[4], courses: m[5] ? m[5].split(/\s*[;,]\s*/).filter(Boolean) : undefined };
    const max = cap ? cap.max : caps[winKey(w.date, w.from, w.to)];
    if (max > 0) w.maxPrice = max;
    wants.push(w);
  }
  return { wants, problems };
}
// One want → its calendar lines: the WANT line, then its MAX PRICE line when it has a cap.
const wantLines = w => [`WANT: ${w.date} ${w.from}-${w.to} ${w.players} player${w.players > 1 ? 's' : ''}${w.courses && w.courses.length ? ' at ' + w.courses.join('; ') : ''}`,
  ...(w.maxPrice > 0 ? [`MAX PRICE: ${winKey(w.date, w.from, w.to)} ${fmtMoney(w.maxPrice)}`] : [])];

// One want → { want: normalized copy } or { problems: [...] }. Normalizes "9:00" → "09:00" and "Kennedy, Wellshire" → ["Kennedy", "Wellshire"].
function checkWant(w, i = 0, name = 'wants') {
  const where = label(w, i, name), problems = [];
  if (!w || typeof w !== 'object' || Array.isArray(w)) return { problems: [`${where}: should be an object like {"date": "2026-12-12", "from": "07:00", "to": "11:00", "players": 4}`] };
  if (!isDate(w.date)) problems.push(`${where}: "date" ${w.date == null ? 'is missing' : `"${w.date}" isn't a real date`} – use YYYY-MM-DD, e.g. "2026-12-12"`);
  const from = clock(w.from), to = clock(w.to);
  for (const [k, v, ok] of [['from', w.from, from], ['to', w.to, to]])
    if (!ok) problems.push(`${where}: "${k}" ${v == null ? 'is missing' : `"${v}" isn't a time`} – use 24-hour HH:MM, e.g. "${k === 'from' ? '07:00' : '13:30'}"`);
  if (from && to && from >= to) problems.push(`${where}: "from" ${from} isn't before "to" ${to}${from > to ? ' – swap them?' : ''} (times are 24-hour, so 1 PM is "13:00")`);
  const players = w.players == null ? 2 : Number(w.players);
  if (!Number.isInteger(players) || players < 1 || players > 4) problems.push(`${where}: "players" ${JSON.stringify(w.players)} should be a whole number from 1 to 4 (a tee time holds 4)`);
  let courses = w.courses;
  if (typeof courses === 'string') courses = courses.split(/\s*[;,]\s*/);
  if (courses != null && !Array.isArray(courses)) problems.push(`${where}: "courses" should be a list of course names, e.g. ["Kennedy", "Wellshire"]`);
  else if (courses) {
    courses = courses.map(c => typeof c === 'string' ? c.trim() : c);
    if (courses.some(c => typeof c !== 'string')) problems.push(`${where}: every entry in "courses" should be a course name (text)`);
    courses = courses.filter(Boolean);
  }
  let maxPrice = w.maxPrice;
  if (maxPrice != null && maxPrice !== '' && maxPrice !== 0) {
    maxPrice = money(maxPrice);
    if (maxPrice == null) problems.push(`${where}: "maxPrice" ${JSON.stringify(w.maxPrice)} should be a dollar amount a player, e.g. 50 (leave it out for any price)`);
  } else maxPrice = undefined;
  if (problems.length) return { problems };
  const want = { ...w, date: w.date, from, to, players };
  if (courses && courses.length) want.courses = courses; else delete want.courses;
  if (maxPrice) want.maxPrice = maxPrice; else delete want.maxPrice;
  return { want };
}

// A list of wants → the good ones (normalized) plus a reason for each one left out. `name` labels them ("wants[2]").
// With { tz }, a want whose window is all outside daylight is left out too (it could never match).
function checkWants(wants, name = 'wants', { tz } = {}) {
  if (wants == null) return { wants: [], problems: [] };
  if (!Array.isArray(wants)) return { wants: [], problems: ['"wants" should be a list: "wants": [ {…}, {…} ]'] };
  const good = [], problems = [];
  wants.forEach((w, i) => {
    const r = checkWant(w, i, name), dark = r.want && tz && darkProblem(r.want, tz, label(w, i, name));
    if (dark) problems.push(dark); else if (r.want) good.push(r.want); else problems.push(...r.problems);
  });
  return { wants: good, problems };
}

// What the watcher will actually watch: wants that are readable, can match in daylight, and aren't in the past.
// With `nowMin` (minutes after local midnight), a want for today whose window is already over is left out too.
// `days` is the distinct upcoming dates (the gate's count); `problems` says why each left-out want was left out.
function upcoming({ fileWants, calendarText, tz = 'America/Denver', today, nowMin }) {
  const cal = calendarText == null ? { wants: [], problems: [] } : calendarWants(calendarText);
  const c = checkWants(cal.wants, 'calendar WANT', { tz }), f = checkWants(fileWants, 'wants', { tz });
  const all = [...c.wants.map(w => ({ ...w, source: 'calendar' })), ...f.wants.map(w => ({ ...w, source: 'app' }))].filter(w => w.date >= today);
  const isOver = w => overToday(w, tz, { today, nowMin });
  const wants = all.filter(w => !isOver(w));
  const past = d => d < today;   // a broken want for a day that's gone isn't worth a log line
  const problems = [...cal.problems, ...c.problems, ...f.problems].filter(p => !past((p.match(/\((\d{4}-\d{2}-\d{2})/) || [])[1] || '9999'));
  for (const w of all.filter(isOver)) problems.push(`${w.source === 'calendar' ? 'calendar WANT' : 'wants'} (${w.date} ${w.from}-${w.to}): over for today – it's ${fmtMin(nowMin)} and alerts need a tee time at least ${LEAD} minutes out`);
  return { wants, days: [...new Set(wants.map(w => w.date))].sort(), problems };
}

// The area settings: anything wrong here would crash watch.js or quietly read the wrong courses.
function checkConfig(cfg) {
  const problems = [];
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return ['wants.json should be one JSON object: { "timezone": …, "wants": [ … ] }'];
  if (cfg.timezone != null) { try { new Intl.DateTimeFormat('en-US', { timeZone: cfg.timezone }); } catch { problems.push(`"timezone" "${cfg.timezone}" isn't a time zone – use one like "America/Denver"`); } }
  if (cfg.center != null) {
    const { lat, lng } = cfg.center || {};
    if (typeof lat !== 'number' || typeof lng !== 'number' || Math.abs(lat) > 90 || Math.abs(lng) > 180)
      problems.push('"center" should be {"lat": 39.73, "lng": -104.83} (numbers, not text)');
  }
  if (cfg.radiusMiles != null && !(typeof cfg.radiusMiles === 'number' && cfg.radiusMiles > 0 && cfg.radiusMiles <= 100))
    problems.push(`"radiusMiles" ${JSON.stringify(cfg.radiusMiles)} should be a number of miles from 1 to 100`);
  if (cfg.minHoles != null && ![9, 18].includes(cfg.minHoles)) problems.push(`"minHoles" ${JSON.stringify(cfg.minHoles)} should be 9 or 18`);
  for (const k of ['courses', 'exclude']) {
    if (cfg[k] == null) continue;
    if (typeof cfg[k] !== 'string') { problems.push(`"${k}" should be text like "Kennedy|Wellshire" (names separated by |)`); continue; }
    const err = regexError(cfg[k]);
    if (err) problems.push(`"${k}" isn't a valid pattern (${err}) – separate names with |, and put \\ before ( ) [ ] . + ? *`);
  }
  for (const [k, need] of [['memberSports', 'page and label'], ['foreup', 'page and label']]) {
    if (cfg[k] == null) continue;
    if (!Array.isArray(cfg[k])) { problems.push(`"${k}" should be a list of {"page": "https://…", "label": "Course"}`); continue; }
    cfg[k].forEach((s, i) => { if (!s || typeof s.page !== 'string' || !/^https:\/\//.test(s.page) || typeof s.label !== 'string' || !s.label.trim()) problems.push(`"${k}"[${i}] needs a ${need}: {"page": "https://…", "label": "Course"}`); });
  }
  if (cfg.chronogolf != null && !(Array.isArray(cfg.chronogolf) && cfg.chronogolf.every(s => typeof s === 'string' && /^[a-z0-9-]+$/.test(s))))
    problems.push('"chronogolf" should be a list of club slugs from the club page URL, e.g. ["south-suburban-golf-club"]');
  return problems;
}

// Where wants.json lives. GOLF_WANTS_FILE points the scripts at another copy, so the tests (which node --test runs in
// parallel) each use their own temp file instead of rewriting the committed one while another test reads it.
const wantsFile = () => process.env.GOLF_WANTS_FILE || 'wants.json';

// Reads and parses the file with a clear message for a JSON typo (which line, not just a position).
function loadConfig(file = wantsFile()) {
  const text = fs.readFileSync(file, 'utf8');
  try { return JSON.parse(text); }
  catch (e) {
    const pos = (e.message.match(/position (\d+)/) || [])[1];
    const line = pos != null ? text.slice(0, +pos).split('\n').length : null;
    throw new Error(`${file} isn't valid JSON${line ? ` (around line ${line})` : ''} – check for a missing comma or quote, or a trailing comma. (${e.message})`);
  }
}

module.exports = { wantsFile, localNow, overToday, openFor, priceFits, priceUnknown, money, fmtMoney, parseCap, wantLines, checkWant, checkWants, checkConfig, loadConfig, calendarWants, upcoming, sun, daylight, allDark };

if (require.main === module) {
  const file = process.argv[2] || wantsFile();
  let cfg;
  try { cfg = loadConfig(file); } catch (e) { console.error('✗ ' + e.message); process.exit(1); }
  const cfgProblems = checkConfig(cfg);
  const problems = [...cfgProblems, ...checkWants(cfg.wants, 'wants', { tz: cfgProblems.length ? undefined : cfg.timezone || 'America/Denver' }).problems];
  if (problems.length) { console.error(`✗ ${file}: ${problems.length} problem${problems.length > 1 ? 's' : ''}\n` + problems.map(p => '  • ' + p).join('\n')); process.exit(1); }
  const n = (cfg.wants || []).length;
  console.log(`✓ ${file} looks good: ${n} want${n === 1 ? '' : 's'}.`);
}
