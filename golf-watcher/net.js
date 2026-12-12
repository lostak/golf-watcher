// HTTP with retries. The public weather APIs hiccup a few times a day (NWS answers 500/502/503, SNOTEL times
// out), Discord rate-limits webhooks (429 + Retry-After) and Google Calendar has its own 5xx moments; one bad answer
// shouldn't drop a mountain from an alert, lose an alert, or skip a calendar event.
'use strict';
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
const retryable = status => status === 429 || status >= 500;
const defaultBase = () => process.env.RETRY_BASE_MS != null ? +process.env.RETRY_BASE_MS : 1000;

/** How long a 429/503 asked us to wait (Retry-After seconds), in ms, or null. */
function retryAfterMs(res) {
  const h = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
  const s = h == null ? NaN : parseFloat(h);
  return Number.isFinite(s) && s >= 0 ? s * 1000 : null;
}

/** fetch with retries. Retries network errors, timeouts, 429 and 5xx (tries in all, backoff baseMs, 3×baseMs, …,
 *  or the server's Retry-After when it sends one, capped at maxWaitMs). A 4xx other than 429 fails at once.
 *  Resolves to the ok Response; otherwise throws an error with .status (0 for network errors / timeouts) and
 *  .res (the last Response, so callers can read the error body). */
async function request(url, { method = 'GET', headers = {}, body, tries = 3, baseMs = defaultBase(), timeoutMs = 15000, maxWaitMs = 10000, sleep = sleepMs } = {}) {
  const label = `${method === 'GET' ? '' : method + ' '}${String(url).slice(0, 90)}`;
  let last, wait = 0;
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(Math.min(wait != null ? wait : baseMs * 3 ** (i - 1), maxWaitMs));
    wait = null;
    let r;
    try {
      r = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      last = Object.assign(new Error(`${e.name === 'TimeoutError' ? 'timeout' : 'network'} ${label}`), { status: 0 });
      continue;
    }
    if (r.ok) return r;
    last = Object.assign(new Error(`${r.status} ${label}`), { status: r.status, res: r });
    if (!retryable(r.status)) break;
    wait = retryAfterMs(r);
  }
  if (tries > 1 && (last.status === 0 || retryable(last.status))) last.message += ` (after ${tries} tries)`;
  throw last;
}

/** GET url as JSON, with request()'s retries. */
async function getJSON(url, { headers = {}, ...opts } = {}) {
  return (await request(url, { headers, ...opts })).json();
}

module.exports = { request, getJSON, retryable, retryAfterMs };
