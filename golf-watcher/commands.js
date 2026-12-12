// Reads new messages in the Discord golf channel and turns them into wants.json changes.
// Runs every 5 minutes on GitHub Actions (.github/workflows/commands.yml). Needs DISCORD_BOT_TOKEN (a bot in the
// server with Read Message History + the Message Content intent), DISCORD_CHANNEL_ID, and DISCORD_WEBHOOK_URL for replies.
//
// Things Bradley can post (plain English, any order, typos OK – see HELP below):
//   watch Sat 9-10 for 4 at Kennedy             → Saturday 9:00–10:00, 4 players, ONLY Kennedy
//   kennedy saturday morning foursome / wellshire or city park tomorrow after 2 for 2 / this weekend before 11
//   no course named                              → that day uses the usual course list (calendar COURSE lines)
//   weekends this month 7-11 for 4 / every Saturday in January / next 2 Sundays → one watch per day (up to 10)
//   watch Sat 7-11 for 4 under $50 / max $50 / $50 or less    → only tee times at $50 a player or less ("any price" clears it)
//   stop Sat / stop Kennedy / stop Kennedy Sat / stop all · list · courses · sources (which tee sheets load) · report · help
// Exit code 3 means wants.json changed (the workflow then commits and wakes the watcher).
'use strict';
const fs = require('fs');
const gcal = require('./gcal');   // when configured, the "Personal: golf watch" calendar event is the source of truth (shared with the app and Pocket)
const { clock, statusText } = require('./health');   // which tee sheets are failing, since when (state/health.json, written by watch.js)
const { calendarWants, daylight, allDark, wantsFile, openFor, localNow, overToday, parseCap, wantLines, fmtMoney, priceUnknown } = require('./config');
const TZ = 'America/Denver';
const WANTS = wantsFile(), STATE = 'state/discord.json', COURSES = 'state/courses.json', APP = 'state/app.json', HEALTH = 'state/health.json';
// secrets pasted from a clipboard can carry a line break or a second copy – keep the first word only
const one = v => String(v || '').split(/\s+/).filter(Boolean)[0] || '';
const token = one(process.env.DISCORD_BOT_TOKEN), channel = one(process.env.DISCORD_CHANNEL_ID), hook = one(process.env.DISCORD_WEBHOOK_URL);
const TEXT = (() => { const i = process.argv.indexOf('--text'); return i > -1 ? process.argv[i + 1] : null; })();   // one command passed in (from Pocket via Claude) instead of reading Discord
if (!TEXT && (!token || !channel)) { console.log('DISCORD_BOT_TOKEN / DISCORD_CHANNEL_ID not set – skipping.'); process.exit(0); }

const today = () => localNow(TZ).today;
const addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const dow = d => new Date(d + 'T12:00:00Z').getUTCDay();
const nice = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const fmt = hm => { const [h, m] = hm.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const WEEKDAY = /\b(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:s|nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)s?\b/g;   // a day named in a command
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// ---- understanding what Bradley types (lenient on purpose: plain English, typos, any order) ----
const WORDNUM = { one: 1, two: 2, three: 3, four: 4, single: 1, solo: 1, pair: 2, couple: 2, twosome: 2, threesome: 3, foursome: 4 };
// Denver-area courses people name, beyond whatever the watcher has seen (state/courses.json). Short names match every
// tee sheet of that course ("Kennedy" covers Babe Lind / West and the Creek 9).
const KNOWN_COURSES = ['City Park', 'Wellshire', 'Kennedy', 'Overland Park', 'Willis Case', 'Harvard Gulch', 'Evergreen', 'Foothills',
  'Murphy Creek', 'Saddle Rock', 'Meadow Hills', 'Aurora Hills', 'Springhill', 'Fitzsimons', 'Indian Tree', 'Common Ground', 'Coal Creek',
  'Riverdale', 'Fox Hollow', 'Homestead', 'West Woods', 'Lake Arbor', 'South Suburban', 'Lone Tree', 'Littleton', 'Family Sports',
  'Arrowhead', 'Raccoon Creek', 'Hyland Hills', 'Thorncreek', 'Legacy Ridge', 'Heritage Eagle Bend', 'Green Valley Ranch', 'Buffalo Run'];
function lev(a, b) { const d = Array.from({ length: a.length + 1 }, (_, i) => [i]); for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length]; }
const shortName = c => String(c).replace(/\s*\(.*\)\s*$/, '').replace(/\b(golf|course|club|the|links|18)\b/gi, '').replace(/\s+/g, ' ').trim();
function courseNames() {
  const seen = fs.existsSync(COURSES) ? JSON.parse(fs.readFileSync(COURSES, 'utf8')) : [];
  return [...new Set([...KNOWN_COURSES, ...seen.map(shortName)].filter(Boolean))];
}
// every course named anywhere in the text, typo-tolerant ("kenedy", "wellshir", "murphy crk")
function parseCourses(text) {
  const words = text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean), out = [];
  for (const name of courseNames()) {
    const target = name.toLowerCase().split(' '), n = target.length;
    for (let i = 0; i + n <= words.length; i++) {
      const got = words.slice(i, i + n).join(' '), want = target.join(' ');
      const tol = want.length >= 9 ? 2 : want.length >= 5 ? 1 : 0;
      if (got === want || (tol && lev(got, want) <= tol) || (n > 1 && words[i] === target[0] && want.length > 6 && lev(words.slice(i, i + n).join(' '), want) <= 3)) { out.push(name); break; }
    }
  }
  return [...new Set(out)];
}
function parseDates(text) {
  const t = today(), out = [], weekdays = [];
  const s = text.toLowerCase();
  if (/\b(this |next )?weekend\b/.test(s)) { let d = t; while (dow(d) !== 6) d = addDays(d, 1); if (/next weekend/.test(s) && addDays(d, -7) >= t) d = addDays(d, 7); out.push(d, addDays(d, 1)); }
  let m;
  const re = /\b(today|tonight|tomorrow|tmrw|tmr|(?:this |next )?(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:s|nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)s?|(\d{4})-(\d{2})-(\d{2})|(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?|(\d{1,2})(?:st|nd|rd|th)? (?:of )?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|the (\d{1,2})(?:st|nd|rd|th))\b/gi;
  while ((m = re.exec(text))) {
    const w = m[1].toLowerCase();
    if (w === 'today' || w === 'tonight') out.push(t);
    else if (/^(tomorrow|tmrw|tmr)$/.test(w)) out.push(addDays(t, 1));
    else if (m[2]) { const want = DAYS.findIndex(d => d.startsWith(m[2].toLowerCase().slice(0, 3))); let d = t; for (let i = 0; i < 7; i++, d = addDays(d, 1)) if (dow(d) === want) break; if (/^next /.test(w) && (d === t || dow(t) <= want)) d = addDays(d, 7); weekdays.push(d); }
    else if (m[3]) out.push(`${m[3]}-${m[4]}-${m[5]}`);
    else if (m[6]) out.push(nextOf(+m[6], +m[7]));
    else if (m[8]) out.push(nextOf(MONTHS.indexOf(m[8].toLowerCase().slice(0, 3)) + 1, +m[9]));
    else if (m[10]) out.push(nextOf(MONTHS.indexOf(m[11].toLowerCase().slice(0, 3)) + 1, +m[10]));
    else if (m[12]) { const d = +m[12]; let s2 = t.slice(0, 8) + String(d).padStart(2, '0'); if (s2 < t) { const x = new Date(t + 'T12:00:00Z'); x.setUTCMonth(x.getUTCMonth() + 1, d); s2 = x.toISOString().slice(0, 10); } out.push(s2); }
  }
  function nextOf(mo, d) { const y = +t.slice(0, 4); let s2 = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`; if (s2 < t) s2 = `${y + 1}` + s2.slice(4); return s2; }
  // "Sat 11/21": a weekday next to an explicit date names that date, not this week's Saturday
  for (const d of weekdays) if (!out.some(x => dow(x) === dow(d))) out.push(d);
  return [...new Set(out)].filter(d => d >= t).sort();
}
// "weekends this month", "every Saturday in January", "Sat and Sun mornings for the next 3 weeks", "the next 2 weekends",
// "weekdays this week": one ordinary WANT per day, so the calendar, the app and the watcher need nothing new.
// Returns null when the text names no repeating day. `scoped` is false when no span was given (the next 4 weeks then;
// "stop Saturdays" with no span stops every watched Saturday). Capped at MAX_REPEAT days: each day is another tee-sheet read.
const MAX_REPEAT = 10;
const MONTH_RE = '(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)';
const COUNT = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 };
function parseRepeat(text) {
  const s = text.toLowerCase(), t = today(), days = new Set(), what = [];
  const monthEnd = d => { const x = new Date(d.slice(0, 8) + '01T12:00:00Z'); x.setUTCMonth(x.getUTCMonth() + 1, 0); return x.toISOString().slice(0, 10); };
  const n = v => COUNT[v] || +v || 0;
  // the span first: with one, a plain day name repeats too ("Sat and Sun mornings for the next 3 weeks")
  let from = t, to = addDays(t, 27), scoped = true, count = Infinity, span = 'the next 4 weeks', m;
  if (/\b(this|the) month\b|\brest of (the |this )?month\b/.test(s)) { to = monthEnd(t); span = 'this month'; }
  else if (/\bnext month\b/.test(s)) { from = addDays(monthEnd(t), 1); to = monthEnd(from); span = 'next month'; }
  else if ((m = s.match(new RegExp(`\\b(?:in|during|for|of|throughout|through|thru)\\s+${MONTH_RE}\\b`)))) {
    const mo = String(MONTHS.indexOf(m[1].slice(0, 3)) + 1).padStart(2, '0'); let y = +t.slice(0, 4);
    if (`${y}-${mo}` < t.slice(0, 7)) y++;
    from = `${y}-${mo}-01`; to = monthEnd(from); if (from < t) from = t;
    span = 'in ' + new Date(from + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
  } else if ((m = s.match(/\b(?:next|coming)\s+(\d|\w+)\s+weeks?\b/)) && n(m[1])) { to = addDays(t, 7 * n(m[1]) - 1); span = `the next ${n(m[1])} weeks`; }
  else if (/\bthis week\b/.test(s)) { to = addDays(t, (7 - dow(t)) % 7); span = 'this week'; }
  else if (/\bnext week\b/.test(s)) { from = addDays(t, ((8 - dow(t)) % 7) || 7); to = addDays(from, 6); span = 'next week'; }
  else if ((m = s.match(/\b(?:next|coming)\s+(\d|\w+)\s+(weekends?|weekdays?|(?:sun|mon|tue|tues|wed|wednes|thu|thur|thurs|fri|sat|satur)(?:day)?s?)\b/)) && n(m[1])) {
    count = n(m[1]) * (/^weekends?$/.test(m[2]) ? 2 : /^weekdays?$/.test(m[2]) ? 5 : 1); to = addDays(t, 7 * n(m[1]) + 6); span = `the next ${n(m[1])}`;
  } else scoped = false;
  const every = scoped || /\b(every|each)\b/.test(s);
  if (/\bweekends\b/.test(s) || /\b(every|each|all(?: the)?) weekend\b/.test(s) || (scoped && /\bweekend\b/.test(s) && !/\b(this|next) weekend\b/.test(s))) { days.add(6); days.add(0); what.push('weekends'); }
  if (/\b(every|each) ?day\b|\bdaily\b/.test(s)) { [0, 1, 2, 3, 4, 5, 6].forEach(d => days.add(d)); what.push('every day'); }
  if (/\bweekdays\b/.test(s) || /\b(every|each) weekday\b/.test(s)) { [1, 2, 3, 4, 5].forEach(d => days.add(d)); what.push('weekdays'); }
  // "saturdays" (plural), or any day named after every/each or with a span ("every Sat and Sun", "Sundays in July")
  for (const w of s.matchAll(WEEKDAY)) {
    const i = DAYS.findIndex(d => d.startsWith(w[1].slice(0, 3)));
    if (days.has(i) || !(every || /^(sun|mon|tues|wednes|thurs|fri|satur)days$/.test(w[0]))) continue;
    days.add(i); what.push(DAYS[i][0].toUpperCase() + DAYS[i].slice(1) + 's');
  }
  if (!days.size) return null;
  const all = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (days.has(dow(d))) all.push(d);
  return { dates: all.slice(0, Math.min(count, MAX_REPEAT)), trimmed: Math.max(0, Math.min(all.length, count) - MAX_REPEAT), days, scoped, span, what: what.join(' and ') };
}
const ALL_DAY = ['05:00', '21:00'];
const win = (from, to) => (from === ALL_DAY[0] && to === ALL_DAY[1] ? 'any time (daylight)' : `${fmt(from)}–${fmt(to)}`);
const hhmm = (h, m) => `${String(Math.max(5, Math.min(21, h))).padStart(2, '0')}:${String(m || 0).padStart(2, '0')}`;
function to24(h, ap, guessPm) { h = +h; if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0; if (!ap && guessPm && h <= 5) h += 12; return h; }
function parseWindow(text) {
  // drop dates and player counts first so "11/14" or "for 4" never read as times
  const t = text.toLowerCase().replace(/\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b|\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b(for|party of|x)\s*\d\b|\b\d\s*(players?|people|ppl|golfers|guys|of us)\b/g, ' ')
    .replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(st|nd|rd|th)?\b|\bthe \d{1,2}(st|nd|rd|th)\b/g, ' ')
    .replace(/\bnoon\b/g, '12pm');
  const T = '(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm|a|p)?\\b';
  let m = t.match(new RegExp(`(?:between|from)?\\s*\\b${T}\\s*(?:-|–|—|to|until|till|til|and|thru|through)\\s*${T}`));
  if (m) {
    const ap1 = m[3] ? m[3][0] + 'm' : '', ap2 = m[6] ? m[6][0] + 'm' : '';
    let h1 = to24(m[1], ap1 || (ap2 === 'pm' && +m[1] < +m[4] ? 'pm' : ''), !ap1 && !ap2), h2 = to24(m[4], ap2, !ap1 && !ap2);
    if (!ap2 && h2 <= h1) h2 += 12;                                   // "9-1" = 9 AM to 1 PM
    return [hhmm(h1, m[2]), hhmm(Math.min(h2, 21), h2 >= 21 ? 0 : m[5])];
  }
  if ((m = t.match(new RegExp(`\\b(?:before|by|no later than)\\s+${T}`)))) return [ALL_DAY[0], hhmm(to24(m[1], m[3] ? m[3][0] + 'm' : '', true), m[2])];
  if ((m = t.match(new RegExp(`\\b(?:after|from|starting(?: at)?|no earlier than)\\s+${T}`)))) return [hhmm(to24(m[1], m[3] ? m[3][0] + 'm' : '', true), m[2]), ALL_DAY[1]];
  if ((m = t.match(new RegExp(`\\b(?:at|around|about|near|~)\\s+${T}`))) || (m = t.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/))) {
    const h = to24(m[1], m[3] ? m[3][0] + 'm' : '', true), mins = h * 60 + +(m[2] || 0);
    return [hhmm(Math.floor((mins - 30) / 60), (mins - 30) % 60), hhmm(Math.floor((mins + 30) / 60), (mins + 30) % 60)];   // "around 9" = 8:30–9:30
  }
  if (/\b(early|first thing|dawn|sunrise)\b/.test(t)) return ['05:00', '09:00'];
  if (/\bmornings?\b|\bam\b/.test(t)) return ['07:00', '11:00'];
  if (/\b(midday|mid-day|lunch)\b/.test(t)) return ['11:00', '14:00'];
  if (/\bafternoons?\b|\bpm\b/.test(t)) return ['12:00', '16:00'];
  if (/\btwilight\b|\bevenings?\b|\blate\b/.test(t)) return ['15:00', '19:00'];
  return ALL_DAY;                                                    // no time given → any daylight time
}
function parsePlayers(text) {
  const t = text.toLowerCase();
  let m = t.match(/\b(?:for|party of|group of|x)\s*(\d|one|two|three|four)\b|\b(\d|one|two|three|four)\s*(?:players?|people|ppl|golfers|guys|of us|spots?|tee times?)\b/);
  if (m) { const v = m[1] || m[2]; return WORDNUM[v] || +v; }
  if ((m = t.match(/\bme (?:and|\+|&) (\d|one|two|three) (?:others?|friends?|buddies|guys|more)\b/))) return 1 + (WORDNUM[m[1]] || +m[1]);
  for (const [w, n] of Object.entries(WORDNUM)) if (n && new RegExp(`\\b${w}\\b`).test(t) && /some|single|solo|pair|couple/.test(w)) return n;
  if (/\bjust me\b|\bby myself\b/.test(t)) return 1;
  return null;                                                       // not said → keep the day's existing count, else 2
}
const HELP = [
  'Golf watcher – things you can post here (any order, typos OK):',
  '• watch Sat 9-10 for 4 at Kennedy   → only Kennedy',
  '• kennedy saturday morning foursome   /   wellshire or city park tomorrow after 2 for 2',
  '• this weekend before 11 for 3   (no course = your usual course list)',
  '• watch Sat 7-11 for 4 under $50   (or "max $50", "$50 or less"; a player; "Sat any price" clears it)',
  '• weekends this month 7-11 for 4   /   every Saturday in January   /   next 3 Sundays after 12   (up to 10 days)',
  '• list   ·   courses   ·   sources (which tee sheets are loading)   ·   stop Sat   ·   stop Kennedy   ·   stop all   ·   report',
].join('\n');

async function discord(path, opts = {}) {
  const r = await fetch('https://discord.com/api/v10' + path, { ...opts, headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  if (!r.ok) throw new Error(`Discord ${path} → ${r.status} ${await r.text()}`);
  return r.json();
}
async function reply(text) {
  console.log('reply:', text);
  if (hook) await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: text.slice(0, 1990) }) });
}

const capText = max => max > 0 ? ` up to ${fmtMoney(max)}` : '';
const wantText = w => `${nice(w.date)} ${win(w.from, w.to)} for ${w.players}${capText(w.maxPrice)}${w.courses && w.courses.length ? ' – only ' + w.courses.join(', ') : ''}`;
// "list" also says what's open right now for each watched day, from the last tee-time check (state/app.json, which every
// golf-watch run commits), so an alert that scrolled by can still be booked. Times link straight to the booking page.
const shortCourse = c => String(c).replace(/ Golf (Course|Club)( - Colorado)?| \(Colorado\)/g, '');
const ago = iso => { const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 24 * 60 ? `${Math.round(m / 60)} h ago` : new Date(iso).toLocaleString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
const pad = t => String(t).padStart(5, '0');
const sameWant = (a, b) => a.date === b.date && pad(a.from) === pad(b.from) && pad(a.to) === pad(b.to) && +(a.players || 2) === +(b.players || 2) && sameCourses(a.courses, b.courses) && +(a.maxPrice || 0) === +(b.maxPrice || 0);
function listText(wants, general) {
  const app = (() => { try { return JSON.parse(fs.readFileSync(APP, 'utf8')); } catch { return {}; } })();
  const checked = app.checked && !isNaN(Date.parse(app.checked)) ? app.checked : null;
  const { nowMin } = localNow(TZ);
  const show = wants.length > 4 ? 1 : 3;                         // keep a long list inside one Discord message
  const lines = links => wants.map(w => {
    let line = '• ' + wantText(w) + (w.courses && w.courses.length ? '' : ' – your usual courses');
    if (allDark(w, TZ)) return line + ` ⚠ outside daylight (${daylight(w.date, TZ).text}), can't match`;
    if (overToday(w, TZ, { today: today(), nowMin })) return line + '\n   ↳ over for today, no longer checked';
    if (!checked) return line;
    // a watch added since the last check hasn't been looked at yet: don't call it "nothing open"
    if (!(app.wants || []).some(a => sameWant(a, w))) return line + '\n   ↳ first check within 5 minutes';
    const open = openFor(w, app.found, TZ, { today: today(), nowMin });
    if (!open.length) return line + '\n   ↳ nothing open yet';
    return line + `\n   ↳ ${open.length} open now: ` + open.slice(0, show).map(f => `${shortCourse(f.course)} ${(t => links ? `[${t}](<${f.link}>)` : t)(fmt(`${Math.floor(f.min / 60)}:${String(f.min % 60).padStart(2, '0')}`))}${f.price != null ? ' $' + f.price : priceUnknown(f.price, w.maxPrice) ? ' (price not listed)' : ''}`).join(', ') + (open.length > show ? `, +${open.length - show} more` : '');
  });
  // a tee sheet that keeps failing says since when (state/app.json "down", from health.js), so "couldn't read GolfNow"
  // after one slow page reads differently from GolfNow being out all morning
  const down = app.down || {};
  const unread = (app.errors || []).map(n => down[n] && !isNaN(Date.parse(down[n])) && Date.parse(checked) - Date.parse(down[n]) >= 10 * 60000 ? `${n} since ${clock(down[n], TZ, new Date(process.env.GOLF_NOW || Date.now()))}` : n);
  const tail = (checked ? `\nLast checked ${ago(checked)}${unread.length ? ` (couldn't read: ${unread.join(', ')}; "sources" for details)` : ''}.` : '') + `\nYour usual courses: ${general}.`;
  // a month of weekends with booking links runs past Discord's 2,000 characters: drop the links first, then the last days
  const linked = 'Watching:\n' + lines(true).join('\n') + tail;
  return linked.length <= DISCORD_MAX ? linked : fitLines('Watching:\n', lines(false), tail);
}
// Discord cuts a message at 2,000 characters: keep whole lines and say how many were left out instead of stopping mid-word
const DISCORD_MAX = 1990;
function fitLines(head, lines, tail = '') {
  const text = k => head + lines.slice(0, k).join('\n') + (k < lines.length ? `\n…and ${lines.length - k} more day${lines.length - k > 1 ? 's' : ''} (the Tee Watch app shows them all)` : '') + tail;
  let k = lines.length;
  while (k > 0 && text(k).length > DISCORD_MAX) k--;
  return text(k);
}
const sameCourses = (a, b) => (a || []).map(x => x.toLowerCase()).sort().join('|') === (b || []).map(x => x.toLowerCase()).sort().join('|');

(async () => {
  const st = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
  const cfg = JSON.parse(fs.readFileSync(WANTS, 'utf8'));
  // Calendar mode: COURSE lines = the general list (for days that name no course); WANT lines carry their own courses
  // ("WANT: 2026-11-14 09:00-10:00 4 players at Kennedy") and those days match ONLY those courses.
  let golfEv = null, courseList = [], otherLines = [];
  if (gcal.ready) {
    golfEv = await gcal.findByTitle('Personal: golf watch', 'golf watch');
    const d = golfEv ? golfEv.description || '' : '';
    courseList = [...d.matchAll(/^\s*COURSE:\s*(.+?)\s*$/gm)].map(m => m[1]);
    cfg.wants = calendarWants(d).wants;   // same WANT-line reader as watch.js and gate.js
    otherLines = d.split('\n').filter(l => !/^\s*(COURSE:|WANT:|MAX PRICE:|GOLF-WATCH)/i.test(l) && l.trim());   // caps are rebuilt with their WANT lines
    if (!otherLines.length) otherLines = ['Tee-time watch for the Life app. The tee-time task checks these courses for the WANT days and adds FOUND lines.'];
  }
  cfg.wants = (cfg.wants || []).filter(w => w.date >= today());
  const general = () => courseList.length ? courseList.map(shortName).join(', ') : 'every public course within 40 miles';
  let msgs;
  if (TEXT) msgs = [{ id: st.last, content: TEXT }];
  else if (!st.last) {                                                // first run: start from now, don't replay old messages
    msgs = await discord(`/channels/${channel}/messages?limit=1`);
    st.last = msgs[0] ? msgs[0].id : '0'; msgs = [];
    console.log('First run – cursor set, nothing processed.');
  } else msgs = (await discord(`/channels/${channel}/messages?after=${st.last}&limit=50`)).reverse();
  let changed = false, report = false;
  for (const msg of msgs) {
    st.last = msg.id;
    // a /slash command: the Cloudflare helper answers Discord with "⏳ `<command>` …"; that reply carries the command text
    const slash = (msg.interaction_metadata || msg.interaction) && /^⏳ `([^`]+)`/.exec(msg.content || '');
    if (!slash && (msg.author?.bot || msg.webhook_id)) continue;
    // "watch stop all", "golf cancel Sat", "please stop": a leading watch/golf/please is just a lead-in (Nov 19: "watch stop all" wasn't understood
    // and "watch stop thursday" CREATED a Thursday watch)
    let text = (slash ? slash[1] : msg.content || '').replace(/^\/?golf\s+/i, '').replace(/^(?:(?:watch|golf|please|pls|ok|okay)[\s,:-]+)+(?=(?:stop|cancel|remove|clear|drop|delete|unwatch|forget|end|kill|quit|nevermind|never mind)\b)/i, '').trim(); if (!text) continue;
    // a price cap ("under $50", "max $50", "$50 or less", "any price") comes out first, so its number is never read as a time,
    // a party size or a date
    const cap = parseCap(text);
    if (cap) text = text.replace(cap.match, ' ').replace(/\s+/g, ' ').trim();
    const t = text.toLowerCase();
    console.log('message:', text, cap ? `(max price ${cap.max || 'cleared'})` : '');
    const named = parseCourses(text), repeat = parseRepeat(text);
    let dates = repeat ? [...repeat.dates] : parseDates(text);
    // "for the next 3 weeks" / "next 2 Saturdays" are a span, not a party of 3 or a 2 o'clock start
    // and "every Saturday in January 7-11": the month is the span, so "January 7" isn't a date that swallows the 7 of 7-11
    let plain = text.replace(/\b(?:for\s+)?(?:the\s+)?(?:next|coming)\s+(?:\d|\w+)\s+(?:weeks?|weekends?|weekdays?|\w+days?|sats?|suns?)\b/gi, ' ');
    if (repeat) plain = plain.replace(new RegExp(`\\b(?:in|during|for|of|throughout|through|thru)\\s+${MONTH_RE}\\b`, 'gi'), ' ');
    const isStop = /^(stop|cancel|remove|clear|drop|delete|unwatch|forget|end|kill|quit|nevermind|never mind|no longer|don'?t watch)\b/.test(t) || /\b(stop|cancel|end|quit) (watching|watches|the watch|it|all|everything)\b/.test(t);
    // a message that says stop/cancel anywhere is never turned into a NEW watch
    const mentionsStop = /\b(stop|cancel|unwatch|don'?t watch|no longer)\b/.test(t);

    if (/^(help|\?|commands|how)\b/.test(t)) { await reply(HELP); continue; }
    if (/^(list|status|show|what('?s| am i| are you)? ?(being )?watch|watching\??$)/.test(t) || /\bwhat.*\bwatch/.test(t)) {
      await reply(cfg.wants.length ? listText(cfg.wants, general()) : 'Not watching any days. Try "watch Sat 9-10 for 4 at Kennedy".');
      continue;
    }
    // "sources" / "tee sheets" / "health": which tee sheets the last check read, and which are failing since when
    if (/^(sources?|tee ?sheets?|providers?|health|sites?)\b|^(is|are) .*\b(down|working|broken)\b/.test(t) && !dates.length) {
      const read = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };
      await reply(statusText({ app: read(APP), health: read(HEALTH), tz: TZ, now: new Date(process.env.GOLF_NOW || Date.now()) }));
      continue;
    }
    if (/^courses?\b/.test(t) && !dates.length) { await reply(`Your usual courses (for days that don't name one): ${general()}.\nCourses I can read tee times for: ${courseNames().join(', ')}.`); continue; }
    if (/^report\b/.test(t)) { report = true; await reply('Posting the golf report in a few minutes.'); continue; }

    if (isStop) {
      const before = JSON.stringify(cfg.wants);
      // "stop Saturdays" / "stop weekends" with no span: every watched day that falls on one
      if (repeat && !repeat.scoped) dates = [...new Set(cfg.wants.map(w => w.date))].filter(d => repeat.days.has(dow(d)));
      if ((/\ball\b|everything|watch(es|ing)?$|^(stop|cancel|end|quit)$/.test(t)) && !named.length && !dates.length && !repeat) cfg.wants = [];
      else if (dates.length && named.length) cfg.wants = cfg.wants.flatMap(w => { if (!dates.includes(w.date)) return [w]; if (!w.courses) return [w]; const left = w.courses.filter(c => !named.some(n => n.toLowerCase() === shortName(c).toLowerCase())); return left.length ? [{ ...w, courses: left }] : []; });
      else if (dates.length) cfg.wants = cfg.wants.filter(w => !dates.includes(w.date));
      else if (named.length) {
        // a course with no day: take it off every watched day that names it, and off the usual list
        cfg.wants = cfg.wants.flatMap(w => { if (!w.courses) return [w]; const left = w.courses.filter(c => !named.some(n => n.toLowerCase() === shortName(c).toLowerCase())); return left.length ? [{ ...w, courses: left }] : []; });
        const n0 = courseList.length; courseList = courseList.filter(c => !named.some(n => shortName(c).toLowerCase() === n.toLowerCase()));
        if (courseList.length !== n0) changed = true;
      } else if (!repeat) { await reply('Stop which? e.g. "stop Sat", "stop Kennedy", "stop Kennedy Sat" or "stop all".'); continue; }
      const did = JSON.stringify(cfg.wants) !== before; changed = changed || did;
      await reply((did || changed ? 'Done. ' : 'Nothing matched that. ') + (cfg.wants.length ? fitLines('Still watching:\n', cfg.wants.map(w => '• ' + wantText(w))) : 'Not watching any days now.'));
      continue;
    }
    if (/^(remove|drop)\s+course\b|^(add|use)\s+course\b/.test(t) && named.length && !dates.length) {   // edit the usual list explicitly
      if (/^(add|use)/.test(t)) for (const c of named) { if (!courseList.some(k => shortName(k).toLowerCase() === c.toLowerCase())) courseList.push(c); }
      else courseList = courseList.filter(c => !named.some(n => shortName(c).toLowerCase() === n.toLowerCase()));
      changed = true; await reply(`Your usual courses: ${general()}.`); continue;
    }

    if (mentionsStop) { await reply('To cancel, say "stop all", "stop Sat", "stop Kennedy" or "stop Kennedy Sat". Nothing changed.'); continue; }
    if (!dates.length) {
      const bits = [named.length && 'at ' + named.join(', '), parseWindow(text) !== ALL_DAY && win(...parseWindow(text)), parsePlayers(text) && 'for ' + parsePlayers(text), cap && cap.max && 'up to ' + fmtMoney(cap.max)].filter(Boolean);
      if (repeat) { await reply(`No ${repeat.what} left ${repeat.span}, so nothing changed.`); continue; }
      await reply(bits.length ? `Which day? I got ${bits.join(' ')} – add a day, e.g. "${text} Saturday".` : `I didn't catch that. ${HELP}`);
      continue;
    }
    let [from, to] = parseWindow(plain);
    // "Sat under $40" with no time, for a day already watched: just the cap changes, the window stays
    const capOnly = cap && from === ALL_DAY[0] && to === ALL_DAY[1] && !parsePlayers(plain);
    // today's window already over (it's 1 PM and they said "Sat 7-11" on a Saturday): a weekday name means the next one;
    // "today" or a date can't be watched any more, so it isn't added (it could never alert)
    const now = localNow(TZ), notes = [];
    if (dates.includes(now.today) && overToday({ date: now.today, from, to }, TZ, now)) {
      const over = `${win(from, to)} today is already over (it's ${fmt(`${Math.floor(now.nowMin / 60)}:${String(now.nowMin % 60).padStart(2, '0')}`)})`;
      const saidDay = [...t.matchAll(WEEKDAY)].some(m => m[1].slice(0, 3) === DAYS[dow(now.today)].slice(0, 3));
      dates.splice(dates.indexOf(now.today), 1);
      if (repeat) notes.push(`${over[0].toUpperCase()}${over.slice(1)}, so today is skipped.`);
      else if (saidDay && !/\b(today|tonight)\b/.test(t)) {
        const next = addDays(now.today, 7);
        if (!dates.includes(next)) dates.push(next);
        notes.push(`${over[0].toUpperCase()}${over.slice(1)}, so that's next ${nice(next).split(',')[0]}.`);
      } else notes.push(`⚠ ${over}, so I didn't add it.`);
      dates.sort();
      if (!dates.length) { await reply(`${over}, so nothing changed. Name another day, e.g. "watch tomorrow ${win(from, to)}".`); continue; }
    }
    for (const date of dates) {
      const prev = cfg.wants.find(w => w.date === date && sameCourses(w.courses, named));
      const players = parsePlayers(plain) || prev?.players || 2;
      // a cap given now wins ("any price" clears it); none given keeps the day's earlier cap
      const maxPrice = cap ? cap.max || undefined : prev?.maxPrice;
      const [f, t2] = capOnly && prev ? [prev.from, prev.to] : [from, to];
      // same day + same courses = an update (new times/players replace the old ones)
      cfg.wants = cfg.wants.filter(w => !(w.date === date && sameCourses(w.courses, named)));
      cfg.wants.push({ date, from: f, to: t2, players, courses: named.length ? named : undefined, ...(maxPrice ? { maxPrice } : {}) });
    }
    cfg.wants.sort((a, b) => a.date.localeCompare(b.date) || a.from.localeCompare(b.from));
    changed = true;
    const got = cfg.wants.filter(w => dates.includes(w.date) && sameCourses(w.courses, named));
    const dark = got.filter(w => allDark(w, TZ));   // e.g. "twilight" or "6-8pm" in winter: daylight tee times end ~2:30 PM
    const unknown = named.filter(n => !(fs.existsSync(COURSES) ? JSON.parse(fs.readFileSync(COURSES, 'utf8')) : []).some(c => shortName(c).toLowerCase() === n.toLowerCase()));
    // many days with one window ("weekends this month") read as one line: the window once, then the days
    // (a day that kept its own party size from an earlier watch says so)
    const same = got.length > 2 && got.every(w => w.from === got[0].from && w.to === got[0].to && w.maxPrice === got[0].maxPrice), one = got.every(w => w.players === got[0].players);
    const watching = same ? `${got.length} days, ${win(got[0].from, got[0].to)}${one ? ` for ${got[0].players}` : ''}${capText(got[0].maxPrice)}${named.length ? ' – only ' + named.join(', ') : ''}: ${got.map(w => nice(w.date) + (one ? '' : ` (for ${w.players})`)).join(' · ')}` : got.map(wantText).join(' and ');
    if (same && dark.length) dark.splice(1);
    await reply(`Got it – watching ${watching}${named.length ? '' : ` at your usual courses (${general()})`}.` +
      (repeat && repeat.trimmed ? `\nThat's the first ${MAX_REPEAT} (each day is another tee-sheet read); the other ${repeat.trimmed} come after ${nice(dates.at(-1))}, so send it again closer to then.` : '') +
      dark.map(w => `\n⚠ ${nice(w.date)}: tee times only count from ${daylight(w.date, TZ).text} that day (sunrise to 2 hours before sunset), so ${win(w.from, w.to)} can't match. Send an earlier window to replace it, e.g. "watch ${nice(w.date).split(',')[0]} 10-1 for ${w.players}".`).join('') +
      notes.map(n => '\n' + n).join('') +
      (got.some(w => w.maxPrice) ? `\nOnly tee times at that price a player or less are sent; a course whose tee sheet shows no price still comes through, marked "price not listed".` : '') +
      (unknown.length ? `\n⚠ I haven't seen tee times for ${unknown.join(', ')} in my booking sources yet – I'll alert if they show up, but they may not be bookable online here.` : '') +
      `\nI check every 5 minutes, 5 AM–10 PM, and post here the moment something opens. Say "list" to see everything, "stop ${repeat && got.length > 1 ? repeat.what : nice(dates[0]).split(',')[0]}" to cancel.`);
  }
  fs.mkdirSync('state', { recursive: true });
  if (!TEXT) fs.writeFileSync(STATE, JSON.stringify(st));
  if (changed && gcal.ready) {
    const body = [...otherLines, ...courseList.map(c => 'COURSE: ' + c), ...cfg.wants.flatMap(wantLines), 'GOLF-WATCH'].join('\n');
    if (golfEv) await gcal.patch(golfEv.id, { description: body }); else await gcal.insert({ summary: 'Personal: golf watch', description: body, when: new Date(), popup: null });
    console.log('calendar golf watch updated'); process.exit(3);
  }
  if (changed) { fs.writeFileSync(WANTS, JSON.stringify(cfg, null, 2) + '\n'); console.log('wants.json changed'); process.exit(3); }
  if (report) process.exit(4);
  console.log(`${msgs.length} message(s), no change.`);
})().catch(e => { console.error(e); process.exit(1); });
