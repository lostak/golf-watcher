// Watchdog: DMs Bradley on Discord when another watcher's 5-minute loop stops (no run for 20+ minutes between
// 6 AM and 10 PM Denver), and again when it's back. With --slate (game-price-watcher only, it has the calendar) it also
// checks the desktop PC's local jobs (DESKTOP_HEARTBEAT); the Claude "Task guardian" check was retired Dec 11, 2026.
// Usage: node watchdog.js "owner/repo:workflow.yml,owner/repo:workflow.yml" [--slate]
// Env: GH_API_TOKEN, DISCORD_BOT_TOKEN, DISCORD_CHANNEL_ID (any channel in the server), optional DISCORD_OWNER_ID.
// Copied into golf-watcher (which watches game-price-watcher), so the two cover each other.
'use strict';
const fs = require('fs');
const one = v => String(v || '').split(/\s+/).filter(Boolean)[0] || '';
const TOKEN = one(process.env.DISCORD_BOT_TOKEN), CHANNEL = one(process.env.DISCORD_CHANNEL_ID), GH = process.env.GH_API_TOKEN || process.env.GITHUB_TOKEN;
const STATE = 'state/watchdog.json', TZ = 'America/Denver';
const targets = (process.argv[2] || '').split(',').map(s => s.trim()).filter(Boolean).map(s => { const [repo, wf] = s.split(':'); return { repo, wf }; });
const hm = () => +new Date().toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).replace(':', '');

const dapi = async (method, path, body) => {
  const r = await fetch('https://discord.com/api/v10' + path, { method, headers: { Authorization: 'Bot ' + TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`Discord ${path} ${r.status}`); return r.json();
};
// Every alert goes to Discord; if Discord itself fails, the same text becomes a calendar popup on Bradley's phone.
// (Google ignores the service account's reminder settings, so these events get Bradley's default popup – 30 minutes
// before start. Starting them 31 minutes out makes that popup fire about a minute from now.)
async function dm(st, text) {
  try { await dmDiscord(st, text); }
  catch (e) {
    const cal = require('./gcal');
    if (!cal.ready) throw e;
    await cal.insert({ summary: 'Personal: ⚠ ' + text.replace(/\*\*/g, '').split(/ – |\n/)[0].replace(/^⚠\s*/, '').slice(0, 90), description: text.replace(/\*\*/g, '') + `\n(Sent as a calendar alert because Discord failed: ${e.message.slice(0, 120)})`, when: new Date(Date.now() + 31 * 60e3), popup: 0 });
  }
}
async function dmDiscord(st, text) {
  if (!TOKEN || !CHANNEL) throw new Error('Discord bot not configured');
  if (!st.dmId) {
    let owner = one(process.env.DISCORD_OWNER_ID);
    if (!owner) { const ch = await dapi('GET', `/channels/${CHANNEL}`); owner = (await dapi('GET', `/guilds/${ch.guild_id}`)).owner_id; }
    st.dmId = (await dapi('POST', '/users/@me/channels', { recipient_id: owner })).id;
  }
  await dapi('POST', `/channels/${st.dmId}/messages`, { content: text, allowed_mentions: { parse: [] } });
}

(async () => {
  if (!TOKEN || !CHANNEL) console.log('watchdog: Discord bot not configured – alerts fall back to calendar popups');
  let st = {}; try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
  st.down ||= {};
  const t = hm(), daytime = t >= 600 && t < 2200;
  for (const { repo, wf } of targets) {
    const key = `${repo}:${wf}`;
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${wf}/runs?per_page=1`, { headers: { Accept: 'application/vnd.github+json', ...(GH ? { Authorization: 'Bearer ' + GH } : {}) } });
    if (!r.ok) { console.log(`watchdog: ${key} → GitHub ${r.status}`); continue; }
    const run = (await r.json()).workflow_runs?.[0];
    const age = run ? (Date.now() - Date.parse(run.created_at)) / 60e3 : Infinity;
    const name = repo.split('/')[1];
    if (age > 20 && daytime && !st.down[key]) {
      st.down[key] = new Date().toISOString();
      await dm(st, `⚠ **${name} stopped** – no run for ${Math.round(age)} minutes. It usually restarts itself within the hour; if not, open https://github.com/${repo}/actions and run "${wf.replace('.yml', '')}" (Run workflow).`);
      console.log('watchdog: alerted', key);
    } else if (age <= 20 && st.down[key]) {
      delete st.down[key];
      await dm(st, `✅ **${name} is running again.**`);
      console.log('watchdog: recovered', key);
    } else console.log(`watchdog: ${key} last run ${Math.round(age)} min ago`);
  }
  // (The Claude "Task guardian" check was retired on Dec 11, 2026; game-price-watcher's copy checks the desktop's
  // local jobs through DESKTOP_HEARTBEAT instead.)
  // Credentials: once an hour, check the two things every alert depends on, and report each through the OTHER one.
  if (process.argv.includes('--slate') && (!st.credsAt || Date.now() - Date.parse(st.credsAt) > 55 * 60e3)) {
    st.credsAt = new Date().toISOString();
    const cal = require('./gcal'), today = cal.todayLocal();
    let calErr = null, discErr = null;
    if (!cal.ready) calErr = 'GCAL_SA_KEY / GCAL_CALENDAR_ID secrets missing or unreadable';
    else try { await cal.search('PICKS-LOG', { back: 1, ahead: 1, max: 1 }); } catch (e) { calErr = e.message.slice(0, 160); }
    try { await dapi('GET', '/users/@me'); } catch (e) { discErr = e.message.slice(0, 160); }
    if (calErr && st.calAlert !== today) {      // calendar broken → Discord DM
      try { await dm(st, `⚠ **Google Calendar access is failing for the watchers** (${calErr}). Picks, the brief, grading, golf and alerts all read the calendar. Check the service account key (GCAL_SA_KEY) and that the calendar is still shared with it.`); st.calAlert = today; } catch {}
    }
    if (discErr && cal.ready && !calErr && st.discAlert !== today) {   // Discord broken → phone calendar popup
      await cal.insert({ summary: 'Personal: ⚠ Discord bot can\'t send messages', description: `The watchers' Discord bot failed: ${discErr}\nNo Discord DMs or #general posts can go out until it's fixed (usually: reset the bot token in the Discord developer portal and update DISCORD_BOT_TOKEN in the game-price-watcher and golf-watcher repo secrets). Calendar popups like this one still work.`, when: new Date(Date.now() + 31 * 60e3), popup: 0 }).catch(() => {});
      st.discAlert = today;
    }
    console.log(`watchdog: credentials – calendar ${calErr ? 'FAIL ' + calErr : 'ok'}, discord ${discErr ? 'FAIL ' + discErr : 'ok'}`);
  }
  fs.mkdirSync('state', { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(st));
})().catch(e => { console.error('watchdog:', e.message); process.exit(1); });
