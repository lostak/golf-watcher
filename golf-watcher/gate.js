// Prints the number of upcoming days the watcher will really watch (calendar + wants.json, which the Tee Watch app edits).
// Used by the workflow gate (golf-watch.yml, tick.yml): 0 means "nothing to do, don't start a browser".
// It uses the same config.upcoming() as watch.js, so a broken want (11:00-09:00, 5 players, an unreadable calendar WANT
// line, a window that's all after dark, today's window once it's over) no longer counts as a day to watch. Why each one was left out goes to stderr.
// A wants.json that watch.js would refuse (JSON typo, bad pattern) exits 1 with the reason, same as watch.js.
'use strict';
const config = require('./config');

async function main() {
  let cfg;
  try { cfg = config.loadConfig(); } catch (e) { console.error(e.message); return 1; }
  const bad = config.checkConfig(cfg);
  if (bad.length) { console.error('wants.json needs a fix:\n' + bad.map(p => '  • ' + p).join('\n')); return 1; }
  const tz = cfg.timezone || 'America/Denver';
  const { today, nowMin } = config.localNow(tz);
  let calendarText = null;
  const gcal = require('./gcal');
  if (gcal.ready) {
    try { const ev = await gcal.findByTitle('Personal: golf watch', 'golf watch'); calendarText = ev ? ev.description || '' : null; }
    catch (e) { console.error('calendar: ' + e.message.slice(0, 100)); }
  }
  const { days, problems } = config.upcoming({ fileWants: cfg.wants, calendarText, tz, today, nowMin });
  for (const p of problems) console.error('Skipping ' + p);
  console.log(days.length);
  return 0;
}

if (require.main === module) main().then(code => { process.exitCode = code; });
