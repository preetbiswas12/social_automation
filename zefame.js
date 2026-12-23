/**
 * Views automation - Zefame "Free Instagram Views".
 *
 * Runs in sessions on a fixed interval:
 *   session 1: open the page, paste the reel link, click "Get Now",
 *              then wait - with no deadline - until the site shows success
 *    6 minute gap
 *   session 2: same thing again
 *   ...repeats until Ctrl+C
 *
 * The Chrome window is opened once and reused for every session, so the site
 * sees one continuous user rather than a new browser every 6 minutes.
 *
 * Usage:
 *   node zefame.js                    # loop forever
 *   node zefame.js --sessions=3       # or --cycles=3
 *   node zefame.js --link=https://www.instagram.com/reel/XXXX/
 *   node zefame.js --manual           # you paste and click, it only watches
 *   node zefame.js --check            # verify selectors only, never submits
 *   node zefame.js --headless         # hide the Chrome window
 *   node zefame.js --target=views     # label this run, used by the dashboard
 *   node zefame.js --max-wait=600     # optional hard cap; 0 = wait forever
 */

import { chromium } from 'playwright';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

/* ------------------------------------------------------------------ config */

const DEFAULTS = {
  // Can be overridden per run with --url= / --link=, or in the environment as
  // START_URL / REEL_URL (used by the Render deployment).
  startUrl: 'https://zefame.com/en/free-instagram-views',
  reelUrl: 'https://www.instagram.com/reel/DhNouEfh8gU',
  buttonText: 'Get Now',
  successText: 'Success',

  // Waiting for the countdown is NOT time limited: a Zefame order can sit on
  // "countdown running" for minutes, and a deadline turns that into a false
  // timeout for a run that is still proceeding. We wait until the site shows
  // success or an error page. maxWaitMs is an optional hard cap (0 = wait as
  // long as it takes); postClickWaitMs / graceMs are kept only so the old
  // --wait flag still maps to something.
  postClickWaitMs: 70_000, // legacy floor when --wait is given; not a deadline
  maxWaitMs: 0, // 0 means no deadline - wait for the success/error page
  cooldownMs: 360_000, // 6 minutes between runs
  settleMs: 5_000, // render slack before the first outcome check
  graceMs: 45_000, // legacy: ignored unless maxWaitMs is explicitly set
  cycles: Infinity,

  headless: false,
  screenshots: true,
  check: false,
  manual: false,
};

const SELECTORS = {
  input: '#instagram-link.input-optin-link',
  button: 'button#submit-btn.btn-optin',
  loading: '#loading-page',
  timer: '#timer-page',
  success: '#success-page',
  error: '#error-page',
  errorMessage: '#error-message',
  quantity: '#timer-quantity-text',
  timerText: '#timeTimer',
};

/* ------------------------------------------------------------------- utils */

/** A headless Linux box has no DISPLAY and usually runs as root in a
 *  container, both of which change how the browser must be started. */
function detectEnvironment() {
  const noDisplay = process.platform === 'linux' && !process.env.DISPLAY;
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  return { noDisplay, asRoot, headlessDefault: noDisplay };
}

const ENV = detectEnvironment();

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    const match = /^--([^=]+)(?:=([\s\S]*))?$/.exec(arg);
    if (match) out[match[1]] = match[2] === undefined ? true : match[2];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const bool = (value, fallback) =>
  value === undefined ? fallback : !(value === 'false' || value === '0' || value === 'no');
const num = (value, fallback) => {
  if (value === undefined || value === true) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
/** Gotify priorities are integers 0-10; clamp anything else to the fallback. */
const numPriority = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(10, Math.max(0, Math.round(parsed))) : fallback;
};

/** HEADLESS=1 / HEADLESS=0 in the environment overrides the guess, so a
 *  container's config and the script can never disagree. */
function headlessFromEnv(fallback) {
  const value = process.env.HEADLESS;
  if (value === undefined || value === '') return fallback;
  return !(value === '0' || value.toLowerCase() === 'false' || value.toLowerCase() === 'no');
}

/** --max-wait / --wait are SECONDS on the command line (that is what the help
 *  text and the workflow input promise); MAX_WAIT_MS is milliseconds in the
 *  environment, because its name says so. Mixing those units up used to cap a
 *  31-minute cap at ~2 s and end a perfectly healthy session right after the
 *  countdown started. 0 means no cap. */
function maxWaitFromConfig() {
  const flag = args['max-wait'] ?? args.wait;
  if (flag === undefined) return num(process.env.MAX_WAIT_MS, DEFAULTS.maxWaitMs);
  return num(flag, 0) * 1000;
}

const CONFIG = {
  startUrl: String(args.url ?? process.env.START_URL ?? DEFAULTS.startUrl),
  reelUrl: String(args.link ?? process.env.REEL_URL ?? DEFAULTS.reelUrl),
  buttonText: String(args['button-text'] ?? DEFAULTS.buttonText),
  successText: String(args['success-text'] ?? DEFAULTS.successText),
  postClickWaitMs: num(args.wait, DEFAULTS.postClickWaitMs),
  // An optional deadline for the whole wait. 0 = wait until the site shows
  // success or error, however long that takes. Seconds on the CLI, ms via env.
  maxWaitMs: maxWaitFromConfig(),
  cooldownMs: num(args.cooldown, DEFAULTS.cooldownMs),
  graceMs: num(args.grace, DEFAULTS.graceMs),
  cycles: num(args.cycles ?? args.sessions, DEFAULTS.cycles),
  headless: bool(args.headless, headlessFromEnv(ENV.headlessDefault)),
  screenshots: bool(args.screenshots, DEFAULTS.screenshots),
  check: bool(args.check, DEFAULTS.check),
  manual: bool(args.manual, DEFAULTS.manual),
  // Set by views.js / likes.js through run(). Each service needs its own
  // Chromium profile, so that two can run at the same time.
  target: String(args.target ?? ''),
  // Fresh profile (and therefore fresh site deviceUUID) on every launch.
  // Closing a persistent context is NOT enough: the profile directory on disk
  // keeps localStorage, so the same deviceUUID comes back next launch and the
  // site associates the repeat orders with it. Fresh mode uses a one-off temp
  // profile dir, seeds a brand-new deviceUUID into localStorage before the
  // site's own script runs, and deletes the dir when the context closes.
  // On by default in CI (GitHub Actions sets CI=true; workflows also set
  // FRESH_PROFILE=1). Opt out with --fresh-profile=false / FRESH_PROFILE=0.
  freshProfile: bool(
    args['fresh-profile'],
    process.env.FRESH_PROFILE
      ? ['1', 'true', 'yes'].includes(process.env.FRESH_PROFILE.toLowerCase())
      : process.env.CI === 'true',
  ),
  // GitHub Actions runs one session and must go red when that session fails,
  // otherwise the job stays green and the screenshot-upload step (if: failure())
  // never runs. The dashboard supervisor treats a non-zero exit as a crash and
  // restarts, so this stays opt-in (workflows set EXIT_ON_FAILURE=1).
  exitOnFailure:
    bool(args['exit-on-failure'], ['1', 'true', 'yes'].includes((process.env.EXIT_ON_FAILURE || '').toLowerCase())),
  // Chrome's sandbox cannot start as root, and in many Kubernetes pods it also
  // cannot start for a normal user (seccomp/user-namespace restrictions). Root
  // implies it automatically; NO_SANDBOX=1 / --no-sandbox opts in explicitly
  // for those pods. Only needed where the sandbox is blocked - leaving it on
  // elsewhere just weakens Chrome's own isolation for no benefit.
  noSandbox: bool(
    args['no-sandbox'],
    ENV.asRoot || ['1', 'true', 'yes'].includes((process.env.NO_SANDBOX || '').toLowerCase()),
  ),
  // Gotify push notifications (https://gotify.net): GOTIFY_URL is the server
  // base URL, GOTIFY_TOKEN is the per-app token sent as X-Gotify-Key. Env
  // only - the token must never be a CLI flag (visible in process lists) or
  // written into config files/logs. Empty URL or token disables silently.
  // GOTIFY_PRIORITY sets both; the _SUCCESS/_FAILURE variants override it
  // (defaults: success 5 = normal sound, failure 8 = urgent).
  gotifyUrl: String(process.env.GOTIFY_URL || '').replace(/\/+$/, ''),
  gotifyToken: String(process.env.GOTIFY_TOKEN || ''),
  gotifySuccessPriority: numPriority(
    process.env.GOTIFY_PRIORITY_SUCCESS || process.env.GOTIFY_PRIORITY,
    5,
  ),
  gotifyFailurePriority: numPriority(
    process.env.GOTIFY_PRIORITY_FAILURE || process.env.GOTIFY_PRIORITY,
    8,
  ),
};

const SHOTS_DIR = path.join(ROOT, 'shots');
const LOGS_DIR = path.join(ROOT, 'logs');

/** Optional label for which workflow this process is running.
 *
 *  The dashboard runs one process per workflow and passes --target=<id>, so
 *  their status files and log lines can be told apart. Left unset - the plain
 *  command line case - behaviour is exactly as it was before: logs/status.json,
 *  unprefixed log lines, and no "target" field in the history.
 */
// Read from CONFIG rather than straight from args, so views.js and likes.js can
// set it through run() after this module is already loaded. A value passed as
// --target on the command line still wins, because run() is given it in CONFIG.
let target = CONFIG.target;

/** One browser profile per session, not one for the whole install.
 *
 *  Chromium refuses to let two processes share a profile directory - the second
 *  one dies with "Failed to create a ProcessSingleton for your profile
 *  directory". That is harmless when a single workflow runs, which is how this
 *  was originally used, but the dashboard starts one process per session at the
 *  same time, so they fought over this path and one of them lost its browser.
 *
 *  The target id is sanitised before it becomes a path segment, because
 *  --target is a command line argument and this ends up on the filesystem. With
 *  no --target the original single shared directory is used, so the plain
 *  command line case is unchanged.
 */
const PROFILE_DIR = () => {
  // An explicit user-data directory wins over everything else. This is the
  // LOCAL way to run with your cookies/login/history: point it at a copy of
  // your Chrome "User Data" folder (made while Chrome is closed, on this same
  // machine/user so the encrypted cookies still decrypt), e.g.
  //   CHROME_USER_DATA_DIR=C:\path\to\copied-profile node views.js
  // Your real profile is never touched by automation writes this way. This
  // cannot work on GitHub Actions: cookies are encrypted bound to this
  // machine/user, and the runner's datacenter IP is the actual blocker there.
  const customDir = process.env.CHROME_USER_DATA_DIR || args['chrome-user-data-dir'];
  if (typeof customDir === 'string' && customDir && customDir !== 'true') {
    const resolved = path.resolve(customDir);
    log(`  Using custom Chrome profile: ${resolved}`);
    return resolved;
  }

  // Check if user wants to use their real Chrome profile (with login/cookies).
  // Local only, and Chrome must be fully closed first (it locks the profile);
  // automation writes go into your real profile, so the copied-dir option
  // above is the safer choice. Note launchPersistentContext expects the
  // user-data ROOT (which contains the "Default" profile subfolder), not the
  // subfolder itself - the old code passed .../Default and was wrong.
  const useRealProfile = CONFIG.useRealProfile || process.env.USE_REAL_PROFILE === '1';

  if (useRealProfile) {
    const realProfile = process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/User Data')
      : process.platform === 'darwin'
        ? path.join(process.env.HOME || '', 'Library/Application Support/Google/Chrome')
        : path.join(process.env.HOME || '', '.config/google-chrome');

    log(`  Using REAL Chrome profile: ${realProfile}`);
    return realProfile;
  }
  
  // Fresh mode: one-off temp profile per launch, removed when the context
  // closes. This is what guarantees a different deviceUUID every run - a
  // reused .chrome-profile directory keeps the site's localStorage, and
  // merely closing the browser context (the previous "fix") changes nothing.
  if (CONFIG.freshProfile) return ensureFreshProfileDir();

  // Default: isolated profile per target
  return target
    ? path.join(ROOT, '.chrome-profile', target.replace(/[^A-Za-z0-9_-]/g, '') || 'default')
    : path.join(ROOT, '.chrome-profile');
};

/* ------------------------------------------------------- fresh profile */

/** The one-off profile dir + deviceUUID for the current launch, created on
 *  first use and reused by every launch attempt of that launch() call. */
let freshProfileDir = null;
let freshDeviceUUID = null;

function ensureFreshProfileDir() {
  if (!freshProfileDir) {
    const label = (target || 'default').replace(/[^A-Za-z0-9_-]/g, '') || 'default';
    freshProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), `zefame-${label}-`));
    freshDeviceUUID = crypto.randomUUID();
    log(`  fresh profile dir: ${freshProfileDir}`);
    log(`  fresh deviceUUID : ${freshDeviceUUID}`);
  }
  return freshProfileDir;
}

async function removeFreshProfile() {
  if (!freshProfileDir) return;
  const dir = freshProfileDir;
  freshProfileDir = null;
  freshDeviceUUID = null;
  // maxRetries covers Chrome still releasing profile file handles (common on
  // Windows right after close). If it still fails, say so rather than leaving
  // silent temp dirs behind on every run.
  await fs.promises
    .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
    .catch(() => {});
  if (fs.existsSync(dir)) {
    log(`  WARNING: could not delete fresh profile dir (left in temp): ${dir}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stamp = () => new Date().toLocaleString('en-GB');

function log(message) {
  console.log(`[${stamp()}]${target ? ` [${target}]` : ''} ${message}`);
}

/* ---------------------------------------------------------- Gotify push */

/** POST one message to the Gotify server. Never throws and never logs the
 *  token: a dead notification server must not kill or stall a session beyond
 *  the 10 s abort timeout. Returns whether the server accepted it. */
async function notifyGotify(title, message, priority) {
  if (!CONFIG.gotifyUrl || !CONFIG.gotifyToken) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`${CONFIG.gotifyUrl}/message`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Gotify-Key': CONFIG.gotifyToken,
      },
      body: JSON.stringify({ title, message, priority }),
      signal: controller.signal,
    });
    if (!res.ok) {
      log(`  Gotify notification failed: HTTP ${res.status}`);
      return false;
    }
    log(`  Gotify notification sent: ${title}`);
    return true;
  } catch (error) {
    log(
      `  Gotify notification failed: ${error.name === 'AbortError' ? 'timed out after 10s' : error.message}`,
    );
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Send the per-session outcome (success, partial, or failure) to the phone
 *  the moment it is known, with the link it belongs to. No-op unless both
 *  GOTIFY_URL and GOTIFY_TOKEN are set. */
async function notifyOutcome(outcome, session) {
  if (!CONFIG.gotifyUrl || !CONFIG.gotifyToken) return;
  const ok = outcome.result === 'success' && outcome.matched;
  const partial = outcome.result === 'success' && !ok;
  const slug = CONFIG.startUrl.split('/').filter(Boolean).pop() ?? '';
  const label =
    slug
      .replace(/^free-/, '')
      .split('-')
      .filter(Boolean)
      .map((w) => w[0].toUpperCase() + w.slice(1))
      .join(' ') || target || 'Instagram';
  const title = `${ok ? '✅' : partial ? '⚠️' : '❌'} ${label} ${ok ? 'success' : partial ? 'partial' : 'failed'}`;
  const lines = [
    `Link: ${CONFIG.reelUrl}`,
    `Result: ${outcome.result} - ${String(outcome.message || '').slice(0, 300)}`,
  ];
  if (outcome.views) lines.push(`${label.includes('Like') ? 'Likes' : 'Views'}: ${outcome.views}`);
  lines.push(session ? `Session: #${session}` : 'Manual run');
  await notifyGotify(title, lines.join('\n'), ok ? CONFIG.gotifySuccessPriority : CONFIG.gotifyFailurePriority);
}

/** Sleep that gives up as soon as a stop is requested, so Ctrl+C (or systemd
 *  stopping the unit) does not have to wait out a 6 minute idle. */
async function interruptibleSleep(ms) {
  const deadline = Date.now() + ms;
  while (!stopping && Date.now() < deadline) {
    await sleep(Math.min(500, Math.max(0, deadline - Date.now())));
  }
}

/** Sleep, but print a countdown line so the console does not look frozen. */
async function sleepWithCountdown(ms, label) {
  if (ms <= 0) return;
  const totalSeconds = Math.round(ms / 1000);
  log(`${label} ${formatDuration(ms)} (${totalSeconds}s)`);
  const stepMs = Math.min(30_000, ms);
  let remaining = ms;
  while (remaining > 0 && !stopping) {
    const chunk = Math.min(stepMs, remaining);
    await interruptibleSleep(chunk);
    remaining -= chunk;
    if (remaining > 0) log(`  ...${formatDuration(remaining)} left`);
  }
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function ensureDirs() {
  for (const dir of [SHOTS_DIR, LOGS_DIR]) fs.mkdirSync(dir, { recursive: true });
}

/** runs.jsonl is append-only history; on an indefinite run it needs a cap or
 *  it eventually fills the pod/workspace disk. At ~5 MB the current file is
 *  rotated to runs.jsonl.1 (previous .1 replaced) and a fresh one started, so
 *  at most ~10 MB is ever kept. Rotation failures never break a session. */
const MAX_RUNS_BYTES = 5 * 1024 * 1024;

function rotateRunsLog() {
  const file = path.join(LOGS_DIR, 'runs.jsonl');
  try {
    if (fs.statSync(file).size > MAX_RUNS_BYTES) {
      const rotated = `${file}.1`;
      try {
        fs.rmSync(rotated, { force: true });
      } catch {
        // Windows rename needs the destination gone first; ignore failures.
      }
      fs.renameSync(file, rotated);
    }
  } catch {
    // Missing file (first run) or rotation hiccup: appending still works.
  }
}

function recordRun(entry) {
  // A fresh checkout has no logs/ directory until the first session ends, and
  // some writes happen before that - create it on the spot so a writer can
  // never fail with ENOENT depending on call order.
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  rotateRunsLog();
  const line = JSON.stringify({
    at: new Date().toISOString(),
    ...(target ? { target } : {}),
    ...entry,
  });
  fs.appendFileSync(path.join(LOGS_DIR, 'runs.jsonl'), line + '\n');
}

/** A small status file so the run can be checked from outside the process
 *  (there is no console to watch on a server). One file per workflow when
 *  --target is used, so the dashboard can read each one independently. */
function writeStatus(patch) {
  const file = path.join(LOGS_DIR, target ? `status-${target}.json` : 'status.json');
  // Same guarantee as recordRun: the directory must exist no matter what ran
  // before (or did not run) on a fresh checkout.
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // First run, or the file is unreadable.
  }
  const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(next, null, 2));
}

/** Session screenshots are one PNG per cycle; left alone they fill a disk on
 *  an indefinite run within weeks. Keep only the newest few per target.
 *  check/manual screenshots are named differently and are never pruned. */
const MAX_SESSION_SHOTS = 20;

async function pruneSessionShots() {
  const prefix = `${target ? `${target}-` : ''}session-`;
  try {
    const names = (await fs.promises.readdir(SHOTS_DIR)).filter((n) => n.startsWith(prefix));
    const withTimes = await Promise.all(
      names.map(async (n) => {
        try {
          return { name: n, mtimeMs: (await fs.promises.stat(path.join(SHOTS_DIR, n))).mtimeMs };
        } catch {
          return null;
        }
      }),
    );
    const sorted = withTimes.filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of sorted.slice(MAX_SESSION_SHOTS)) {
      await fs.promises.rm(path.join(SHOTS_DIR, old.name), { force: true }).catch(() => {});
    }
  } catch {
    // Pruning is housekeeping; it must never fail the session it tidies up after.
  }
}

async function screenshot(page, name) {
  if (!CONFIG.screenshots) return;
  const file = path.join(SHOTS_DIR, `${target ? `${target}-` : ''}${name}.png`);
  try {
    await page.screenshot({ path: file, fullPage: false });
    log(`  screenshot: ${path.relative(ROOT, file)}`);
    await pruneSessionShots();
  } catch (error) {
    log(`  screenshot failed: ${error.message}`);
  }
}

/* ----------------------------------------------------------------- browser */

let stopping = false;

/** The open browser. Steps no longer time out, so a stop request has to be able
 *  to interrupt a step that is waiting on the network - otherwise a page that
 *  never answers would wedge a session the dashboard can no longer stop. */
let liveContext = null;

function requestStop(quitNow) {
  if (stopping) {
    if (quitNow) process.exit(1);
    return;
  }
  stopping = true;
  log('Stop requested (again to quit immediately). Interrupting the current step.');
  // Closing the browser makes an in-flight navigation or selector wait reject
  // straight away instead of sitting there until the site answers.
  liveContext?.close().catch(() => {});
}

process.on('SIGINT', () => requestStop(true));
process.on('SIGTERM', () => requestStop(false));

/** Playwright's bundle normally lives under ~/.cache/ms-playwright. In
 *  restricted containers (Kubernetes pods with a random UID, HOME=/root or
 *  unset) that home may not be writable, which breaks both `playwright
 *  install` and launch. If - and only if - HOME is not writable and no
 *  explicit PLAYWRIGHT_BROWSERS_PATH was given, fall back to the OS temp dir,
 *  which is writable in essentially every pod. Normal machines are untouched. */
function ensureBrowsersPath() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return;
  try {
    fs.accessSync(os.homedir(), fs.constants.W_OK);
  } catch {
    process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(os.tmpdir(), 'ms-playwright');
    log(`  HOME is not writable here; using PLAYWRIGHT_BROWSERS_PATH=${process.env.PLAYWRIGHT_BROWSERS_PATH}`);
  }
}

async function launch() {
  ensureDirs();
  ensureBrowsersPath();

  const args = ['--disable-blink-features=AutomationControlled'];
  if (!CONFIG.headless) args.push('--start-maximized');
  if (CONFIG.noSandbox) {
    // Chrome's sandbox cannot start as root (or under restrictive pod
    // seccomp); this is the documented workaround for both.
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }
  // Containers often have a tiny /dev/shm, which makes Chrome crash on render.
  args.push('--disable-dev-shm-usage');

  // Memory. Render allows 512 MB on both the Free and Starter plans, and a
  // measured browser sitting on the Zefame page costs about 548 MB across nine
  // processes, so without these the container is OOM killed, restarts, and
  // dies again - which is what the repeating 502s were. Most of the saving is
  // in not starting the machinery a headless form fill never uses.
  args.push(
    '--renderer-process-limit=1',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-breakpad',
    '--disable-crash-reporter',
    '--disable-sync',
    '--mute-audio',
    // Caps the JS heap so a leak in a third party script cannot take the
    // container down with it.
    '--js-flags=--max-old-space-size=160',
  );

  const options = { headless: CONFIG.headless, viewport: null, args };

  log(
    `Launching browser (${CONFIG.headless ? 'headless, so no window is drawn' : 'headed, a window opens for you to watch'}` +
      `${CONFIG.noSandbox ? ', --no-sandbox is set' : ''})...`,
  );

  // An explicit system browser wins: on hosts where installing Playwright's
  // bundle (or its OS libraries) is not possible - no sudo, no Docker - a
  // preinstalled Chrome/Chromium is the only browser available. Set
  // CHROME_EXECUTABLE_PATH=/path/to/chrome to use it directly.
  const executablePath = process.env.CHROME_EXECUTABLE_PATH;
  if (executablePath) {
    try {
      const context = adopt(
        await chromium.launchPersistentContext(PROFILE_DIR(), { ...options, executablePath }),
      );
      log(`  started the browser at CHROME_EXECUTABLE_PATH=${executablePath}`);
      return context;
    } catch (error) {
      log(`  browser at CHROME_EXECUTABLE_PATH would not start: ${error.message.split('\n')[0]}`);
      await removeFreshProfile();
      throw error;
    }
  }

  // Prefer a real Chrome if one is installed, else Playwright's Chromium. The
  // Playwright image ships Chromium only, so branded Chrome being absent is
  // expected and must not read like a failure.
  const channels = ['chrome', 'chromium'];
  let lastError;
  for (const channel of channels) {
    try {
      const context = adopt(await chromium.launchPersistentContext(PROFILE_DIR(), { ...options, channel }));
      if (channel !== 'chrome') log('  started the bundled Chromium');
      return context;
    } catch (error) {
      lastError = error;
      if (channel === 'chrome') {
        log('  this image has no branded Chrome, using the bundled Chromium instead');
      } else {
        log(`  Chromium would not start: ${error.message.split('\n')[0]}`);
      }
    }
  }

  log('  falling back to the default bundled browser...');
  try {
    return adopt(await chromium.launchPersistentContext(PROFILE_DIR(), options));
  } catch (error) {
    log(`Could not start a browser. On Linux run: npx playwright install --with-deps chromium`);
    await removeFreshProfile();
    throw lastError ?? error;
  }
}

/**
 * Read back the deviceUUID the site is actually using on this page, so a run
 * log proves whether this launch got a fresh one. In fresh-profile mode the
 * UUID is seeded before the site's script runs (see preparePage) and this is
 * the check that the seed landed; otherwise the site mints/keeps whatever its
 * localStorage already holds for this profile.
 */
async function reportDeviceId(page) {
  try {
    const id = await page.evaluate(() => localStorage.getItem('deviceUUID'));
    log(`Site device id: ${id || '(not set yet)'}`);
    return id;
  } catch {
    log('Site device id: could not be read');
    return null;
  }
}

/** The signals a bot check can see without any fingerprint tricks: whether the
 *  page thinks an automation driver is attached, whether it thinks it is the
 *  visible and focused tab, the window/viewport sizes, and whether the
 *  user-agent string outs this browser as headless. Logged once per session so
 *  a Turnstile/order rejection in CI can be compared against a local run at a
 *  glance - plus, when an Xvfb+window-manager desktop is set up right, this is
 *  the line that proves the headed browser identifies as a real window. */
async function reportBrowserSignals(page) {
  try {
    const signals = await page.evaluate(() => ({
      webdriver: navigator.webdriver,
      visibility: document.visibilityState,
      focus: document.hasFocus(),
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      windowSize: `${window.outerWidth}x${window.outerHeight}`,
      headlessUA: /HeadlessChrome/.test(navigator.userAgent),
    }));
    log(
      `  browser signals: webdriver=${signals.webdriver} visibility=${signals.visibility} ` +
        `focus=${signals.focus} viewport=${signals.viewport} window=${signals.windowSize} ` +
        `headlessUA=${signals.headlessUA}`,
    );
  } catch {
    log('  browser signals: could not be read');
  }
}

/** Print the form markup and every control on the page, so the selectors can
 *  be checked against what the server actually served. */
async function reportDom(page) {
  const form = await page
    .locator('#instagram-form')
    .evaluate((el) => el.outerHTML)
    .catch(() => '(no #instagram-form found)');

  log('');
  log('Form markup as served:');
  for (const line of form.split('\n')) log(`  ${line.trim()}`);

  const controls = await page
    .$$eval('input, textarea, select, button, a[href]', (els) =>
      els
        .filter((el) => el.offsetParent !== null || el.tagName === 'BUTTON')
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          id: el.id || '',
          cls: el.className || '',
          type: el.type || '',
          text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40),
          href: el.getAttribute('href') || '',
        })),
    )
    .catch(() => []);

  log('');
  log(`Visible controls (${controls.length}):`);
  for (const c of controls) {
    log(`  <${c.tag}${c.id ? ` id="${c.id}"` : ''}${c.cls ? ` class="${c.cls}"` : ''}>` +
        `${c.type ? ` type="${c.type}"` : ''}${c.text ? ` text="${c.text}"` : ''}`);
  }
}

/** Report which of the site's five panels is on screen. */
async function reportPageState(page) {
  const names = {
    [SELECTORS.loading]: 'loading (verifying the link)',
    [SELECTORS.timer]: 'timer (countdown running)',
    [SELECTORS.success]: 'success',
    [SELECTORS.error]: 'error',
  };
  const shown = [];
  for (const [selector, label] of Object.entries(names)) {
    if (await isVisible(page, selector)) shown.push(label);
  }
  return shown.length ? shown.join(', ') : 'main form';
}

/** The site keeps a device UUID + rate-limit state in localStorage, and the
 *  chat widget can sit on top of the form. */
async function preparePage(context) {
  // Fresh mode: put this launch's brand-new deviceUUID in localStorage so the
  // id the site reads on DOMContentLoaded (and then sends with its check/order
  // calls) is this launch's, not a previous run's. Verified against the live
  // page: a bare setItem at document-start is denied storage access in this
  // Chrome, so register the write on DOMContentLoaded instead - init scripts
  // run before page scripts, so this handler is registered (and therefore
  // fires) before the site's own DOMContentLoaded handler reads the value.
  // Runs on every navigation of this context, always with the same per-launch
  // value, so in-session calls stay consistent with each other.
  if (CONFIG.freshProfile && freshDeviceUUID) {
    await context.addInitScript((uuid) => {
      const seed = () => {
        try {
          localStorage.setItem('deviceUUID', uuid);
        } catch {
          // Storage can be unavailable on some origins; the fresh profile dir
          // still makes the site mint its own new id on first load.
        }
      };
      seed();
      document.addEventListener('DOMContentLoaded', seed);
    }, freshDeviceUUID);
  }

  await context.addInitScript(() => {
    // The page drags in two separate chat/feedback widgets that can sit on top
    // of the form. Crisp is #crisp-chat-box etc; the other is GetSiteControl,
    // which the slow-load heartbeat named on every Render run. Both need to be
    // gone before the click, and both inject late, so this is reapplied.
    const HIDE = [
      '#crisp-chat-box, .crisp-client, #chat-launcher, [id^="crisp"]',
      // GetSiteControl, seen on the page as l.getsitecontrol.com
      '#gsnc-widget, .gsnc-class, [id^="gsnc"], [class^="gsnc"]',
      // Generic floating chat launchers, in case a third one appears
      '#chat-launcher, .chat-launcher, [class*="chat-widget"]',
    ].join(', ');

    const hideChat = () => {
      if (!document.head) return;
      let style = document.getElementById('automation-hide-chat');
      if (!style) {
        style = document.createElement('style');
        style.id = 'automation-hide-chat';
        document.head.appendChild(style);
      }
      style.textContent = `${HIDE} { display: none !important; }`;
    };
    hideChat();
    document.addEventListener('DOMContentLoaded', hideChat);
    window.addEventListener('load', hideChat);
    // They inject themselves after load, so keep an eye out for a while.
    const timer = setInterval(hideChat, 500);
    setTimeout(() => clearInterval(timer), 30_000);
  });

  const page = context.pages()[0] ?? (await context.newPage());

  // Forward the site's own console errors and its device/order breadcrumbs.
  // The interesting ones (its "Order error:" console.error, Turnstile
  // failures) are otherwise invisible behind the generic on-page message.
  page.on('console', (msg) => {
    const text = msg.text().replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!text) return;
    if (msg.type() === 'error' || /device uuid|order|turnstile/i.test(text)) {
      log(`  site console: ${text}`);
    }
  });
  page.on('pageerror', (error) => {
    log(`  site pageerror: ${String(error.message || error).replace(/\s+/g, ' ').trim().slice(0, 300)}`);
  });

  return page;
}

/** Every text box on the page and what is in it, so a paste that landed in the
 *  wrong place can be spotted instead of just reporting "empty". */
async function describeTextBoxes(page) {
  return page
    .$$eval('input, textarea', (els) =>
      els
        .filter((el) => {
          const type = (el.getAttribute('type') || 'text').toLowerCase();
          return !['hidden', 'checkbox', 'radio', 'submit', 'button'].includes(type);
        })
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          id: el.id || '(no id)',
          cls: el.className || '(no class)',
          visible: !!(el.offsetWidth || el.offsetHeight),
          value: el.value || '',
          placeholder: el.placeholder || '',
        })),
    )
    .catch(() => []);
}

/** Read the link back out of the box and say whether it is what we expected. */
async function verifyPastedValue(page) {
  const locator = page.locator(SELECTORS.input);
  const matches = await locator.count();

  if (matches === 0) {
    const boxes = await describeTextBoxes(page);
    return {
      verdict: 'NO MATCH',
      detail: `selector ${SELECTORS.input} matched nothing. Text boxes on the page:\n` +
        (boxes.length
          ? boxes.map((b) => `               <${b.tag} id="${b.id}" class="${b.cls}"> value="${b.value}"`)
              .join('\n')
          : '               (none found)'),
    };
  }

  if (matches > 1) {
    return {
      verdict: 'AMBIGUOUS',
      detail: `${matches} elements match ${SELECTORS.input} - the first one was read, ` +
        'but the selector is not unique',
    };
  }

  const raw = await locator.first().inputValue();
  const trimmed = raw.trim();

  if (!trimmed) {
    // The paste may have gone into a different box - say where.
    const boxes = await describeTextBoxes(page);
    const withText = boxes.filter((b) => b.value.trim());
    return {
      verdict: 'EMPTY',
      detail:
        'the target box matched but is empty - nothing was pasted there.\n' +
        (withText.length
          ? '             your text is actually in:\n' +
            withText
              .map((b) => `               <${b.tag} id="${b.id}" class="${b.cls}"> "${b.value.trim()}"`)
              .join('\n')
          : '             no text box on the page has any text in it'),
    };
  }

  if (trimmed !== CONFIG.reelUrl) {
    return {
      verdict: 'DIFFERENT',
      detail:
        `box has "${trimmed}"\n             configured link is "${CONFIG.reelUrl}"\n` +
        '             (fine in manual mode - this is just what you pasted)',
    };
  }

  const looksLikeReel = /instagram\.com\/reel\//.test(trimmed);
  return {
    verdict: looksLikeReel ? 'MATCH' : 'MATCH but not a reel link',
    detail: `"${trimmed}" (${trimmed.length} chars)`,
  };
}

async function isVisible(page, selector) {
  const locator = page.locator(selector);
  return (await locator.count()) > 0 && (await locator.first().isVisible().catch(() => false));
}

async function textOf(page, selector) {
  const locator = page.locator(selector);
  if ((await locator.count()) === 0) return '';
  return (await locator.first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
}

/* ------------------------------------------------------------------ session */

/* -------------------------------------------------- navigation triage */

/** Requests that are open right now, so a navigation timeout can report what it
 *  was actually waiting on. A bare "Timeout 60000ms exceeded" cannot be told
 *  apart from a site that is down, a third party CDN that never answers, and
 *  an instance that is simply out of memory, and those need different fixes. */
const inFlight = new Map();

function watchRequests(context) {
  context.on('request', (req) => inFlight.set(req, Date.now()));
  const settled = (req) => inFlight.delete(req);
  context.on('requestfinished', settled);
  context.on('requestfailed', settled);
}

/** Start triaging a freshly opened context and hand it straight back, so every
 *  launch path watches requests without having to remember to. */
function adopt(context) {
  watchRequests(context);
  // Wait for the site for as long as it takes. A slow page should be waited out
  // rather than failed, and requestStop() above is what still guarantees a
  // session can be ended.
  context.setDefaultTimeout(0);
  context.setDefaultNavigationTimeout(0);
  liveContext = context;

  // Fresh profile dirs are one-off: delete this launch's dir as soon as its
  // context closes, whichever path closed it (session end, retry, SIGINT).
  // removeFreshProfile() nulls the module vars so the next launch mints a new
  // dir + UUID instead of reusing this launch's.
  if (CONFIG.freshProfile && freshProfileDir) {
    const dirToClean = freshProfileDir;
    context.on('close', () => {
      fs.promises.rm(dirToClean, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
      if (freshProfileDir === dirToClean) {
        freshProfileDir = null;
        freshDeviceUUID = null;
      }
    });
  }

  // Log the site's API answers (config / check / checkPostId / order). The
  // page collapses almost every failure into the generic "Order error" text,
  // so without this the log cannot say whether the order call was rejected by
  // the server or never got a Turnstile token in the first place. Only the
  // response body is logged - the request (which carries cf_token) never is.
  context.on('response', async (res) => {
    try {
      const url = res.url();
      if (!url.includes('api.zefame.com/api_free.php')) return;
      let action = new URL(url).searchParams.get('action') || '';
      if (!action) {
        const posted = res.request().postData() || '';
        action = decodeURIComponent(/action=([^&]+)/.exec(posted)?.[1] || '');
      }
      const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
      log(`  api ${action || '?'} -> HTTP ${res.status()}${body ? ` ${body}` : ''}`);
    } catch {
      // A response listener must never break the session it only observes.
    }
  });

  return context;
}

/** The still-open requests, slowest first, as "host (Ns)" lines. */
function pendingRequests(limit = 8) {
  const now = Date.now();
  return [...inFlight.entries()]
    .map(([req, since]) => ({ host: new URL(req.url()).host, secs: Math.round((now - since) / 1000) }))
    .sort((a, b) => b.secs - a.secs)
    .slice(0, limit)
    .map((r) => `    ${r.host} (${r.secs}s)`);
}

/** Navigate, and on failure say what was outstanding rather than only that it
 *  timed out. With no timeout a navigation can also sit there indefinitely, so
 *  keep reporting what it is waiting on until it finishes - otherwise a page
 *  that never arrives is indistinguishable from a run that is working. */
async function gotoWithTriage(page, url) {
  inFlight.clear();
  const started = Date.now();
  const beat = setInterval(() => {
    const pending = pendingRequests(3);
    if (!pending.length) return;
    log(`  still loading after ${Math.round((Date.now() - started) / 1000)}s, waiting on:`);
    for (const line of pending) log(line);
  }, 60_000);
  try {
    return await page.goto(url, { waitUntil: 'domcontentloaded' });
  } catch (error) {
    const pending = pendingRequests();
    log(`  Navigation failed: ${error.message.split('\n')[0]}`);
    if (pending.length) {
      log('  Still waiting on:');
      for (const line of pending) log(line);
    } else {
      log('  No requests were outstanding, so the page itself never responded.');
    }
    throw error;
  } finally {
    clearInterval(beat);
  }
}

/* A slow page should be waited out, but a wait that never ends is not patience -
 * it is a hang that is indistinguishable from a run that is working, because
 * both leave the log sitting on one line for ever. The form needs 3-4s when the
 * network is behaving, so five minutes is far more headroom than that, and is
 * still short enough that a form which genuinely never arrives gets named. */
const FORM_WAIT_MS = 300_000;

/** Where the page actually ended up, so "the form never appeared" arrives with
 *  evidence attached. The URL is usually the whole answer - a Cloudflare
 *  challenge, a consent wall or an error page all look identical from the
 *  selector side and completely different from here. */
async function describePageState(page) {
  return page
    .evaluate(() => ({
      url: location.href,
      title: document.title,
      text: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    }))
    .catch((error) => ({ url: '(page not readable)', title: '', text: error.message.split('\n')[0] }));
}

/** Wait for one of the form's controls. Each one is announced separately,
 *  because the last line before a silent hang is the only clue to which step
 *  swallowed the run. */
async function waitForControl(page, label, selector) {
  log(`  waiting for the ${label}...`);
  try {
    await page.waitForSelector(selector, { state: 'visible', timeout: FORM_WAIT_MS });
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error;
    const seen = await describePageState(page);
    log(`  the ${label} never appeared after ${Math.round(FORM_WAIT_MS / 1000)}s`);
    log(`  page is at : ${seen.url}`);
    log(`  page title : ${seen.title || '(none)'}`);
    log(`  page says  : ${seen.text || '(no text)'}`);
    await screenshot(page, 'no-form');
    throw new Error(`the ${label} (${selector}) never appeared - page is at ${seen.url}`);
  }
  log(`  ${label} is there`);
}

/** Load the page fresh and put the reel link in the box. */
async function openForm(page) {
  log(`Opening ${CONFIG.startUrl}`);
  await gotoWithTriage(page, CONFIG.startUrl);
  log('  the page responded');

  await waitForControl(page, 'link box', SELECTORS.input);
  await waitForControl(page, 'Get Now button', SELECTORS.button);

  // Remove the custom error popup if a previous invalid link left one open.
  // This must be a page.evaluate with a querySelector, NOT a locator
  // .evaluate(): a locator waits for the element to exist first, so when there
  // is no popup (the normal case) it waits for ever, and .catch cannot save it
  // because there is no timeout to reject. querySelector returns null and the
  // whole thing is a no-op instead.
  await page
    .evaluate(() => {
      const overlay = document.querySelector('#customErrorOverlay, .custom-error-overlay');
      if (overlay) overlay.remove();
    })
    .catch(() => {});

  // Each of the three calls below is announced, because they used to run silent
  // and one of them is where the run disappears: a click() on an element that
  // is covered or never settles waits for ever once the default timeout is 0.
  log('  clearing the link box...');
  await page.fill(SELECTORS.input, '', { timeout: FORM_WAIT_MS });

  log('  focusing the link box...');
  await page.locator(SELECTORS.input).click({ timeout: FORM_WAIT_MS });

  log('  typing the link...');
  await page.locator(SELECTORS.input).fill(CONFIG.reelUrl, { timeout: FORM_WAIT_MS });

  const typed = await page.inputValue(SELECTORS.input);
  if (typed.trim() !== CONFIG.reelUrl) {
    throw new Error(`Link did not land in the input (got "${typed}")`);
  }
  log(`Pasted link: ${typed}`);
  return typed;
}

async function clickGetNow(page) {
  const button = page.locator(SELECTORS.button).first();
  // Bounded even though openForm already confirmed this, so no step in the
  // click path can wait for ever on a default timeout of 0.
  await button.waitFor({ state: 'visible', timeout: FORM_WAIT_MS });
  await button.scrollIntoViewIfNeeded({ timeout: FORM_WAIT_MS });

  const label = (await button.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  log(`Clicking button: "${label || CONFIG.buttonText}"`);

  try {
    // This keeps a deliberate deadline. The first click is meant to give up
    // waiting for the button to become clickable, which is what triggers the
    // fallback below - an unbounded wait here would leave a button that stays
    // covered waiting forever and never reach it.
    await button.click({ timeout: 10_000 });
    return;
  } catch (error) {
    log(`  normal click failed (${error.message.split('\n')[0]})`);
  }

  // force:true is weaker than it looks. It skips the actionability checks but
  // still needs the element attached to the DOM, so when a widget has re-rendered
  // the form it fails the same way the normal click did. Dispatch the events
  // directly on whatever the button currently is, which needs no actionability
  // at all, and verify the page actually reacted rather than assuming it did.
  const dispatched = await page
    .evaluate((selector) => {
      const el = document.querySelector(selector);
      if (!el) return 'the button is not in the page at all';
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      }
      return 'dispatched a real click on the button';
    }, SELECTORS.button)
    .catch((error) => `could not reach the button: ${error.message.split('\n')[0]}`);

  log(`  forcing it: ${dispatched}`);

  if (dispatched.startsWith('dispatched')) {
    // Give the page a moment to show that the order was accepted, so a silent
    // no-op is not reported as a click that worked.
    await sleep(1000);
    return;
  }

  // Last resort: click the coordinates of the button's own box. This survives a
  // detached node, which neither of the above does.
  const box = await button.boundingBox().catch(() => null);
  if (box) {
    log(`  retrying at the button's position (${Math.round(box.x)}, ${Math.round(box.y)})`);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { timeout: 10_000 });
    await sleep(1000);
    return;
  }

  throw new Error('the Get Now button could not be clicked: it is covered, detached, or gone');
}

/**
 * Watch the page in the background during the 70 s wait so the console shows
 * what the site is doing instead of going quiet. Mutates and returns `state`;
 * the caller sets `state.stopped` when the session is over.
 */
function startWatcher(page) {
  const state = { views: '', error: '', timerSeen: false, cloudflare: false, stopped: false };

  (async () => {
    while (!state.stopped) {
      try {
        if (!state.timerSeen && (await isVisible(page, SELECTORS.timer))) {
          state.timerSeen = true;
          state.views = await textOf(page, SELECTORS.quantity);
          const clock = await textOf(page, SELECTORS.timerText);
          log(
            `  countdown running (${clock || 'timer'})${
              state.views ? ` - ${state.views} views` : ''
            }`,
          );
        }

        if (!state.error && (await isVisible(page, SELECTORS.error))) {
          state.error = await textOf(page, SELECTORS.errorMessage);
          log(`  site reported an error already: ${state.error || 'unknown'}`);
        }

        if (
          !state.cloudflare &&
          (await page.locator('iframe[src*="challenges.cloudflare.com"]').count()) > 0
        ) {
          state.cloudflare = true;
          log('  Cloudflare check present - if a box appears, click it in the Chrome window.');
        }
      } catch {
        // A navigation mid-session can throw here; the real check happens later.
      }
      await sleep(1000);
    }
  })();

  return state;
}

/**
 * Wait for the page to actually show a result - success or error - with no
 * deadline. Zefame orders can sit on "countdown running" for minutes; picking a
 * cutoff declared those runs timed out, which is why some sessions ended as
 * "timeout" while the countdown was still going.
 *
 * The loop logs a heartbeat every 30 s, because a silent unbounded wait was the
 * failure mode this script used to have. `maxWaitMs` gives an operator an
 * optional hard cap (0, the default, means wait as long as it takes).
 */
async function waitForOutcome(page, watcher) {
  const startedAt = Date.now();
  let lastHeartbeat = 0;

  while (!stopping) {
    if (await isVisible(page, SELECTORS.success)) return resolveSuccess(page, watcher.views);
    if (await isVisible(page, SELECTORS.error)) return resolveError(page, watcher.views);

    const elapsed = Date.now() - startedAt;
    if (elapsed - lastHeartbeat >= 30_000) {
      const timer = watcher.timerSeen
        ? ` (countdown ${(await textOf(page, SELECTORS.timerText)) || 'running'})`
        : '';
      log(`  still waiting for the success page${timer} - ${formatDuration(elapsed)} so far...`);
      lastHeartbeat = elapsed;
    }

    if (CONFIG.maxWaitMs > 0 && elapsed >= CONFIG.maxWaitMs) {
      return {
        result: 'timeout',
        message: `no result after ${formatDuration(elapsed)} (hard cap set via --max-wait)`,
        views: watcher.views,
      };
    }
    await sleep(1000);
  }

  return { result: 'stopped', message: 'stop requested while waiting', views: watcher.views };
}

async function resolveSuccess(page, views) {
  const body = await textOf(page, SELECTORS.success);
  const matched = body.toLowerCase().includes(CONFIG.successText.toLowerCase());
  const headline = body.split(CONFIG.successText)[0].trim().slice(-120) || body.slice(0, 120);

  return {
    result: 'success',
    matched,
    message: matched
      ? `success text "${CONFIG.successText}" found${headline ? ` (${headline})` : ''}`
      : `success page shown but "${CONFIG.successText}" was not in the text`,
    views,
  };
}

async function resolveError(page, views) {
  const message = (await textOf(page, SELECTORS.errorMessage)) || 'unknown error';
  const hint = /Please wait \d+m \d+s/i.test(message)
    ? ' - cooldown was too short, raise --cooldown'
    : '';

  return {
    result: 'error',
    matched: false,
    message: `error page: ${message}${hint}`,
    views,
  };
}

async function runCycle(page, session) {
  const label = String(session).padStart(3, '0');
  const startedAt = Date.now();
  log('');
  log(`########## SESSION ${session} ##########`);

  await openForm(page);

  // Prove which deviceUUID this session is ordering as, and what bot-check
  // signals the page sees, before anything is submitted.
  const siteDeviceId = await reportDeviceId(page);
  if (CONFIG.freshProfile && freshDeviceUUID) {
    log(
      siteDeviceId === freshDeviceUUID
        ? '  deviceUUID: fresh seed confirmed (different from every previous run)'
        : `  deviceUUID: WARNING - site is using ${siteDeviceId || '(none)'}, not the fresh seed ${freshDeviceUUID}`,
    );
  }
  await reportBrowserSignals(page);

  if (CONFIG.check) {
    await screenshot(page, `check-session-${label}`);
    log('Check mode: form is filled, "Get Now" was NOT clicked.');
    return { result: 'check', matched: true, message: 'selectors verified, nothing submitted' };
  }

  await clickGetNow(page);

  // Watch the countdown while we wait for the site to finish. There is no
  // deadline: the session ends when the success or error page appears.
  const watcher = startWatcher(page);
  log(`  waiting for the countdown to finish - no time limit...`);
  const outcome = await waitForOutcome(page, watcher);
  watcher.stopped = true;
  await screenshot(page, `session-${label}-${outcome.result}-${Date.now()}`);

  log(`  SESSION ${session} ENDED after ${formatDuration(Date.now() - startedAt)} - ${outcome.result}`);
  return outcome;
}

/* ------------------------------------------------------------------ manual */

/**
 * Hand-driven mode. The script opens the page and then only *observes*:
 * you paste the link and click the button yourself, and it reports what the
 * page actually contains at every step. Nothing is typed or clicked for you,
 * so this uses no quota unless you click Get Now.
 */
async function runManual(page) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (question) => new Promise((resolve) => rl.question(question, resolve));

  try {
    log('MANUAL MODE - the script will not type or click anything.');
    log('');
    log(`Opening ${CONFIG.startUrl}`);
    await gotoWithTriage(page, CONFIG.startUrl);

    const title = await page.title();
    const input = page.locator(SELECTORS.input);
    const button = page.locator(SELECTORS.button);

    log('');
    log('--- page loaded ---');
    log(`  title      : ${title}`);
    log(`  url        : ${page.url()}`);
    log(`  page shows : ${await reportPageState(page)}`);
    log(`  input      : ${(await input.count()) ? 'FOUND' : 'MISSING'} (${SELECTORS.input})`);
    log(`  button     : ${(await button.count()) ? 'FOUND' : 'MISSING'} (${SELECTORS.button})`);
    if (await button.count()) {
      log(`  button text: "${(await button.first().innerText()).replace(/\s+/g, ' ').trim()}"`);
    }
    await reportDeviceId(page);
    await reportDom(page);

    log('');
    const first = await ask(
      '>>> Paste your reel link into the box in the Chrome window, then press Enter here. ',
    );
    if (first.trim()) {
      log(`  (ignoring "${first.trim()}" - type in the browser, not here)`);
    }

    const check = await verifyPastedValue(page);
    log('');
    log('--- what is actually in the box ---');
    log(`  ${check.verdict}: ${check.detail}`);
    log(`  page shows : ${await reportPageState(page)}`);
    await screenshot(page, `manual-pasted-${Date.now()}`);

    log('');
    const second = await ask(
      '>>> Click "Get Now" in the Chrome window yourself, then press Enter here. ' +
        'Type "click" and press Enter to let the script click it instead. ',
    );

    if (second.trim().toLowerCase() === 'click') {
      await clickGetNow(page);
    } else {
      log('Waiting for you to click...');
    }

    // Readline redraws its prompt over any log line written after this point,
    // which garbles timestamps during the long watch. Close it first.
    rl.close();

    const outcome = await watchManually(page);
    await screenshot(page, `manual-result-${outcome.result}-${Date.now()}`);

    log('');
    log('--- result ---');
    log(`  outcome    : ${outcome.result}`);
    log(`  views      : ${outcome.views || '(not reported)'}`);
    log(`  detail     : ${outcome.message}`);
    log(`  page shows : ${await reportPageState(page)}`);
    return outcome;
  } finally {
    if (!rl.closed) rl.close();
  }
}

/** Watch the page after the click, logging each change of state. */
async function watchManually(page) {
  let views = '';
  let last = '';

  for (let i = 0; i < 400; i++) {
    const state = await reportPageState(page);

    if (state !== last) {
      log(`  [${formatDuration(i * 1000)}] page shows: ${state}`);
      last = state;
    }

    if (state === 'success') {
      const body = await textOf(page, SELECTORS.success);
      const matched = body.toLowerCase().includes(CONFIG.successText.toLowerCase());
      return {
        result: 'success',
        views,
        message: matched
          ? `success text "${CONFIG.successText}" found - ${body.slice(0, 160)}`
          : `success page shown, but "${CONFIG.successText}" was not in the text - ${body.slice(0, 160)}`,
      };
    }

    if (state === 'error') {
      return {
        result: 'error',
        views,
        message: (await textOf(page, SELECTORS.errorMessage)) || 'unknown error',
      };
    }

    if (state.startsWith('timer') && !views) {
      views = await textOf(page, SELECTORS.quantity);
      const clock = await textOf(page, SELECTORS.timerText);
      log(`  countdown: ${clock || 'running'}${views ? ` - ${views} views` : ''}`);
    }

    await sleep(1000);
  }

  return { result: 'timeout', views, message: 'nothing happened for over 6 minutes' };
}

/* --------------------------------------------------------------------- main */

async function runCheck(page) {
  log('Check mode: no order will be placed.');
  await openForm(page);
  const siteDeviceId = await reportDeviceId(page);
  if (CONFIG.freshProfile && freshDeviceUUID) {
    log(
      siteDeviceId === freshDeviceUUID
        ? '  deviceUUID: fresh seed confirmed (different from every previous run)'
        : `  deviceUUID: WARNING - site is using ${siteDeviceId || '(none)'}, not the fresh seed ${freshDeviceUUID}`,
    );
  }
  await reportBrowserSignals(page);
  for (const [name, selector] of Object.entries(SELECTORS)) {
    const found = (await page.locator(selector).count()) > 0;
    log(`  ${found ? 'OK  ' : 'MISS'} ${name} (${selector})`);
  }
  await screenshot(page, 'check');
  log('Check finished.');
}

/** A banner naming the service actually being run, taken from the start URL, so
 *  a likes session does not print "VIEWS AUTOMATION". */
function serviceBanner() {
  const slug = CONFIG.startUrl.split('/').filter(Boolean).pop() ?? '';
  const words = slug.replace(/^free-/, '').split('-').filter(Boolean);
  if (!words.length) return 'AUTOMATION';
  return `${words.map((word) => word.toUpperCase()).join(' ')} AUTOMATION`;
}

async function main() {
  log(serviceBanner());
  log(`  start URL   : ${CONFIG.startUrl}`);
  log(`  reel link   : ${CONFIG.reelUrl}`);
  log(`  success text: "${CONFIG.successText}"`);
  log(`  per session : click, then wait for the success page (no deadline)`);
  log(`  interval    : ${formatDuration(CONFIG.cooldownMs)} between sessions`);
  log(`  sessions    : ${CONFIG.cycles === Infinity ? 'unlimited (Ctrl+C to stop)' : CONFIG.cycles}`);
  log(
    `  browser     : ${CONFIG.headless ? 'headless' : 'headed (real window; under xvfb-run in CI)'}` +
      `${CONFIG.freshProfile ? ' | fresh profile + new deviceUUID every launch' : ' | persistent profile'}`,
  );
  log(
    `  Gotify      : ${
      CONFIG.gotifyUrl && CONFIG.gotifyToken
        ? `on (${CONFIG.gotifyUrl}, success priority ${CONFIG.gotifySuccessPriority}, failure priority ${CONFIG.gotifyFailurePriority})`
        : 'off (set GOTIFY_URL + GOTIFY_TOKEN to enable)'
    }`,
  );
  if (CONFIG.manual) {
    log('MANUAL MODE: you paste and click, the script only watches and reports.');
  }
  if (!CONFIG.headless) {
    log('The Chrome window stays open on purpose - you can watch it and click any Cloudflare box yourself.');
  }
  log('');
  // The gap is the configured interval, not a fixed number: the likes page runs
  // every 31 minutes and used to print "6 minute gap" here, which contradicted
  // the line directly above it.
  const gap = formatDuration(CONFIG.cooldownMs);
  log(`Flow: session 1 runs and ends, ${gap} gap, session 2 runs and ends, and so on.`);
  log(`Platform   : ${process.platform} (headless default: ${ENV.headlessDefault})`);

  let context = null;
  let page = null;

  /** Nobody is watching a server, so a dead browser has to recover itself. */
  async function ensureBrowser() {
    if (context && page && !page.isClosed()) return page;
    if (context) {
      log('  browser is gone - starting a new one');
      await context.close().catch(() => {});
      context = null;
    }
    context = await launch();
    page = await preparePage(context);
    return page;
  }

  try {
    if (CONFIG.manual) {
      const manualPage = await ensureBrowser();
      const outcome = await runManual(manualPage);
      await notifyOutcome(outcome, 0);
      recordRun({ session: 0, manual: true, ...outcome });
      writeStatus({ state: 'manual-finished', ...outcome });
      return;
    }

    if (CONFIG.check) {
      const checkPage = await ensureBrowser();
      await runCheck(checkPage);
      writeStatus({ state: 'check-finished' });
      return;
    }

    let session = 0;
    let failures = 0;
    writeStatus({ state: 'running', headless: CONFIG.headless, platform: process.platform });

    while (!stopping && session < CONFIG.cycles) {
      session += 1;
      let outcome;

      // Fresh browser per session: close the old context AND delete its temp
      // profile dir. Closing alone keeps localStorage (and the deviceUUID in
      // it) on disk for the next launch; deleting the dir is what actually
      // makes the next session start with a different deviceUUID. In
      // persistent-profile mode removeFreshProfile() is a no-op and this is
      // just the old close-and-reopen behaviour.
      if (context) {
        log(`  closing browser${CONFIG.freshProfile ? ' and deleting its fresh profile for a new deviceUUID' : ''} for fresh session`);
        await context.close().catch(() => {});
        context = null;
        page = null;
        await removeFreshProfile();
      }

      // One retry, because a dead browser is recoverable and a real failure
      // is not - without this a single crash would end a long unattended run.
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const activePage = await ensureBrowser();
          outcome = await runCycle(activePage, session);
          break;
        } catch (error) {
          // Launch failures count too: on a long unattended run a transient
          // browser-start failure (OOM moment, temp-dir hiccup) should get the
          // same one immediate retry as a mid-session crash. A permanently
          // missing browser still fails the session and the loop retries next
          // cycle, which is the correct indefinite-run behaviour.
          const recoverable =
            error.message.includes('Target closed') ||
            error.message.includes('has been closed') ||
            error.message.includes('browser has disconnected') ||
            error.message.includes('Protocol error') ||
            error.message.includes('Connection closed') ||
            error.message.includes('launchPersistentContext') ||
            /Failed to launch/i.test(error.message);

          if (recoverable && attempt === 1 && !stopping) {
            log(`  SESSION ${session}: ${error.message.split('\n')[0]}`);
            log(`  recovering and retrying once...`);
            if (context) await context.close().catch(() => {});
            context = null;
            page = null;
            liveContext = null;
            await removeFreshProfile();
            continue;
          }

          // A stop interrupts the step on purpose, so it is not a failure and
          // must not be counted as one.
          outcome = stopping
            ? { result: 'stopped', matched: false, message: 'stopped while the step was in progress' }
            : { result: 'crash', matched: false, message: error.message.split('\n')[0] };
          if (!stopping) log(`  SESSION ${session} FAILED: ${outcome.message}`);
          break;
        }
      }

      if (outcome.result === 'success' && outcome.matched) {
        log(`  RESULT: success - ${outcome.message}`);
      } else if (outcome.result === 'success') {
        failures += 1;
        log(`  RESULT: partial - ${outcome.message}`);
      } else {
        failures += 1;
        log(`  RESULT: ${outcome.result} - ${outcome.message}`);
      }

      // Push the outcome to the phone right now, before the cooldown sleep.
      // Awaited (bounded by notifyGotify's own 10 s timeout) so a one-shot
      // run cannot exit before the notification leaves.
      await notifyOutcome(outcome, session);

      recordRun({ session, ...outcome });
      writeStatus({
        state: 'running',
        lastSession: session,
        lastResult: outcome.result,
        lastMessage: outcome.message,
        lastViews: outcome.views || null,
        sessionsRun: session,
        failures,
        nextSessionAt: new Date(Date.now() + CONFIG.cooldownMs).toISOString(),
      });

      const finished = session >= CONFIG.cycles;
      if (finished || stopping) break;
      if (CONFIG.cooldownMs > 0) {
        await sleepWithCountdown(CONFIG.cooldownMs, 'Idle, next session in');
      }
    }

    log('');
    log(`ALL DONE. ${session - failures}/${session} sessions confirmed the success text.`);
    // One-shot runners (GitHub Actions) opt into a failing exit code so a
    // failed order turns the job red and its `if: failure()` screenshot
    // upload actually runs. views.js/likes.js already exit with
    // process.exitCode. The dashboard never sets this: its supervisor would
    // read a non-zero exit as a crash and restart a finished batch.
    if (failures > 0 && CONFIG.exitOnFailure) {
      process.exitCode = 1;
      log(`Exiting with code 1: ${failures} session(s) failed (--exit-on-failure).`);
    }
    log(`History: ${path.relative(ROOT, path.join(LOGS_DIR, 'runs.jsonl'))}`);
    // Drop the promised next-session time, since there isn't one.
    writeStatus({ state: 'finished', sessionsRun: session, failures, nextSessionAt: null });
  } finally {
    if (context) await context.close().catch(() => {});
    await removeFreshProfile();
    // No process.exit() here. Windows keeps the persistent profile's handles
    // alive and the process would hang, but exiting from finally would kill it
    // before the error handler below could report a fatal error. The exit
    // happens in the .then/.catch below instead.
  }
}

/** Run the automation with this file's settings, plus any overrides.
 *
 *  views.js and likes.js call this instead of `node zefame.js --url=...`, so each
 *  one is a real standalone file you can run on its own. An explicit --url or
 *  --link on the command line still wins, so nothing is locked in.
 */
export function run(overrides = {}) {
  Object.assign(CONFIG, overrides);
  // The target decides the profile directory, the log prefix and the status
  // file, so it has to be set before any of those are used.
  target = CONFIG.target || '';
  return main();
}

/* Only run when invoked directly. views.js and likes.js import run() above, so
 * importing this file must not start anything. */
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    () => process.exit(process.exitCode ?? 0),
    (error) => {
      log(`Fatal: ${error.stack || error.message}`);
      process.exit(1);
    },
  );
}
