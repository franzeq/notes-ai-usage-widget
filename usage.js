// Reads Claude usage (undocumented OAuth endpoint used by Claude Code) and Codex usage (`codex app-server`,
// with the local session logs as a fallback).
// Both return { session: {used, resetsAt}, weekly: {used, resetsAt} } where `used` is a percentage (0-100)
// and `resetsAt` is an epoch in ms, or { error: 'text' }.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const HOME = os.homedir();
const MIN = 60 * 1000;
// Query caches. Claude: 3 min. With 1-2 min the usage endpoint starts answering 429 (rate limited).
// Codex: a bit less than the 1-minute timer in main.js, so every tick does a real query
// (with exactly 60 s the tick would find the cache still valid by a few milliseconds).
const CLAUDE_CACHE = 3 * MIN;
const CODEX_CACHE = 50 * 1000;

// ---------------------------------------------------------------- Claude ----

const CREDENTIALS = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), '.credentials.json');
let claudeCache = null; // { at, data }
// Back-off after a failure (429 or anything else): no new query until `until`. Starts at 3 min and doubles on
// every consecutive failure, up to 15 min (or whatever Retry-After asks for). Retrying every minute only
// makes a 429 streak last longer.
let claudeBackoff = { until: 0, step: 0, reason: '' };
const BACKOFF_MIN = 3 * MIN, BACKOFF_MAX = 15 * MIN;

function readOauth() {
  try {
    return JSON.parse(fs.readFileSync(CREDENTIALS, 'utf8')).claudeAiOauth || null;
  } catch {
    return null;
  }
}

function window_(limit, legacy) {
  // New format: { percent, resets_at }; old one: { utilization, resets_at }
  const v = limit || legacy;
  if (!v) return null;
  const used = Number(v.percent ?? v.utilization ?? 0);
  const resetsAt = v.resets_at ? Date.parse(v.resets_at) : null;
  return { used, resetsAt };
}

async function queryClaude(token) {
  const r = await fetch('https://api.anthropic.com/api/oauth/usage', {
    headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
    signal: AbortSignal.timeout(15000),
  });
  if (r.status === 401) return { status: 401 };
  if (!r.ok) {
    const e = new Error(`HTTP ${r.status}`);
    e.retryAfter = Number(r.headers.get('retry-after')) * 1000 || 0; // seconds, if the API sends it
    throw e;
  }
  const j = await r.json();
  const limits = Array.isArray(j.limits) ? j.limits : [];
  const byKind = (k) => limits.find((l) => l.kind === k);
  return {
    session: window_(byKind('session'), j.five_hour),
    weekly: window_(byKind('weekly_all'), j.seven_day),
  };
}

// Short failure reason, for the tray tooltip ("not updated: HTTP 429").
function failureReason(e) {
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'timeout';
  if (e.message === 'fetch failed') return 'offline';
  return e.message.slice(0, 30);
}

const EXPIRED = { error: 'Token expired.\nOpen claude in a terminal', expired: true };

async function claudeUsage() {
  if (claudeCache && Date.now() - claudeCache.at < CLAUDE_CACHE) return claudeCache.data;

  // A failure doesn't overwrite good data: the last good reading is shown dimmed, with its age,
  // and the reason goes to the tooltip.
  const fallback = (reason, error) => {
    const last = claudeCache && !claudeCache.data.error ? claudeCache.data : null;
    if (!last) return { error, reason };
    return { ...last, stale: true, reason, updated: last.measured };
  };
  if (Date.now() < claudeBackoff.until) {
    const last = claudeCache?.data;
    return last?.expired ? last : fallback(claudeBackoff.reason, `Offline (${claudeBackoff.reason})`);
  }

  // Without a valid Claude Code session the usage endpoint is not queried. With an expired token the API may
  // answer 429 with a long Retry-After instead of 401, and every query makes it longer. The credentials file is
  // read again on every tick: as soon as Claude Code renews the token, queries resume.
  const oauth = readOauth();
  if (!oauth || !oauth.accessToken) {
    return fallback('no session', 'No Claude Code session.\nRun: claude auth login');
  }
  if (oauth.expiresAt && oauth.expiresAt <= Date.now()) {
    const r = fallback('token expired', EXPIRED.error);
    return r.error ? { ...r, expired: true } : r;
  }

  let data;
  try {
    const res = await queryClaude(oauth.accessToken);
    // measured: when the reading was taken (for the "age" badge if later queries fail).
    data = res.status === 401 ? EXPIRED : { ...res, measured: Date.now() };
    claudeBackoff = { until: 0, step: 0, reason: '' };
  } catch (e) {
    const reason = failureReason(e);
    const step = Math.min(BACKOFF_MAX, claudeBackoff.step ? claudeBackoff.step * 2 : BACKOFF_MIN);
    claudeBackoff = { until: Date.now() + Math.max(step, e.retryAfter || 0), step, reason };
    data = { error: `Offline (${reason})`, reason };
  }
  // An expired token is reported (otherwise the last reading would stay dimmed forever).
  if (data.error && !data.expired) {
    const r = fallback(data.reason, data.error);
    if (!r.error) return r;
  }
  claudeCache = { at: Date.now(), data };
  return data;
}

// ----------------------------------------------------------------- Codex ----

const CODEX_SESSIONS = path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'sessions');

function codexInstalled() {
  return fs.existsSync(path.dirname(CODEX_SESSIONS));
}

// .jsonl files from the last 30 days, newest first.
function recentFiles() {
  const list = [];
  for (let i = 0; i < 30; i++) {
    const d = new Date(Date.now() - i * 24 * 60 * MIN);
    const dir = path.join(CODEX_SESSIONS, String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const f = path.join(dir, n);
      try { list.push({ f, mtime: fs.statSync(f).mtimeMs }); } catch {}
    }
  }
  return list.sort((a, b) => b.mtime - a.mtime).map((x) => x.f);
}

function readTail(f, bytes = 512 * 1024) {
  const fd = fs.openSync(f, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function lastRateLimits(f) {
  const lines = readTail(f).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    try {
      const j = JSON.parse(lines[i]);
      const rl = j.payload?.rate_limits ?? j.rate_limits;
      if (rl) return { rl, ts: j.timestamp ? Date.parse(j.timestamp) : null };
    } catch {}
  }
  return null;
}

function codexLogWindow(v, ts) {
  if (!v) return null;
  let resetsAt = null;
  if (v.resets_at) resetsAt = v.resets_at * 1000;
  else if (v.resets_in_seconds != null && ts) resetsAt = ts + v.resets_in_seconds * 1000;
  return { used: Number(v.used_percent ?? 0), resetsAt, minutes: v.window_minutes };
}

// Windows are classified by duration (300 = 5 h, 10080 = one week), not by order.
function byDuration(a, b) {
  const vs = [a, b].filter(Boolean);
  return {
    session: vs.find((v) => v.minutes && v.minutes <= 24 * 60) || a,
    weekly: vs.find((v) => v.minutes && v.minutes > 24 * 60) || b,
  };
}

function codexUsageFromLogs() {
  for (const f of recentFiles().slice(0, 30)) {
    let found;
    try { found = lastRateLimits(f); } catch { continue; }
    if (!found) continue;
    const { primary, secondary } = found.rl;
    // measured = when Codex wrote that line (= last use), not when we read it.
    return {
      ...byDuration(codexLogWindow(primary, found.ts), codexLogWindow(secondary, found.ts)),
      measured: found.ts ?? fs.statSync(f).mtimeMs,
    };
  }
  return { error: 'No Codex usage\nin 30 days' };
}

// Live usage at no cost: `codex app-server` (what the IDE extensions use) answers
// account/rateLimits/read with the account usage. ~1 s per query.
// Which codex binary: the one on PATH (CLI or official installer); otherwise the one bundled with the desktop
// app, which isn't added to PATH and lives in versioned folders that change on every update:
// %LOCALAPPDATA%\OpenAI\Codex\bin\<id>\ and ~\.codex\packages\<package>\releases\<version>\bin\.
// The newest one wins, and it's looked up again on every query (just a few stat calls).
function codexBinary() {
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const onPath = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
    .map((d) => path.join(d, exe)).find((f) => fs.existsSync(f));
  if (onPath) return onPath;
  const candidates = [];
  const scan = (dir, suffix) => {
    let names;
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      const f = path.join(dir, n, ...suffix);
      try { candidates.push({ f, mtime: fs.statSync(f).mtimeMs }); } catch {}
    }
  };
  if (process.env.LOCALAPPDATA) scan(path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin'), [exe]);
  const packages = path.join(path.dirname(CODEX_SESSIONS), 'packages');
  let names = [];
  try { names = fs.readdirSync(packages); } catch {}
  for (const n of names) scan(path.join(packages, n, 'releases'), ['bin', exe]);
  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates[0]?.f || 'codex';
}

function queryCodexLive() {
  return new Promise((resolve, reject) => {
    const p = spawn(codexBinary(), ['app-server'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let done = false;
    const finish = (err, res) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      p.kill();
      if (err) reject(err); else resolve(res);
    };
    const t = setTimeout(() => finish(new Error('timeout')), 20 * 1000);
    const send = (o) => p.stdin.write(JSON.stringify(o) + '\n');
    p.on('error', finish);
    p.on('exit', () => finish(new Error('codex app-server exited')));
    p.stdin.on('error', () => {});
    let rest = '';
    p.stdout.on('data', (chunk) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const l of lines) {
        let m;
        try { m = JSON.parse(l); } catch { continue; }
        if (m.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (m.id === 2) {
          finish(m.result?.rateLimits ? null : new Error('no rateLimits'), m.result?.rateLimits);
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'notes-ai-usage-widget', version: '1.0.0' } } });
  });
}

let codexCache = null; // { at, data }

// Live (cached 50 s); if the app-server fails, the latest log line.
async function codexUsage() {
  if (!codexInstalled()) return { error: 'Codex not found\non this PC' };
  if (codexCache && Date.now() - codexCache.at < CODEX_CACHE) return codexCache.data;
  let rl;
  try { rl = await queryCodexLive(); } catch {
    // No app-server: latest reading from the logs. Older than 5 min: dimmed, with its age (badge).
    const d = codexUsageFromLogs();
    return d.measured && Date.now() - d.measured > 5 * MIN
      ? { ...d, stale: true, reason: 'app-server not responding', updated: d.measured } : d;
  }
  const w = (x) => {
    if (!x) return null;
    const used = Number(x.usedPercent ?? 0);
    let resetsAt = x.resetsAt ? x.resetsAt * 1000 : null;
    // Window not started yet: Codex reports 0 % and a reset time that slides with the clock
    // (always "now + duration"). No reset = blank time, same as Claude.
    if (used === 0 && resetsAt && x.windowDurationMins &&
        resetsAt - Date.now() >= (x.windowDurationMins - 2) * MIN) resetsAt = null;
    return { used, resetsAt, minutes: x.windowDurationMins };
  };
  const data = byDuration(w(rl.primary), w(rl.secondary));
  codexCache = { at: Date.now(), data };
  return data;
}

module.exports = { claudeUsage, codexUsage, codexInstalled };
