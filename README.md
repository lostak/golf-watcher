# Golf tee-time watcher

Every 5 minutes (5 AM–10 PM Denver), a GitHub Actions job reads public tee sheets in a headless browser (Denver Golf and Foothills on MemberSports, Saddle Rock on GolfNow) and posts to Discord when a new tee time opens inside a window in [`golf-watcher/wants.json`](golf-watcher/wants.json). It never signs in or books.

- **Add days to watch:** edit `golf-watcher/wants.json` and push to `main`. That wakes the watcher and runs a check right away.
- **Nothing left to watch:** the watcher pauses itself until `wants.json` changes.
- **Already-alerted times** are remembered in `golf-watcher/state/seen.json`, which the workflow commits.
- **Needs** the repo secret `DISCORD_WEBHOOK_URL` (the golf channel). Slack was retired on Nov 9, 2026.

This repo is public so Actions minutes are free. Part of [My Life](https://github.com/lostak/my-life) (private).

## Editing `wants.json` by hand
```json
{
  "timezone": "America/Denver",
  "center": { "lat": 39.7294, "lng": -104.8319 },
  "radiusMiles": 40,
  "exclude": "Par 3|9 Hole|Executive",
  "wants": [
    { "date": "2026-12-12", "from": "07:00", "to": "11:00", "players": 4 },
    { "date": "2026-12-13", "from": "13:00", "to": "16:00", "players": 2, "courses": ["Kennedy", "Wellshire"], "maxPrice": 50 }
  ]
}
```
| Field | What it means |
|---|---|
| `date` | The day to watch, `YYYY-MM-DD`. Past days are ignored. |
| `from`, `to` | The tee-time window, 24-hour `HH:MM` (1 PM is `13:00`). Trimmed to daylight: sunrise to 2 hours before sunset. |
| `players` | 1 to 4 (default 2). Only times with that many open spots count. |
| `courses` | Optional. Only these courses for this day; leave it out for the usual courses. |
| `maxPrice` | Optional. Most you'll pay a player, in dollars. Times over it aren't sent; leave it out for any price. |
| `radiusMiles`, `center` | Which GolfNow courses are read (miles from the center point). |
| `exclude` | Course names never alerted on, separated by `\|` (9-hole loops, par 3s). |

Check a change before pushing: `cd golf-watcher && node config.js`. It prints `✓ wants.json looks good` or one plain-English line per problem
(a JSON typo with its line number, `11:00`–`09:00` backwards, 5 players, a date that doesn't exist, a window that's all after dark). The tests run the same check on every push
that touches `wants.json`. (`GOLF_WANTS_FILE=/path/to/wants.json` points the scripts at another copy; the tests use it so they
never rewrite the committed file.) While watching, a broken want is skipped with the reason in the run log, and the other days keep being watched.

**A broken watch doesn't keep the watcher busy.** The gate (`node gate.js`, run before every check) counts only the days the watcher
will really watch, using the same rules: a backwards window, 5 players, an unreadable calendar `WANT:` line, or a window that's all
outside daylight (say `17:00`–`19:00` in December, when daylight tee times end around 2:30 PM) is skipped with its reason on stderr,
so a calendar holding only broken watches no longer starts a browser every 5 minutes. Calendar lines look like
`WANT: 2026-12-12 07:00-11:00 4 players` (add ` at Kennedy; Wellshire` for only those courses). If you ask the Discord bot for an
after-dark window it says so right away with that day's daylight hours, and `list` marks it.

**A watch for today stops once its window is over.** Alerts only go out for tee times at least 20 minutes away, so a
`07:00`–`11:00` watch for today is done at 10:41 AM. From then on the gate doesn't count it (no browser run every 5 minutes
for the rest of the day), and `list` shows `↳ over for today, no longer checked`. A Discord command for a window that's
already over is handled when it comes in. `watch Sat 7-11 for 4` sent on a Saturday afternoon means *next* Saturday, and the
bot says so. `watch today 7-11` at 1 PM adds nothing and says why. `this weekend morning` on a Saturday afternoon watches
only Sunday. (`GOLF_NOW=2099-06-13T19:05:00Z` pins the clock for the scripts; the tests use it.)

## Discord commands and daily report
Post in the Discord golf channel (`tick.yml` reads it every ~5 minutes):
`watch Sat 7-11 for 4` · `watch Sat 7-11 for 4 under $50` · `watch Sat and Sun morning for 2 at Murphy Creek, Meadow Hills` · `tee time Nov 14 7:30-10 for 3 at Wellshire` · `weekends this month 7-11 for 4` · `stop Sat` · `stop all` · `list` · `sources`.
The bot replies in the channel and the watcher starts checking within a few minutes.
`list` also shows what the last check found open for each watched day (up to 3 times, each linked to its booking page) and
when that check ran, so an alert you missed can still be booked:
```
• Sat, Dec 12 7:00 AM–11:00 AM for 4 – your usual courses
   ↳ 2 open now: Kennedy (Babe Lind / West) 7:10 AM $45, Wellshire 8:00 AM
Last checked 4 min ago.
```
A long `list` drops the booking links before it would run past Discord's 2,000 characters, then ends with
`…and N more days` instead of being cut off mid-line.

**A price cap per watch.** Add `under $50`, `max $50`, `$50 or less` or `up to 50 bucks` to a watch, e.g.
`watch Sat 7-11 for 4 under $50`. The cap is a player, like the greens fee on the tee sheet. A tee time over it isn't sent, isn't
in `list`, and isn't written to the calendar. Every source here usually lists a price: GolfNow's rate, MemberSports' price
(Denver Golf, Foothills, CommonGround, Coal Creek), and Chronogolf's and ForeUP's green fee. When a tee sheet shows no price,
the time still comes through, marked **price not listed**, so a cap never hides a time you couldn't judge. `Sat max $40` on a
watched day changes only its cap. `Sat any price` clears it. A new window or party size for that day keeps the cap.
In the calendar the cap is its own line, right under its watch:
```
WANT: 2026-12-12 07:00-11:00 4 players
MAX PRICE: 2026-12-12 07:00-11:00 $50
```
It's a separate line on purpose: a watcher from before caps reads `WANT:` lines strictly and keeps lines it doesn't know, so it
still watches the day and just ignores the cap. My Life (web, Android, desktop) reads and writes the same line. A cap written on
the `WANT:` line itself (`… 4 players under $50`) is read too.

**Watch many days at once.** Name repeating days and a span, and the bot adds one ordinary watch per day (plain `WANT:` lines,
so the calendar, My Life and the Tee Watch app show them like any other):

| You post | Watches |
|---|---|
| `weekends this month 7-11 for 4` | every Saturday and Sunday left this month, 7–11 AM |
| `every Saturday in January morning` | each January Saturday, 7–11 AM |
| `Sat and Sun mornings for the next 3 weeks` | 6 days (the `3` is a span, not a party size) |
| `next 2 Sundays after 12` · `weekdays next week before 10` · `every day this week 8-10` | what it says |
| `Sundays 1-4 for 3` (no span) | the next 4 weeks |

Up to 10 days per command (each day is another tee-sheet read every 5 minutes); the bot says when it stopped short.
If today's window is already over, today is skipped. `stop Saturdays` / `stop weekends` stops every watched day that falls
on one; `stop weekends in January` only those.

**When a tee sheet stops loading.** GolfNow, a MemberSports site (Denver Golf, Foothills, …), a Chronogolf club or a ForeUP page
can break (a site change, a block, a timeout). Before, that looked exactly like "no tee times". Now the watcher tracks each one in
`state/health.json`: a tee sheet that fails 3 checks in a row for 15+ minutes gets **one** Discord message (which one, since when,
why, how many others still load), and one more when it's readable again. A single slow page stays quiet, and a long outage
isn't repeated every 5 minutes. `list` adds `(couldn't read: GolfNow since 8:05 AM; "sources" for details)`, and `sources`
(also `tee sheets`, `health`, `is GolfNow down?`) replies with every tee sheet from the last check:
```
Tee sheets at the last check (2 min ago): 13 of 14 reading.
⚠️ GolfNow – down since 8:05 AM, 23 checks in a row
   ↳ all 24 tee-sheet requests failed (403)
✅ Reading: Denver Golf, Foothills, South Suburban Golf Club, …
```

With nothing being watched, a daily report (7:15 AM) lists the earliest daylight tee time per course for today, tomorrow and the weekend.
Secrets for this: `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID` (the golf channel), `DISCORD_WEBHOOK_URL`.

## One source of truth: Bradley's Google Calendar
When `GCAL_SA_KEY` + `GCAL_CALENDAR_ID` are set (a Google service account the calendar is shared with), the watcher reads the
days to watch and the courses from the silent calendar event **"Personal: golf watch"** (`COURSE:` / `WANT:` lines) – the same
event the My Life app (web, Android, desktop), the Pocket processor and Discord commands write – and writes `FOUND:` lines,
`LAST CHECKED:` and "Personal: tee time open – …" alert events back to it, so every surface shows the same thing.
`wants.json` then only holds the area settings; its `wants` list is the fallback when the calendar isn't configured.

The calendar helper, `golf-watcher/gcal.js`, and its `net.js` are byte-for-byte copies of the canonical pair in
[powder-report](https://github.com/lostak/powder-report) (`powder-report/gcal.js`, `net.js`), the same files game-price-watcher and
My Life use. Google's 429 / 5xx answers and timeouts are retried with backoff, so one bad moment no longer drops a Discord
command's change or a tee-time alert. Each new event carries its own id, so a retried insert can't create a second
"Personal: golf watch" or alert event. To update: copy **both** files from powder-report unchanged, then run the tests.
`test/gcal.test.js` checks that every `gcal.*` member the scripts here use is still exported. `test/calendar.test.js` runs
`commands.js` and `gate.js` against a fake Google (`test/fake-google.js`); the tests never call the real Calendar API.

## How it stays on schedule
`tick.yml` is a self-chaining heartbeat: each run reads Discord, starts the tee-time check when a day is wanted
(5 AM–10 PM) and the daily report on the first tick after 7:15 AM, waits out the rest of its 5 minutes, then starts the
next tick. GitHub's 5-minute cron is unreliable (often hours late), so cron only restarts the chain if it stops.
