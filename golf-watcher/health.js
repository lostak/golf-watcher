// Tee-sheet health: which sources (GolfNow, Denver Golf, Foothills, a Chronogolf club, ...) the watcher couldn't read,
// since when, and the one Discord notice each outage gets.
//
// Before: a source that broke (GolfNow changing its page, a MemberSports login wall) just stopped producing alerts, and
// nobody knew until a tee time was missed. Only when EVERY source failed did a warning go out, and then on every
// 5-minute run. Now a source that fails 3 checks in a row and for 15+ minutes gets one "can't read X" message, and one
// "X is readable again" message when it comes back. One bad check (a slow page, a timeout) stays quiet.
// The state lives in state/health.json (committed with the rest of state/), so it carries from run to run.
'use strict';

const MIN_FAILS = 3, MIN_MINUTES = 15;
// the watcher pauses when nothing is watched (overnight, no wants): a streak that old restarts instead of counting on
const GAP_MINUTES = 120;

// prev: { [source]: { since, last, fails, reason, told } } (ISO times). ok: names read this run. failed: { name: reason }.
// Returns the new state, the outages to announce now (down) and the announced outages that just ended (back).
function track(prev, { ok = [], failed = {}, now = new Date() } = {}) {
  const at = now.toISOString(), state = {}, down = [], back = [];
  const mins = iso => (now - Date.parse(iso)) / 60000;
  for (const [source, rec] of Object.entries(prev || {})) {
    if (ok.includes(source)) { if (rec.told) back.push({ source, since: rec.since }); continue; }
    // not tried this run: keep it, unless it hasn't been tried for 2 days (a club taken out of the config)
    if (!(source in failed) && mins(rec.last) <= 2 * 24 * 60) state[source] = rec;
  }
  for (const [source, reason] of Object.entries(failed)) {
    const old = prev && prev[source];
    const fresh = !old || !(mins(old.last) <= GAP_MINUTES);
    const rec = fresh ? { since: at, last: at, fails: 1, reason, ...(old && old.told ? { told: old.told } : {}) }
      : { ...old, last: at, fails: old.fails + 1, reason };
    if (!rec.told && rec.fails >= MIN_FAILS && mins(rec.since) >= MIN_MINUTES) { rec.told = at; down.push({ source, ...rec }); }
    state[source] = rec;
  }
  return { state, down, back };
}

// "9:10 AM", or "Dec 11, 9:10 AM" when it wasn't today
function clock(iso, tz, now = new Date()) {
  const d = new Date(iso), day = x => x.toLocaleDateString('en-CA', { timeZone: tz });
  const t = d.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  return day(d) === day(now) ? t : d.toLocaleDateString('en-US', { timeZone: tz, month: 'short', day: 'numeric' }) + ', ' + t;
}
const join = list => list.length <= 2 ? list.join(' and ') : list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1];

// The Discord message for this run's changes, or null when there's nothing to say. reading: how many sources DID load.
function noticeText({ down = [], back = [], reading = 0, tz = 'America/Denver', now = new Date() }) {
  const parts = [];
  if (down.length) {
    const names = down.map(d => d.source), first = down.reduce((a, b) => (a.since < b.since ? a : b));
    const checks = Math.min(...down.map(d => d.fails));
    parts.push(`⚠️ *Golf watcher can't read ${join(names)}* (since ${clock(first.since, tz, now)}, ${checks}+ checks in a row). ` +
      `New tee times there won't alert until ${names.length > 1 ? 'they load' : 'it loads'} again – I'll post here when ${names.length > 1 ? 'they do' : 'it does'}. ` +
      (reading ? `Still reading ${reading} other tee sheet${reading > 1 ? 's' : ''}.` : 'Nothing else loaded either, so no alerts at all for now.') +
      '\n' + down.map(d => `_${d.source}: ${String(d.reason || 'unknown error').replace(/\s+/g, ' ').slice(0, 90)}_`).join('\n'));
  }
  if (back.length) {
    const names = back.map(b => b.source);
    parts.push(`✅ *${join(names)} ${names.length > 1 ? 'are' : 'is'} readable again* (out since ${clock(back[0].since, tz, now)}). ` +
      'Anything that opened there in the meantime alerts now if it is still open.');
  }
  return parts.length ? parts.join('\n') : null;
}

// For "list" (state/app.json): { GolfNow: since } for the sources that failed this run, so the reply can say how long
function downSince(state, names) {
  return Object.fromEntries(names.filter(n => state && state[n]).map(n => [n, state[n].since]));
}

// The Discord "sources" reply: every tee sheet the last check tried, the failing ones first with since when, how many
// checks in a row and why, then the ones reading fine. app: state/app.json (checked, read, errors). health: state/health.json.
function statusText({ app = {}, health = {}, tz = 'America/Denver', now = new Date() } = {}) {
  const checked = app.checked && !isNaN(Date.parse(app.checked)) ? app.checked : null;
  if (!checked) return 'No tee-sheet check has run yet. It runs every 5 minutes while a day is watched.';
  const m = Math.round((now - Date.parse(checked)) / 60000);
  const ago = m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 24 * 60 ? `${Math.round(m / 60)} h ago` : 'on ' + clock(checked, tz, now);
  const ok = Array.isArray(app.read) ? app.read : null, bad = app.errors || [];
  const head = `Tee sheets at the last check (${ago}): ` + (ok ? `${ok.length} of ${ok.length + bad.length} reading.` : bad.length ? `${bad.length} not reading.` : 'all reading.');
  const lines = bad.map(n => {
    const rec = health[n];
    if (!rec || isNaN(Date.parse(rec.since))) return `⚠️ ${n} – failed the last check`;
    const long = rec.fails > 1 ? ` – down since ${clock(rec.since, tz, now)}, ${rec.fails} checks in a row${rec.told ? '' : ' (no alert yet: a blip clears on its own)'}` : ' – failed the last check';
    return `⚠️ ${n}${long}` + (rec.reason ? `\n   ↳ ${String(rec.reason).replace(/\s+/g, ' ').slice(0, 90)}` : '');
  });
  if (ok && ok.length) lines.push(`✅ Reading: ${ok.join(', ')}`);
  if (bad.length) lines.push(`I post here once when a tee sheet stays down ${MIN_FAILS}+ checks (${MIN_MINUTES}+ min), and again when it's back.`);
  else if (m > 30) lines.push('No check for a while: that is normal when nothing is being watched.');
  return [head, ...lines].join('\n');
}

module.exports = { track, noticeText, downSince, statusText, clock, MIN_FAILS, MIN_MINUTES, GAP_MINUTES };
