// Golf tee-time watcher. Reads public tee sheets in a headless browser (never signs in, never books)
// and posts to Discord when a new tee time fits a window in wants.json.
//
// Sources:
//   - GolfNow area search: every course GolfNow lists within `radiusMiles` of `center` (most Denver-metro
//     public courses: Aurora, Arvada, Westminster, Thornton, Brighton, Commerce City, Lakewood, Littleton, ...).
//   - MemberSports: Denver Golf (City Park, Wellshire, Kennedy, Overland Park, Willis Case, Harvard Gulch,
//     Evergreen) and Foothills, which aren't on GolfNow.
const { chromium } = require('playwright');
const fs = require('fs');
const config = require('./config');
// wants.json is hand-edited too: a typo or a bad pattern stops here with a plain-English reason (`node config.js` checks it).
const cfg = (() => {
  let c; try { c = config.loadConfig(); } catch (e) { console.error(e.message); process.exit(1); }
  const problems = config.checkConfig(c);
  if (problems.length) { console.error('wants.json needs a fix:\n' + problems.map(p => '  • ' + p).join('\n')); process.exit(1); }
  return c;
})();
const STATE = 'state/seen.json';
const HEALTH = 'state/health.json';                                    // which tee sheets are failing, since when (health.js)
const health = require('./health');
const healthPrev = (() => { try { return JSON.parse(fs.readFileSync(HEALTH, 'utf8')); } catch { return {}; } })();
const DRY = process.argv.includes('--dry');
const DAILY = process.argv.includes('--daily');     // with --report: only post if today's report hasn't gone out yet
const REPORT = process.argv.includes('--report') || DAILY;   // daily report mode: no wants needed; posts a summary of open daylight tee times
const DEBUG = process.argv.includes('--debug') || process.env.DEBUG === '1';
const TZ = cfg.timezone || 'America/Denver';
const CENTER = cfg.center || { lat: 39.7294, lng: -104.8319 }; // Aurora, CO
const RADIUS = cfg.radiusMiles || 30;
let INCLUDE = cfg.courses ? new RegExp(cfg.courses, 'i') : null;     // which courses get read at all (general list + every want's own courses)
let GLOBAL = INCLUDE;                                                  // the general course list (calendar COURSE lines) for wants that name no course
const gcal = require('./gcal');                                        // Bradley's calendar is the source of truth when configured
const courseKey = c => String(c).replace(/\s*\(.*\)\s*$/, '').replace(/\b(golf|course|club|the)\b/gi, '').trim();
const courseRe = list => new RegExp(list.map(c => courseKey(c).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean).join('|'), 'i');
const EXCLUDE = cfg.exclude ? new RegExp(cfg.exclude, 'i') : null;   // optional: never these courses
const MAX_LINES = 12;

const MS_SITES = [ // MemberSports: page + the club/course ids its own booking call uses
  { page: 'https://app.membersports.com/tee-times/3629/20573/1/1/0', label: 'Denver Golf' },
  { page: 'https://app.membersports.com/tee-times/3697/4758/0/3/0', label: 'Foothills' },
  { page: 'https://app.membersports.com/tee-times/3748/4817/0/0/0', label: 'CommonGround' },
  { page: 'https://app.membersports.com/tee-times/3663/4714/0/0/0', label: 'Coal Creek' },
  ...(cfg.memberSports || []),
];
// Chronogolf (Lightspeed) clubs: South Suburban district, Arvada, Riverdale, Lakewood. Slugs are the club page URLs.
const CHRONO = cfg.chronogolf || ['south-suburban-golf-club', 'lone-tree-golf-club-hotel', 'littleton-golf-tennis-club', 'family-sports-golf-course',
  'west-woods-golf-club', 'lake-arbor-golf-club', 'lake-arbor-golf-course', 'riverdale-dunes-knolls', 'fox-hollow-golf-club--2', 'the-homestead-golf-club-at-fox-hollow'];
// "south-suburban-golf-club" → "South Suburban Golf Club": how a club is named in outage notices and "couldn't read"
const chronoName = slug => slug.replace(/-+\d+$/, '').split('-').filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
// ForeUP booking pages (none by default: ForeUP needs a booking-class pick before it shows times)
const FOREUP = cfg.foreup || [];
const MIN_HOLES = cfg.minHoles || 18;

const nowMinDenver = () => { const [h, m] = new Date().toLocaleTimeString('en-GB', { timeZone: TZ, hour12: false }).split(':').map(Number); return (h % 24) * 60 + m; };
const normCourse = n => n.replace(/\(([^)]*\/[^)]*)\)/, (_, inner) => '(' + inner.split('/').map(x => x.trim()).sort().join(' / ') + ')');
function dedupeTimes(list, today, nowMin, lead = 20) {
  const best = {};
  for (const f0 of list) {
    if (f0.date < today || (f0.date === today && f0.min < nowMin + lead)) continue;
    const f = { ...f0, course: normCourse(f0.course) }; f.key = `${f.date}|${f.course}|${f.min}`;
    if (!best[f.key] || (f.spots || 0) > (best[f.key].spots || 0)) best[f.key] = f;
  }
  return Object.values(best);
}
// the alert: one line per course per day ("Kennedy (Babe Lind / West): 2:30, 2:40, 3:10 PM · $25–51 · book"), newest days first in time order
function alertText(matches, niceDate, fmt) {
  const groups = {};
  for (const m of matches) (groups[m.date + '|' + m.course] ||= []).push(m);
  const rows = Object.values(groups).sort((a, b) => a[0].date.localeCompare(b[0].date) || a[0].min - b[0].min);
  const short = c => c.replace(/ Golf (Course|Club)( - Colorado)?| \(Colorado\)/g, '');
  let msg = `🚨 *TEE TIME OPEN – BOOK NOW*`, day = '';
  for (const g of rows.slice(0, 10)) {
    if (g[0].date !== day) { day = g[0].date; msg += `\n*${niceDate(day)}*`; }
    const times = g.sort((a, b) => a.min - b.min).map(m => fmt(m.min));
    const prices = g.map(m => m.price).filter(p => p != null), lo = Math.min(...prices), hi = Math.max(...prices);
    // a capped watch let these through without a price: say so, so a $90 surprise isn't taken for "under $50"
    const unpriced = g.filter(m => m.noPrice).length;
    msg += `\n• ${short(g[0].course)}: ${times.slice(0, 6).join(', ')}${times.length > 6 ? ` +${times.length - 6} more` : ''}` +
      `${prices.length ? ` · $${lo}${hi > lo ? '–' + hi : ''}` : ''}${unpriced ? (prices.length ? ' · some prices not listed' : ' · price not listed') : ''} · [book](<${g[0].link}>)`;
  }
  if (rows.length > 10) msg += `\n…and ${rows.length - 10} more course-days (see the Golf tab in My Life).`;
  return msg + `\nSay "stop all" or "stop ${niceDate(rows[0][0].date).split(',')[0]}" here to stop these alerts.`;
}
const todayDenver = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const hm = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
const fmt = m => { const h = Math.floor(m / 60), mm = String(m % 60).padStart(2, '0'); return `${((h + 11) % 12) + 1}:${mm} ${h < 12 ? 'AM' : 'PM'}`; };
const niceDate = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const gnDate = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric', timeZone: 'UTC' }).replace(',', '').replace(/ /g, '+');
const log = (...a) => console.log(...a);
const dbg = (...a) => { if (DEBUG) console.log('  [debug]', ...a); };
const wanted = name => (!INCLUDE || INCLUDE.test(name)) && !(EXCLUDE && EXCLUDE.test(name));

// sunrise/sunset (minutes after local midnight) lives in config.js, which also uses it to flag a want that's all after dark
const sun = d => config.sun(d, TZ);

function windowsFor(date) {
  const { rise, set } = sun(date);
  const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A want that names courses ("… at Kennedy") matches ONLY those courses; a want with none uses the general course list.
  return cfg.wants.filter(w => w.date === date).map(w => ({
    from: Math.max(hm(w.from), rise), to: Math.min(hm(w.to), set - 120), players: w.players, maxPrice: w.maxPrice,
    courses: w.courses && w.courses.length ? courseRe(w.courses) : GLOBAL }));
}
// The watch windows a tee time fits: day, daylight-trimmed window, open spots, the watch's courses and its price cap
// (a time whose tee sheet lists no price fits a capped watch, marked noPrice by markPrice).
const fitsWindow = (f, w) => f.min >= w.from && f.min <= w.to && f.spots >= w.players && (!w.courses || w.courses.test(f.course)) && config.priceFits(f.price, w.maxPrice);
const fitting = f => windowsFor(f.date).filter(w => fitsWindow(f, w));
// noPrice: every watch it fits has a cap and the tee sheet showed no price (an uncapped watch it also fits doesn't care)
const markPrice = (f, ws) => ws.every(w => config.priceUnknown(f.price, w.maxPrice)) ? { ...f, noPrice: true } : f;

// ---------- MemberSports (Denver Golf, Foothills) ----------
async function readMemberSports(browser, site, dates) {
  const found = [], p = await browser.newPage();
  let req; p.on('request', r => { if (/onlineBookingTeeTimes/.test(r.url())) req = r; });
  await p.goto(site.page, { waitUntil: 'networkidle', timeout: 60000 });
  for (let i = 0; i < 10 && !req; i++) await p.waitForTimeout(1000);
  if (!req) throw new Error('no booking request seen for ' + site.page);
  const h = req.headers(); delete h['content-length'];
  const base = JSON.parse(req.postData());
  for (const date of dates) {
    const text = await p.evaluate(async ({ h, body }) => (await fetch('https://api.membersports.com/api/v1/golfclubs/onlineBookingTeeTimes',
      { method: 'POST', headers: h, body: JSON.stringify(body) })).text(), { h, body: { ...base, date } });
    const slots = JSON.parse(text);
    dbg(`${site.label} ${date}: ${slots.length} slots`);
    for (const slot of slots) for (const it of slot.items || []) {
      if (it.bookingNotAllowed || it.hide) continue;
      if (!wanted(it.name)) continue;
      const spots = 4 - it.playerCount;
      found.push({ date, min: slot.teeTime, course: it.name, spots, price: it.price, link: site.page, key: `${date}|${it.name}|${slot.teeTime}` });
    }
  }
  await p.close(); return found;
}

// ---------- GolfNow: every course within the radius ----------
// Aurora's five city courses (plus Heather Ridge): GolfNow's area search leaves them out, so they're added by facility id
// (the same ids TeeOff uses). GolfNow only gets part of Aurora's tee sheet, so some open times won't show.
const GN_EXTRA = [
  [17876, 'Springhill Golf Course', 'springhill-golf-course'],
  [17877, 'Saddle Rock Golf Course', 'saddle-rock-golf-course'],
  [17878, 'Aurora Hills Golf Course', 'aurora-hills-golf-course'],
  [17879, 'Murphy Creek Golf Course', 'murphy-creek-golf-course'],
  [17880, 'Meadow Hills Golf Course', 'meadow-hills-golf-course'],
  [9459, 'Heather Ridge Golf Course', 'heather-ridge-golf-course'], // sometimes missing from the area search
].map(([id, name, s]) => ({ id, name, slug: `${id}-${s}` }));
// 1) the area-search page's own "courses-near-me" call gives the list of facilities (id, name, location);
// 2) a facility page's own "tee-time-results" call gives the request template, replayed per facility and date.
function walk(x, fn, depth = 0) { if (!x || typeof x !== 'object' || depth > 6) return; fn(x); for (const v of Object.values(x)) walk(v, fn, depth + 1); }
function gnMinutes(t) {
  const iso = t.time && (t.time.time || t.time.iso || t.time.dateTime || (typeof t.time === 'string' ? t.time : null));
  if (iso && /T\d\d:\d\d/.test(iso)) { const [, hh, mm] = iso.match(/T(\d\d):(\d\d)/); return +hh * 60 + +mm; }
  const f = (t.time && (t.time.formatted || t.time.formattedTime)) || t.formattedTime, mer = (t.time && t.time.formattedTimeMeridian) || t.formattedTimeMeridian;
  if (!f) return null;
  const [hh, mm] = String(f).split(':').map(Number);
  return ((mer === 'PM' && hh !== 12) ? hh + 12 : (mer === 'AM' && hh === 12) ? 0 : hh) * 60 + mm;
}
const miles = (a, b) => { const r = Math.PI / 180, dl = (b.lng - a.lng) * r * Math.cos((a.lat + b.lat) / 2 * r), dp = (b.lat - a.lat) * r; return 3959 * Math.sqrt(dl * dl + dp * dp); };
async function capture(p, url, re, waitMs = 25000) {
  let req; const seen = new Set();
  const onReq = r => { if (re.test(r.url())) req = r; if (DEBUG && /golfnow\.com\/api/i.test(r.url())) seen.add(r.method() + ' ' + r.url()); };
  p.on('request', onReq);
  await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  for (let i = 0; i < waitMs / 500 && !req; i++) await p.waitForTimeout(500);
  p.off('request', onReq);
  if (!req) { dbg('api calls seen:', [...seen]); return null; }
  const h = req.headers(); delete h['content-length'];
  return { url: req.url(), method: req.method(), headers: h, body: req.postData() ? JSON.parse(req.postData()) : null };
}
async function replay(p, tpl, body) {
  const text = await p.evaluate(async ({ u, m, h, body }) => (await fetch(u, { method: m, headers: h, body: body == null ? undefined : JSON.stringify(body) })).text(),
    { u: tpl.url, m: tpl.method, h: tpl.headers, body });
  try { return JSON.parse(text); } catch (e) { throw new Error('non-JSON from ' + tpl.url + ': ' + text.slice(0, 60)); }
}
async function readGolfNow(browser, dates, playersByDate) {
  const found = [], p = await browser.newPage();
  const first = dates[0];
  // 1) facilities near the center
  const area = `https://www.golfnow.com/tee-times/search#facilitytype=GolfCourse&date=${gnDate(first)}&longitude=${CENTER.lng}&latitude=${CENTER.lat}&radius=${RADIUS}&players=${playersByDate[first]}&sortby=Facilities.Distance.0`;
  const near = await capture(p, area, /courses-near-me|tee-time-results|tee-time-search-results/i);
  if (!near) throw new Error('no course-search call seen on the GolfNow area page');
  dbg('near-me call:', near.method, near.url, 'body keys:', near.body ? Object.keys(near.body).join(',') : '(none)');
  let nb = near.body;
  if (nb) { const setk = (name, v) => { const k = Object.keys(nb).find(x => x.toLowerCase() === name); if (k) nb[k] = v; };
    setk('latitude', CENTER.lat); setk('longitude', CENTER.lng); setk('radius', RADIUS); setk('pagesize', 500); setk('pagenumber', 0); setk('teetimecount', 1); }
  const nj = await replay(p, near, nb);
  if (DEBUG) dbg('near-me response:', JSON.stringify(nj).slice(0, 1500));
  const facs = new Map();
  walk(nj, o => {
    const id = o.facilityId || (o.facility && o.facility.id) || (typeof o.id === 'number' && (o.name || o.facilityName) ? o.id : null);
    const name = o.name || o.facilityName || (o.facility && o.facility.name);
    const lat = o.latitude || (o.address && o.address.latitude) || (o.facility && o.facility.latitude), lng = o.longitude || (o.address && o.address.longitude) || (o.facility && o.facility.longitude);
    if (id && name && typeof name === 'string' && !facs.has(id)) facs.set(id, { id, name, slug: o.seoFriendlyName || (o.facility && o.facility.seoFriendlyName) || id, lat, lng });
  });
  // Aurora's city courses don't come back from the area search, so add them by facility id.
  for (const f of GN_EXTRA) if (![...facs.values()].some(x => x.id === f.id)) facs.set(f.id, f);
  let list = [...facs.values()].filter(f => wanted(f.name));
  if (list.some(f => f.lat && f.lng)) list = list.filter(f => !(f.lat && f.lng) || miles(CENTER, f) <= RADIUS + 1);
  log(`GolfNow: ${list.length} courses within ${RADIUS} mi: ${list.map(f => f.name).sort().join(', ') || '(none)'}`);
  if (!list.length) { await p.close(); return found; }
  // 2) the tee-sheet call template, captured from one facility page
  const tplFac = list[0];
  const tpl = await capture(p, `https://www.golfnow.com/tee-times/facility/${tplFac.slug}/search#date=${gnDate(first)}&players=${playersByDate[first]}`, /tee-time-results|tee-time-search-results/i);
  if (!tpl || !tpl.body) throw new Error('no tee-sheet call seen on a GolfNow facility page');
  dbg('tee-sheet call:', tpl.method, tpl.url, 'body:', JSON.stringify(tpl.body).slice(0, 600));
  const idKey = Object.keys(tpl.body).find(k => /facilityid/i.test(k)) || 'FacilityId';
  const dateKey = Object.keys(tpl.body).find(k => /^date$/i.test(k)) || 'Date';
  const playersKey = Object.keys(tpl.body).find(k => /^players$/i.test(k));
  let firstDump = true, tried = 0, failedReq = 0, lastErr = '';
  for (const date of dates) for (const f of list) {
    const body = { ...tpl.body, [idKey]: f.id, [dateKey]: gnDate(date).replace(/\+/g, ' ') };
    for (const [k, v] of [['pagesize', 200], ['pagenumber', 0], ['teetimecount', 200]]) { const kk = Object.keys(body).find(x => x.toLowerCase() === k); if (kk) body[kk] = v; }
    if (playersKey) body[playersKey] = typeof tpl.body[playersKey] === 'number' ? playersByDate[date] : String(playersByDate[date]);
    if ('TimeMin' in body) body.TimeMin = 10; if ('TimeMax' in body) body.TimeMax = 42;
    tried++;
    let j; try { j = await replay(p, tpl, body); } catch (e) { dbg(f.name, e.message); failedReq++; lastErr = e.message; continue; }
    if (DEBUG && firstDump) { dbg('tee-sheet response sample:', JSON.stringify(j).slice(0, 1200)); firstDump = false; }
    const tts = (j.ttResults && j.ttResults.teeTimes) || j.teeTimes || [];
    dbg(`${f.name} ${date}: ${tts.length} tee times`);
    for (const t of tts) {
      const min = gnMinutes(t); if (min == null) continue;
      const rate = t.displayRate != null ? t.displayRate : (t.minTeeTimeRate && t.minTeeTimeRate.value);
      const price = typeof rate === 'object' && rate ? rate.value : rate;
      const link = `https://www.golfnow.com/tee-times/facility/${f.slug}/search#date=${gnDate(date)}&players=${playersByDate[date]}`;
      found.push({ date, min, course: f.name, spots: playersByDate[date], price: typeof price === 'number' ? price : undefined, link, key: `${date}|${f.name}|${min}` });
    }
  }
  await p.close();
  // every course's tee-sheet request failed (a GolfNow change, a block): that's GolfNow being down, not "nothing open"
  if (tried && failedReq === tried) throw new Error(`all ${tried} tee-sheet requests failed (${lastErr.slice(0, 60)})`);
  return found;
}

// ---------- Chronogolf (Lightspeed) ----------
const denverMinutes = iso => { const d = new Date(iso); const [h, m] = d.toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', timeZone: TZ }).split(':').map(Number); return (h % 24) * 60 + m; };
async function readChronogolf(browser, slug, dates) {
  const found = [], p = await browser.newPage();
  const tpl = await capture(p, `https://www.chronogolf.com/club/${slug}?date=${dates[0]}`, /marketplace\/v2\/(clubs\/\d+\/)?teetimes\?/i, 12000);
  if (!tpl) { const ok = !/page not found|404/i.test(await p.title()); await p.close(); throw new Error(ok ? 'no tee sheet shown (online booking closed for now?) – slug may be wrong' : 'club page not found – slug may be wrong'); }
  const club = (await p.title()).replace(/\s*[|–-]\s*Chronogolf.*$/i, '').trim() || slug;
  for (const date of dates) {
    const u = tpl.url.replace(/start_date=\d{4}-\d{2}-\d{2}/, 'start_date=' + date);
    const j = await replay(p, { ...tpl, url: u }, null);
    const tts = j.teetimes || [];
    dbg(`${club} ${date}: ${tts.length} tee times`);
    for (const t of tts) {
      const cname = (t.course && t.course.name) || '';
      const holes = t.course && t.course.holes;
      if (holes && holes < MIN_HOLES) continue;
      const name = /\b(course|club)\b/i.test(cname) && cname.length > 8 && !/^\s*(front|back)?\s*\d+\s*hole/i.test(cname) ? cname : `${club}${cname ? ' – ' + cname : ''}`;
      if (!wanted(name)) continue;
      const min = t.starts_at ? denverMinutes(t.starts_at) : (t.start_time ? hm(t.start_time) : null); if (min == null) continue;
      const spots = t.max_player_size || 4, price = t.default_price && t.default_price.green_fee;
      found.push({ date, min, course: name, spots, price: typeof price === 'number' ? price : undefined, link: `https://www.chronogolf.com/club/${slug}?date=${date}`, key: `${date}|${name}|${min}` });
    }
  }
  await p.close(); return found;
}

// ---------- ForeUP ----------
async function readForeUp(browser, site, dates) {
  const found = [], p = await browser.newPage();
  const tpl = await capture(p, site.page, /api\/booking\/times\?/i, 20000);
  if (!tpl) { await p.close(); throw new Error('no tee-sheet call on ' + site.page); }
  for (const date of dates) {
    const [y, mo, d] = date.split('-');
    const u = tpl.url.replace(/date=\d{2}-\d{2}-\d{4}/, `date=${mo}-${d}-${y}`).replace(/players=\d/, 'players=0');
    const j = await replay(p, { ...tpl, url: u }, null);
    const tts = Array.isArray(j) ? j : [];
    dbg(`${site.label} ${date}: ${tts.length} tee times`);
    for (const t of tts) {
      const m = String(t.time || '').match(/(\d{2}):(\d{2})$/); if (!m) continue;
      if (t.holes && +t.holes < MIN_HOLES) continue;
      const name = site.label + (t.course_name && !new RegExp(site.label, 'i').test(t.course_name) ? ' – ' + t.course_name : '');
      if (!wanted(name)) continue;
      const min = +m[1] * 60 + +m[2], spots = +t.available_spots || 4, price = +t.green_fee;
      found.push({ date, min, course: name, spots, price: isNaN(price) ? undefined : price, link: site.page, key: `${date}|${name}|${min}` });
    }
  }
  await p.close(); return found;
}

// Post to Discord (DISCORD_WEBHOOK_URL). *bold* becomes Discord **bold**.
async function notify(text) {
  const discord = process.env.DISCORD_WEBHOOK_URL;
  if (!discord) throw new Error('DISCORD_WEBHOOK_URL not set');
  const post = async (url, body, name) => { if (!url) return; const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); if (!r.ok) throw new Error(name + ' post failed ' + r.status); };
  await post(discord, { content: text.replace(/\*([^*\n]+)\*/g, '**$1**').slice(0, 1990) }, 'Discord');
}

async function launch() {
  try { return await chromium.launch({ channel: 'chrome' }); }   // GitHub runners ship Google Chrome: no download needed
  catch (e) { dbg('system Chrome not available (' + e.message.split('\n')[0] + '), using Playwright Chromium'); return chromium.launch(); }
}

(async () => {
  const today = todayDenver();
  // Source of truth: the silent "Personal: golf watch" calendar event (COURSE:/WANT: lines) that the app, Pocket and Discord write.
  // wants.json's "wants" list is only the fallback when the calendar isn't configured.
  let golfEv = null;
  // the Tee Watch app edits wants.json directly. A broken want (11:00-09:00, 5 players, 2026-02-30, an unreadable calendar
  // WANT line, a window that's all after dark) is skipped with the reason logged, instead of quietly never matching.
  // gate.js uses the same config.upcoming(), so a day only counts as "wanted" if this run would really watch it.
  let calendarText = null;
  if (gcal.ready) {
    try {
      golfEv = await gcal.findByTitle('Personal: golf watch', 'golf watch');
      if (golfEv) {
        calendarText = golfEv.description || '';
        const courses = [...calendarText.matchAll(/^\s*COURSE:\s*(.+?)\s*$/gm)].map(m => m[1]);
        if (courses.length) INCLUDE = GLOBAL = courseRe(courses);
        log(`Calendar golf watch: ${config.calendarWants(calendarText).wants.length} want(s), ${courses.length ? courses.length + ' course(s): ' + courses.join(', ') : 'all courses'}`);
      } else log('Calendar: no "Personal: golf watch" event yet.');
    } catch (e) { log('Calendar read failed (' + e.message.slice(0, 120) + '); using wants.json'); }
  }
  const up = config.upcoming({ fileWants: cfg.wants, calendarText, tz: TZ, today, nowMin: nowMinDenver() });
  for (const p of up.problems) log('Skipping ' + p);
  cfg.wants = up.wants;
  const wants = up.wants;
  // read every course any want needs: the general list plus each want's own courses
  if (GLOBAL) { const own = wants.filter(w => w.courses && w.courses.length).flatMap(w => w.courses); if (own.length) INCLUDE = new RegExp(GLOBAL.source + '|' + courseRe(own).source, 'i'); }
  if (wants.some(w => !(w.courses && w.courses.length)) === false && wants.length && !GLOBAL) INCLUDE = courseRe(wants.flatMap(w => w.courses));
  // state/app.json: what the Tee Watch app shows (public: wants, open tee times that fit them, the daily report, last check)
  const APP = 'state/app.json';
  const appState = (() => { try { return JSON.parse(fs.readFileSync(APP, 'utf8')); } catch { return {}; } })();
  const saveApp = extra => { fs.mkdirSync('state', { recursive: true }); fs.writeFileSync(APP, JSON.stringify({ ...appState, ...extra,
    wants: wants.map(({ date, from, to, players, courses, maxPrice, source }) => ({ date, from, to, players, courses: courses || undefined, maxPrice: maxPrice || undefined, source })),
    courseFilter: INCLUDE ? INCLUDE.source : null, center: CENTER, radiusMiles: RADIUS, updated: new Date().toISOString() }, null, 1)); };
  if (DAILY) { try { if (JSON.parse(fs.readFileSync('state/report.json', 'utf8')).date === today) { log('Daily report already posted today.'); return; } } catch {} }
  if (!wants.length && !REPORT) { log('No upcoming wants.'); if (!DRY) saveApp({ found: [] }); return; }
  const addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  // report mode looks at today, tomorrow and the coming weekend; watch mode at the wanted days
  const reportDates = [...new Set([today, addDays(today, 1), ...[1, 2, 3, 4, 5, 6, 7].map(n => addDays(today, n)).filter(d => [0, 6].includes(new Date(d + 'T12:00:00Z').getUTCDay()))])].sort();
  const dates = REPORT ? reportDates : [...new Set(wants.map(w => w.date))].sort();
  const playersByDate = Object.fromEntries(dates.map(d => [d, REPORT ? 2 : Math.max(...wants.filter(w => w.date === d).map(w => w.players))]));
  const seen = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
  for (const k of Object.keys(seen)) if (k.slice(0, 10) < today) delete seen[k];
  const browser = await launch();
  let all = [];
  // every source either loads (okSources) or fails with a reason (errors, "Name: reason"); health.js turns a failure that
  // lasts into one Discord notice. A Chronogolf club that shows no tee sheet at all (booking closed, slug wrong) is neither.
  const errors = [], okSources = [];
  const read = async (name, fn, quiet) => {
    try { all = all.concat(await fn()); okSources.push(name); }
    catch (e) { dbg(`${name}: ${e.message.slice(0, 100)}`); if (!(quiet && quiet.test(e.message))) errors.push(`${name}: ${e.message.slice(0, 100)}`); }
  };
  await read('GolfNow', () => readGolfNow(browser, dates, playersByDate));
  for (const s of MS_SITES) await read(s.label, () => readMemberSports(browser, s, dates));
  for (const slug of CHRONO) await read(chronoName(slug), () => readChronogolf(browser, slug, dates), /slug may be wrong/);
  log(`Chronogolf: ${CHRONO.filter(s => okSources.includes(chronoName(s))).length}/${CHRONO.length} clubs read`);
  for (const s of FOREUP) await read(s.label, () => readForeUp(browser, s, dates));
  await browser.close();
  // one row per real tee time: "Kennedy (Babe Lind / West)" and "Kennedy (West / Babe Lind)" are the same start (keep the most spots),
  // and nothing that has already teed off – today needs at least 20 minutes to get there (Nov 19: alerts listed 10:20 AM at 1:19 PM)
  all = dedupeTimes(all.filter(f => wanted(f.course)), today, nowMinDenver());

  if (REPORT) {
    // Daily report: per day, the earliest daylight tee time at each course (2+ spots), sorted by time.
    const daylight = all.filter(f => { const { rise, set } = sun(f.date); return f.min >= rise && f.min <= set - 120 && f.spots >= 2; });
    let msg = `⛳ *Golf daily report – ${niceDate(today)}*`;
    for (const d of dates) {
      const byCourse = {};
      for (const f of daylight.filter(f => f.date === d)) if (!byCourse[f.course] || f.min < byCourse[f.course].min) byCourse[f.course] = f;
      const list = Object.values(byCourse).sort((a, b) => a.min - b.min);
      const label = d === today ? 'Today' : d === addDays(today, 1) ? 'Tomorrow' : niceDate(d);
      if (!list.length) { msg += `\n*${label}:* no daylight times (${d < addDays(today, 7) ? 'closed or not released yet' : 'not released yet'})`; continue; }
      msg += `\n*${label}:* ${list.length} course(s) – ` + list.slice(0, 8).map(f => `${f.course.replace(/ Golf (Course|Club)( - Colorado)?| \(Colorado\)/g, '')} ${fmt(f.min)}${f.price != null ? ' $' + f.price : ''}`).join(', ') + (list.length > 8 ? `, +${list.length - 8} more` : '');
    }
    msg += `\nTo watch a day, post in this channel: "watch Sat 7-11 for 4" or "watch Sat 7-11 for 4 at Murphy Creek, Meadow Hills".`;
    if (errors.length) msg += `\n(couldn't read: ${errors.map(e => e.split(':')[0]).join(', ')})`;
    log(msg);
    if (!DRY) await notify(msg);
    fs.mkdirSync('state', { recursive: true });
    fs.writeFileSync('state/report.json', JSON.stringify({ date: today, at: new Date().toISOString() }));
    const rep = {}; for (const d of dates) { const byCourse = {}; for (const f of daylight.filter(f => f.date === d)) if (!byCourse[f.course] || f.min < byCourse[f.course].min) byCourse[f.course] = f;
      rep[d] = Object.values(byCourse).sort((a, b) => a.min - b.min).slice(0, 25).map(({ min, course, spots, price, link }) => ({ min, course, spots, price, link })); }
    if (!DRY) saveApp({ report: { date: today, days: rep } });
    if (all.length) fs.writeFileSync('state/courses.json', JSON.stringify([...new Set(all.map(f => f.course))].sort(), null, 1));
    return;
  }

  const failed = Object.fromEntries(errors.map(e => [e.split(':')[0], e.slice(e.indexOf(':') + 1).trim()]));
  const h = health.track(healthPrev, { ok: okSources, failed });
  // a tee time over a watch's price cap is left out like one outside its window (and isn't remembered as seen, so it
  // still alerts if the cap is raised or the course drops its price)
  const fits = all.map(f => { const ws = fitting(f); return ws.length ? markPrice(f, ws) : null; }).filter(Boolean)
    .sort((a, b) => a.date.localeCompare(b.date) || a.min - b.min);
  const matches = fits.filter(f => !seen[f.key]);
  const overCap = all.filter(f => !fitting(f).length && windowsFor(f.date).some(w => fitsWindow(f, { ...w, maxPrice: undefined }))).length;
  if (!DRY) saveApp({ checked: new Date().toISOString(), found: fits.slice(0, 120).map(({ date, min, course, spots, price, link, key, noPrice }) => ({ date, min, course, spots, price, link, key, ...(noPrice ? { noPrice } : {}) })),
    errors: errors.map(e => e.split(':')[0]), read: okSources, down: health.downSince(h.state, Object.keys(failed)) });
  log(`read ${all.length} tee times; ${matches.length} new match(es)${overCap ? `; ${overCap} over a price cap` : ''}; errors: ${errors.join('; ') || 'none'}`);
  for (const m of matches) log(`  ${m.date} ${fmt(m.min)} ${m.course} ${m.spots} spots${m.price != null ? ' $' + m.price : m.noPrice ? ' (price not listed)' : ''}`);

  if (matches.length && !DRY) {
    const top = matches[0];
    await notify(alertText(matches, niceDate, fmt));
    for (const m of matches) seen[m.key] = Date.now();
    if (golfEv) {                                                      // alert events + FOUND lines, so the app's Golf tab and the morning brief see them
      try {
        // ONE alert event per batch (was up to 5); the earliest time leads, the rest are listed
        const cost = x => x.price != null ? ' – $' + x.price : x.noPrice ? ' – price not listed' : '';
        const m = top, rest = matches.slice(1, 8).map(x => `${niceDate(x.date)} ${fmt(x.min)} – ${x.course} – ${x.spots} spots${cost(x)}`);
        await gcal.insert({ summary: `Personal: tee time open – ${m.course} ${niceDate(m.date)} ${fmt(m.min)}${matches.length > 1 ? ` (+${matches.length - 1} more)` : ''}`, when: gcal.nextQuarter(),
          description: `Book here: ${m.link}\n${m.course}\n${niceDate(m.date)} ${fmt(m.min)} – ${m.spots} open spots${cost(m)}${rest.length ? '\nAlso open:\n' + rest.join('\n') : ''}\nTee times go fast – book directly on the course's site, then tap 'I booked it' in the Golf tab of My Life.` });
      } catch (e) { log('Calendar alert events failed: ' + e.message.slice(0, 120)); }
    }
  }
  if (golfEv && !DRY) {                                                // housekeeping on the golf watch event: FOUND lines, LAST CHECKED, drop past days
    try {
      // re-read it now: this run took minutes, and the apps, Discord commands or Claude may have changed it meanwhile.
      // Only FOUND / LAST CHECKED / past-day lines are this watcher's to change; everything else is kept as it is NOW.
      const live = await gcal.get(golfEv.id).catch(() => null);
      const d = (live && typeof live.description === 'string' ? live.description : golfEv.description) || '';
      const foundOld = [...d.matchAll(/^\s*FOUND:.*$/gm)].map(m => m[0].trim()).filter(l => (l.match(/\d{4}-\d{2}-\d{2}/) || [''])[0] >= today);
      const foundNew = matches.map(m => `FOUND: ${m.date} ${m.course} ${fmt(m.min)} ${m.spots} players${m.price != null ? ' $' + m.price : m.noPrice ? ' (price not listed)' : ''} ${m.link}`);
      // WANT lines and their MAX PRICE lines for days still ahead (past ones are dropped together)
      const wantLines = [...d.matchAll(/^\s*(?:WANT|MAX PRICE):.*$/gim)].map(m => m[0].trim()).filter(l => (l.match(/\d{4}-\d{2}-\d{2}/) || [''])[0] >= today);
      const keep = d.split('\n').filter(l => !/^\s*(FOUND:|WANT:|MAX PRICE:|LAST CHECKED:|GOLF-WATCH)/i.test(l));
      const next = [...keep, ...wantLines, ...foundOld, ...foundNew, `LAST CHECKED: ${gcal.nowLocal()}`, 'GOLF-WATCH'].join('\n');
      if (next !== d) await gcal.patch(golfEv.id, { description: next });
    } catch (e) { log('Calendar housekeeping failed: ' + e.message.slice(0, 120)); }
  }
  // a tee sheet that stays unreadable gets one notice (and one when it's back), not silence and not a warning every run
  if (!DRY) {
    const note = health.noticeText({ ...h, reading: okSources.length, tz: TZ });
    if (note) {
      log(note);
      // not sent: say it again next run instead of believing it went out
      try { await notify(note); }
      catch (e) {
        log('Outage notice failed: ' + e.message.slice(0, 120));
        for (const d of h.down) delete h.state[d.source].told;
        for (const b of h.back) h.state[b.source] = healthPrev[b.source];   // still announced: the "back" notice goes out next run
      }
    }
    fs.mkdirSync('state', { recursive: true });
    fs.writeFileSync(HEALTH, JSON.stringify(h.state, null, 1));
  }
  fs.mkdirSync('state', { recursive: true });
  fs.writeFileSync(STATE, JSON.stringify(seen, null, 1));
  if (all.length) fs.writeFileSync('state/courses.json', JSON.stringify([...new Set(all.map(f => f.course))].sort(), null, 1));   // course names, for the Discord command parser
})().catch(e => { console.error(e); process.exit(1); });
