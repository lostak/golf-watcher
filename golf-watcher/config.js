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
  if (problems.length) return { problems };
  const want = { ...w, date: w.date, from, to, players };
  if (courses && courses.length) want.courses = courses; else delete want.courses;
  return { want };
}

// A list of wants → the good ones (normalized) plus a reason for each one left out. `name` labels them ("wants[2]").
function checkWants(wants, name = 'wants') {
  if (wants == null) return { wants: [], problems: [] };
  if (!Array.isArray(wants)) return { wants: [], problems: ['"wants" should be a list: "wants": [ {…}, {…} ]'] };
  const good = [], problems = [];
  wants.forEach((w, i) => { const r = checkWant(w, i, name); if (r.want) good.push(r.want); else problems.push(...r.problems); });
  return { wants: good, problems };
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

// Reads and parses the file with a clear message for a JSON typo (which line, not just a position).
function loadConfig(file = 'wants.json') {
  const text = fs.readFileSync(file, 'utf8');
  try { return JSON.parse(text); }
  catch (e) {
    const pos = (e.message.match(/position (\d+)/) || [])[1];
    const line = pos != null ? text.slice(0, +pos).split('\n').length : null;
    throw new Error(`${file} isn't valid JSON${line ? ` (around line ${line})` : ''} – check for a missing comma or quote, or a trailing comma. (${e.message})`);
  }
}

module.exports = { checkWant, checkWants, checkConfig, loadConfig };

if (require.main === module) {
  const file = process.argv[2] || 'wants.json';
  let cfg;
  try { cfg = loadConfig(file); } catch (e) { console.error('✗ ' + e.message); process.exit(1); }
  const problems = [...checkConfig(cfg), ...checkWants(cfg.wants).problems];
  if (problems.length) { console.error(`✗ ${file}: ${problems.length} problem${problems.length > 1 ? 's' : ''}\n` + problems.map(p => '  • ' + p).join('\n')); process.exit(1); }
  const n = (cfg.wants || []).length;
  console.log(`✓ ${file} looks good: ${n} want${n === 1 ? '' : 's'}.`);
}
