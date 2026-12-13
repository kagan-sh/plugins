// The one editor server this plugin runs, shared by every panel, and the requests waiting for a panel.
// Server supervision is here; the view that shows the page is in panel.js.

import { randomBytes } from 'crypto';
import { mkdir, unlink } from 'fs/promises';
import proc from 'process';
import { download } from 'kagan/downloads';
import { settings } from 'kagan/host';
import { run } from 'kagan/process';
import {
  archiveArgs,
  assetFor,
  bundleDir,
  configuredEditor,
  launcherEnv,
  needsInstall,
  parseLauncherVersion,
} from './bundle.js';
import {
  RETIRE_MS,
  START_DEADLINE_MS,
  StartFailure,
  bringUp,
  connectionToken,
  crashNotice,
  failureDetail,
  isNotGranted,
  outputTail,
  portOrder,
  retired,
  scrub,
  serveWebArgs,
  serverFolders,
  versionReady,
  versionUrl,
} from './server.js';
import { DOWNLOADING, EXTRACTING, STARTING } from './text.js';
import { PENDING_MS, createPending } from './pending.js';

/** @typedef {import('./server.js').StartAttempt} StartAttempt */
/** @typedef {import('./server.js').Ended} Ended */

/** The latest editor_open per thread, waiting for that thread's panel. @type {import('./pending.js').Pending<import('./open.js').OpenSpec>} */
export const pending = createPending(PENDING_MS);

/** @type {StartAttempt | null} */
let running = null;

/** @type {Promise<StartAttempt> | null} */
let starting = null;

/** A start that timed out. Its process still runs, and the next start waits on it. @type {StartAttempt | null} */
let stuck = null;

/** @type {Map<StartAttempt, Ended>} */
const ended = new Map();

/** The newest panel, told when the server is ready, retires or stops. @type {((event: { kind: 'ready' } | { kind: 'retired' } | { kind: 'progress', status: string } | { kind: 'stopped', detail: string, notice?: string }) => void) | null} */
let listener = null;

/** The latest bundled-install progress, so a sync during a download keeps showing it. @type {string | null} */
let activeProgress = null;

/**
 * The progress a sync should show instead of the generic start line, while an install runs.
 * @returns {string | null}
 */
export function startStatus() {
  return activeProgress;
}

/** @param {string} status */
function reportProgress(status) {
  activeProgress = status;
  listener?.({ kind: 'progress', status });
}

/** The plugin's own context, for the timer a start waits on. A panel view can be replaced. @type {import('gpui-kit').AsyncContext | null} */
let pluginCx = null;

/** @param {import('gpui-kit').AsyncContext} cx */
export function setContext(cx) {
  pluginCx = cx;
}

/** @param {(event: { kind: 'ready' } | { kind: 'retired' } | { kind: 'progress', status: string } | { kind: 'stopped', detail: string, notice?: string }) => void} notify */
export function listenServer(notify) {
  listener = notify;
}

export function serverRunning() {
  return running !== null;
}

/**
 * The one server, started on first use. The start belongs to the plugin, not to the panel that
 * asked for it, so replacing that view does not cancel the wait.
 * @returns {Promise<StartAttempt>}
 */
export function ensureServer() {
  const cx = pluginCx;
  if (!cx) return Promise.reject(new Error('VSCodium is not ready yet.'));
  if (running) return Promise.resolve(running);
  if (starting) return starting;
  starting = boot(cx).then(
    (server) => {
      running = server;
      starting = null;
      activeProgress = null;
      // A panel view can be replaced while this start runs, and the view that waited is
      // then gone. The newest view has to be told the server is ready, or it sits on
      // "Starting VSCodium" until something else changes the context.
      listener?.({ kind: 'ready' });
      return server;
    },
    (error) => {
      starting = null;
      activeProgress = null;
      throw error;
    },
  );
  return starting;
}

/**
 * @param {import('gpui-kit').AsyncContext} cx
 * @returns {Promise<StartAttempt>}
 */
async function boot(cx) {
  const dirs = await serverDirs();
  const editor = configuredEditorName();
  const asset = editor === 'bundled' ? assetFor(proc.platform, proc.arch) : null;
  // Installed once here, not on every port retry: the launcher version decides, so a busy
  // port never re-probes or re-downloads, and `system` mode creates no empty `codium/` folder.
  const bundled = editor === 'bundled' ? await ensureBundled(dirs, asset) : null;
  const saved = Number(localStorage.getItem('port'));
  const outcome = await bringUp({
    stuck,
    ports: portOrder(Number.isInteger(saved) ? saved : null),
    launch: (port) => launch(port, dirs, editor, bundled),
    clock: {
      now: () => Date.now(),
      sleep: (ms) => sleep(cx, ms),
      listening: (port) => answering(port),
      ended: (attempt) => ended.get(attempt) ?? null,
    },
    deadlineMs: START_DEADLINE_MS,
    // A bundled start is judged by its own crash output, not by the `codium` on PATH.
    probe: bundled ? noopProbe : launcherProbe,
  });
  if ('stuck' in outcome) {
    stuck = outcome.stuck;
    throw new StartFailure('timeout', 'no answer from the server before the deadline');
  }
  stuck = null;
  localStorage.setItem('port', String(outcome.server.port));
  watch(outcome.server);
  return outcome.server;
}

/**
 * What `codium --version` says, asked only after a start has ended. A timeout or a throw answers
 * nothing, so it is not used to blame the launcher.
 * @returns {Promise<{ exitCode: number | null, stdout: string, stderr: string }>}
 */
async function launcherProbe() {
  try {
    const result = await run('codium', ['--version'], { timeoutMs: 10_000 });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  } catch {
    return { exitCode: null, stdout: '', stderr: '' };
  }
}

/**
 * The Editor setting. Anything but `"system"` runs the bundled editor, so a person who never
 * touched settings gets the download, not a missing-command error.
 * @returns {'bundled' | 'system'}
 */
function configuredEditorName() {
  try {
    return configuredEditor(settings().editor);
  } catch {
    return 'bundled';
  }
}

/**
 * The blame probe in bundled mode: it answers nothing, so a bundled crash keeps its own
 * `crashNotice` stderr tail instead of being renamed to the wrong PATH `codium` launcher.
 * @returns {Promise<{ exitCode: null, stdout: string, stderr: string }>}
 */
async function noopProbe() {
  return { exitCode: null, stdout: '', stderr: '' };
}

/**
 * Downloads, verifies and extracts the bundled editor when it is missing or outdated. The
 * installed launcher's own version decides: anything but the pinned version installs again.
 * The staged archive is deleted after a successful extraction.
 * @param {{ dataDir: string, cliDir: string, bundle: string, pluginDir: string }} dirs
 * @param {import('./bundle.js').BundledAsset | null} asset
 * @returns {Promise<import('./bundle.js').BundledAsset>}
 * @throws {StartFailure} with kind `'bundle'` when this machine ships no bundle, or the
 * install did not finish
 */
async function ensureBundled(dirs, asset) {
  if (!asset) {
    throw new StartFailure(
      'bundle',
      `no bundled VSCodium editor for ${proc.platform}/${proc.arch}`,
      'No bundled VSCodium editor is available for this computer. Switch the Editor setting to "system", then press Try again.',
    );
  }
  let installed = null;
  try {
    const probe = await run(asset.launcher, ['--version'], { timeoutMs: 15_000 });
    if (probe.exitCode === 0) installed = parseLauncherVersion(probe.stdout);
  } catch (error) {
    // A missing permission is real and must surface as denied, not as a reinstall.
    if (isNotGranted(error)) throw error;
  }
  if (!needsInstall(installed)) return asset;
  try {
    reportProgress(DOWNLOADING);
    await download(asset.url, asset.archive, { sha256: asset.sha256, maxBytes: asset.maxBytes });
    reportProgress(EXTRACTING);
    await mkdir(dirs.bundle, { recursive: true });
    const extract = await run('tar', archiveArgs(asset.archive, dirs.bundle), { cwd: dirs.pluginDir, timeoutMs: 120_000 });
    if (extract.exitCode !== 0) {
      const tail = outputTail(extract.stdout, extract.stderr, '').join('\n');
      throw new StartFailure('bundle', `the bundled VSCodium editor did not extract (exit code ${extract.exitCode}): ${tail}`);
    }
    await unlink(`${dirs.pluginDir}/${asset.archive}`).catch(() => {});
    reportProgress(STARTING);
  } catch (error) {
    if (error instanceof StartFailure) throw error;
    if (isNotGranted(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new StartFailure('bundle', `could not install the bundled VSCodium editor: ${reason}`);
  }
  return asset;
}

/**
 * @param {number} port
 * @param {{ dataDir: string, cliDir: string, bundle: string, pluginDir: string }} dirs
 * @param {'bundled' | 'system'} editor
 * @param {import('./bundle.js').BundledAsset | null} bundled the installed bundle, or null in system mode
 * @returns {Promise<StartAttempt>}
 */
async function launch(port, dirs, editor, bundled) {
  const program = editor === 'bundled' && bundled ? bundled.launcher : 'codium';
  const token = connectionToken(new Uint8Array(randomBytes(24)));
  const promise = run(program, serveWebArgs({ port, token, dataDir: dirs.dataDir, cliDir: dirs.cliDir }), {
    timeoutMs: RETIRE_MS,
    env: launcherEnv(proc.platform),
  });
  /** @type {StartAttempt} */
  const attempt = { port, token, startedAt: Date.now(), promise };
  promise.then(
    (result) => ended.set(attempt, { result }),
    (error) => ended.set(attempt, { error }),
  );
  return attempt;
}

/** @param {StartAttempt} attempt */
function watch(attempt) {
  attempt.promise.then(
    (result) => {
      if (running !== attempt) return;
      running = null;
      activeProgress = null;
      const notice = crashNotice(result.stdout, result.stderr, result.exitCode, attempt.token);
      // The log keeps the whole output of the crash; the panel keeps the tail.
      const detail = failureDetail(`${result.stdout}\n${result.stderr}`, result.exitCode, attempt.token);
      listener?.({ kind: 'stopped', detail, notice });
    },
    (error) => {
      if (running !== attempt) return;
      running = null;
      activeProgress = null;
      // The server retires on its own timer, and a panel on screen starts the next one.
      if (retired(attempt.startedAt, Date.now())) {
        listener?.({ kind: 'retired' });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (/unloaded/.test(message)) return;
      listener?.({ kind: 'stopped', detail: scrub(message, attempt.token) });
    },
  );
}

/**
 * @param {number} port
 * @returns {Promise<boolean>}
 */
async function answering(port) {
  try {
    const response = await fetch(versionUrl(port));
    return versionReady(response.status);
  } catch (error) {
    if (isNotGranted(error)) throw error;
    return false;
  }
}

/**
 * @param {import('gpui-kit').AsyncContext} cx
 * @param {number} ms
 */
function sleep(cx, ms) {
  return new Promise((resolve) => {
    cx.timer.after(ms, () => resolve());
  });
}

/**
 * @returns {Promise<{ dataDir: string, cliDir: string, bundle: string, pluginDir: string }>}
 */
async function serverDirs() {
  const folders = serverFolders(proc.dataDir);
  const bundle = bundleDir(proc.dataDir);
  await mkdir(folders.dataDir, { recursive: true });
  await mkdir(folders.cliDir, { recursive: true });
  // The bundle folder is created right before extraction, so `system` mode leaves no empty `codium/`.
  return { ...folders, bundle, pluginDir: proc.dataDir };
}

/**
 * @param {unknown} error
 * @returns {import('./server.js').FailureKind}
 */
export function kindOf(error) {
  if (error instanceof StartFailure) return error.kind;
  return isNotGranted(error) ? 'denied' : 'start';
}

/** @param {unknown} error */
export function detailOf(error) {
  return error instanceof StartFailure ? error.detail : error instanceof Error ? error.message : String(error);
}

/**
 * The output-backed line a failed start carries, when it has one. A start that ended shows its exit
 * code and last lines here; every other failure uses `panelText(kind)`.
 * @param {unknown} error
 * @returns {string | undefined}
 */
export function noticeOf(error) {
  return error instanceof StartFailure ? error.notice : undefined;
}
