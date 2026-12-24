// The one editor server this plugin runs, shared by every panel, and the requests waiting for a panel.
// Server supervision is here; the panel controller that shows the page is in panel.js.

import { randomBytes } from 'crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'fs/promises';
import proc from 'process';
import { download } from 'kagan/downloads';
import { run } from 'kagan/process';
import { changed as sidecarChanged, start as startSidecar, stop as stopSidecar } from 'kagan/sidecar';
import {
  BUNDLED_VERSION,
  archiveArgs,
  assetFor,
  bundleDir,
  launcherEnv,
  needsInstall,
  parseLauncherVersion,
  patchWorkbenchWebviewEndpoint,
} from './bundle.js';
import {
  START_DEADLINE_MS,
  StartFailure,
  awaitStart,
  bringUp,
  connectionToken,
  crashNotice,
  failureDetail,
  isNotGranted,
  outputTail,
  portOrder,
  serveWebArgs,
  serverFolders,
  stopKind,
  versionReady,
  versionUrl,
  watchSidecar,
} from './server.js';
import { DOWNLOADING, EXTRACTING, STARTING, panelText } from './text.js';
import { PENDING_MS, createPending } from './pending.js';

/** @typedef {import('./server.js').StartAttempt} StartAttempt */
/** @typedef {import('./server.js').Ended} Ended */
/** @typedef {import('./server.js').SidecarStatus} SidecarStatus */

/** The latest editor_open per thread, waiting for that thread's panel. @type {import('./pending.js').Pending<import('./open.js').OpenSpec>} */
export const pending = createPending(PENDING_MS);

/** @type {StartAttempt | null} */
let running = null;

/** @type {Promise<StartAttempt> | null} */
let starting = null;

/** @type {Map<StartAttempt, Ended>} */
const ended = new Map();

/** The newest panel, told when the server is ready, restarts or stops. @type {((event: { kind: 'ready' } | { kind: 'restarting' } | { kind: 'progress', status: string } | { kind: 'stopped', detail: string, notice?: string }) => void) | null} */
let listener = null;

/** The latest bundled-install progress, so a sync during a download keeps showing it. @type {string | null} */
let activeProgress = null;

/** Invalidates the status loop and probes of an older start attempt. */
let session = 0;

/** Invalidates a `/version` probe after a crash or another restart. */
let probeTurn = 0;

/** A stop or token cleanup in flight; a new start waits for it. */
let stopping = Promise.resolve();

const INSTALL_KEY = 'installedVersion';

function forgetInstall() {
  localStorage.setItem(INSTALL_KEY, '');
}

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

/** @param {(event: { kind: 'ready' } | { kind: 'restarting' } | { kind: 'progress', status: string } | { kind: 'stopped', detail: string, notice?: string }) => void} notify */
export function listenServer(notify) {
  listener = notify;
}

export function serverRunning() {
  return running !== null;
}

/** Whether a server is running or starting; a context change may use it without starting one. */
export function serverActive() {
  return running !== null || starting !== null;
}

/**
 * The one server, started on first use. The start belongs to the plugin, not to the panel that
 * asked for it, so replacing that view does not cancel the wait.
 * @returns {Promise<StartAttempt>}
 */
export function ensureServer() {
  if (running) return Promise.resolve(running);
  if (starting) return starting;
  starting = (async () => {
    await stopping;
    return boot();
  })().then(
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
      forgetInstall();
      throw error;
    },
  );
  return starting;
}

/**
 * @returns {Promise<StartAttempt>}
 */
async function boot() {
  const dirs = await serverDirs();
  const bundled = await ensureBundled(dirs);
  await patchWebviewEndpoints(dirs.cliDir);
  const saved = Number(localStorage.getItem('port'));
  const outcome = await bringUp({
    ports: portOrder(Number.isInteger(saved) ? saved : null),
    launch: (port) => launch(port, dirs, bundled),
    stop: stopServer,
    clock: startClock(),
    deadlineMs: START_DEADLINE_MS,
  });
  await patchWebviewEndpoints(dirs.cliDir);
  localStorage.setItem('port', String(outcome.server.port));
  return outcome.server;
}

/**
 * Patches every extracted serve-web `workbench.js` under `cliDir/serve-web/<commit>` so built-in
 * webview previews load from `{{uuid}}.localhost:<port>` instead of `vscode-cdn.net`.
 * A marker beside each patched file records the version and file state, so a warm boot reads
 * no workbench while a cleared or refetched commit is patched again.
 * @param {string} cliDir
 */
async function patchWebviewEndpoints(cliDir) {
  const root = `${cliDir}/serve-web`;
  let commits;
  try {
    commits = await readdir(root);
  } catch {
    return;
  }
  for (const commit of commits) {
    const folder = `${root}/${commit}`;
    const file = `${folder}/out/vs/code/browser/workbench/workbench.js`;
    const mark = `${folder}/.kagan-webview-patch`;
    let info = await stat(file).catch(() => null);
    if (!info || !info.isFile()) continue;
    const signature = `${BUNDLED_VERSION}:${info.size}:${Math.trunc(info.mtimeMs)}`;
    const saved = await readFile(mark, 'utf8').catch(() => null);
    if (saved === signature) continue;
    /** @type {string} */
    let source;
    try {
      source = /** @type {string} */ (await readFile(file, 'utf8'));
    } catch {
      continue;
    }
    const patched = patchWorkbenchWebviewEndpoint(source);
    if (patched !== null) {
      await writeFile(file, patched);
      info = await stat(file).catch(() => null);
      if (!info || !info.isFile()) continue;
    }
    const next = `${BUNDLED_VERSION}:${info.size}:${Math.trunc(info.mtimeMs)}`;
    await writeFile(mark, next).catch(() => {});
  }
}

/** @returns {{ now: () => number, sleep: (ms: number) => Promise<void>, listening: (port: number) => Promise<boolean>, ended: (attempt: StartAttempt) => Ended | null }} */
function startClock() {
  return {
    now: () => Date.now(),
    sleep: (ms) => sleep(ms),
    listening: (port) => answering(port),
    ended: (attempt) => ended.get(attempt) ?? null,
  };
}

/**
 * Downloads, verifies and extracts the bundled editor when it is missing or outdated. The
 * installed launcher's own version decides: anything but the pinned version installs again.
 * The staged archive is deleted after a successful extraction.
 * @param {{ dataDir: string, cliDir: string, tokenFile: string, bundle: string, pluginDir: string }} dirs
 * @returns {Promise<import('./bundle.js').BundledAsset>}
 * @throws {StartFailure} with kind `'bundle'` when this machine ships no bundle, or the
 * install did not finish
 */
async function ensureBundled(dirs) {
  const asset = assetFor(proc.platform, proc.arch);
  if (!asset) {
    throw new StartFailure(
      'bundle',
      `no bundled VSCodium editor for ${proc.platform}/${proc.arch}`,
      'No bundled VSCodium editor is available for this computer.',
    );
  }
  const launcherFile = `${dirs.pluginDir.replace(/[\\/]+$/, '')}/${asset.launcher}`;
  if (localStorage.getItem(INSTALL_KEY) === BUNDLED_VERSION && await stat(launcherFile).then(() => true, () => false)) {
    return asset;
  }
  let installed = null;
  try {
    const probe = await run(asset.launcher, ['--version'], { timeoutMs: 15_000 });
    if (probe.exitCode === 0) installed = parseLauncherVersion(probe.stdout);
  } catch (error) {
    // A missing permission is real and must surface as denied, not as a reinstall.
    if (isNotGranted(error)) throw error;
  }
  if (!needsInstall(installed)) {
    localStorage.setItem(INSTALL_KEY, BUNDLED_VERSION);
    return asset;
  }
  try {
    reportProgress(DOWNLOADING);
    await download(asset.url, asset.archive, { sha256: asset.sha256, maxBytes: asset.maxBytes });
    reportProgress(EXTRACTING);
    await mkdir(dirs.bundle, { recursive: true });
    const extract = await run('tar', archiveArgs(asset.archive, dirs.bundle), { cwd: dirs.pluginDir, timeoutMs: 120_000 });
    if (extract.exitCode !== 0) {
      const tail = outputTail(`${extract.stdout}\n${extract.stderr}`, '').join('\n');
      throw new StartFailure('bundle', `the bundled VSCodium editor did not extract (exit code ${extract.exitCode}): ${tail}`);
    }
    await unlink(`${dirs.pluginDir}/${asset.archive}`).catch(() => {});
    localStorage.setItem(INSTALL_KEY, BUNDLED_VERSION);
    reportProgress(STARTING);
  } catch (error) {
    if (error instanceof StartFailure) throw error;
    if (isNotGranted(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new StartFailure('bundle', `could not install the bundled VSCodium editor: ${reason}`);
  }
  return asset;
}

/** @param {unknown} error @returns {StartFailure} */
function startFailure(error) {
  if (error instanceof StartFailure) return error;
  const kind = error !== null && typeof error === 'object' ? /** @type {{ kind?: unknown }} */ (error).kind : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (kind === 'port-busy') return new StartFailure('port', 'another listener answers on the port');
  if (kind === 'invalid') return new StartFailure('invalid', message);
  if (kind === 'not-granted' || isNotGranted(error)) return new StartFailure('denied', message);
  return new StartFailure('start', message);
}

/**
 * @param {number} port
 * @param {{ dataDir: string, cliDir: string, tokenFile: string, bundle: string, pluginDir: string }} dirs
 * @param {import('./bundle.js').BundledAsset} bundled
 * @returns {Promise<StartAttempt>}
 */
async function launch(port, dirs, bundled) {
  const mine = ++session;
  probeTurn += 1;
  ended.clear();
  const token = connectionToken(new Uint8Array(randomBytes(24)));
  let status;
  try {
    await writeFile(dirs.tokenFile, token);
    status = await startSidecar(bundled.launcher, serveWebArgs({ port, tokenFile: dirs.tokenFile, dataDir: dirs.dataDir, cliDir: dirs.cliDir }), {
      port,
      env: launcherEnv(proc.platform),
    });
  } catch (error) {
    await unlink(dirs.tokenFile).catch(() => {});
    throw startFailure(error);
  }
  const attempt = { port, token, startedAt: Date.now() };
  watch(attempt, status, mine).catch(() => {});
  return attempt;
}

/**
 * @param {StartAttempt} attempt
 * @param {SidecarStatus} initial
 * @param {number} mine
 * @returns {Promise<void>}
 */
function watch(attempt, initial, mine) {
  const current = () => mine === session;
  return watchSidecar({
    sidecar: { changed: (afterSeq) => sidecarChanged(afterSeq) },
    initial,
    isCurrent: current,
    isReady: () => running === attempt,
    onEnded: (value) => {
      if (current()) ended.set(attempt, value);
    },
    onRestarting: () => {
      if (!current()) return;
      probeTurn += 1;
      listener?.({ kind: 'restarting' });
    },
    onRunning: () => {
      if (!current()) return;
      ended.delete(attempt);
      if (running !== attempt) return;
      probeAgain(attempt, mine);
    },
    onFailed: (status) => {
      if (!current()) return;
      probeTurn += 1;
      queueStop(removeTokenFile).catch(() => {});
      forgetInstall();
      const kind = stopKind(status);
      if (running !== attempt) return;
      running = null;
      activeProgress = null;
      const notice = kind === 'port'
        ? panelText('port')
        : kind === 'invalid'
          ? panelText('invalid')
          : crashNotice(status.tail, status.exitCode, attempt.token);
      listener?.({
        kind: 'stopped',
        detail: kind === 'crashed'
          ? failureDetail(status.tail, status.exitCode, attempt.token)
          : kind === 'port'
            ? 'another listener answers on the port'
            : 'the bundled VSCodium program could not start',
        notice,
      });
    },
    onStopped: () => {
      if (!current()) return;
      probeTurn += 1;
      queueStop(removeTokenFile).catch(() => {});
      if (running !== attempt) return;
      running = null;
      activeProgress = null;
      listener?.({
        kind: 'stopped',
        detail: 'the editor server stopped',
        notice: panelText('stopped'),
      });
    },
  });
}

/**
 * After a host restart, `running` only means spawned: wait for `/version`, then tell the panel to
 * reload the editor address.
 * @param {StartAttempt} attempt
 * @param {number} mine
 * @returns {Promise<void>}
 */
async function probeAgain(attempt, mine) {
  const turn = ++probeTurn;
  try {
    const ran = await awaitStart(attempt, startClock(), START_DEADLINE_MS);
    if (mine !== session || turn !== probeTurn || running !== attempt) return;
    if (ran.outcome === 'ready') {
      listener?.({ kind: 'ready' });
      return;
    }
    if (ran.outcome === 'timeout') {
      forgetInstall();
      running = null;
      activeProgress = null;
      listener?.({
        kind: 'stopped',
        detail: 'no answer from the server before the deadline',
        notice: panelText('timeout'),
      });
      await stopServer().catch(() => {});
    }
  } catch (error) {
    if (mine !== session || turn !== probeTurn || running !== attempt) return;
    forgetInstall();
    const message = error instanceof Error ? error.message : String(error);
    running = null;
    activeProgress = null;
    listener?.({
      kind: 'stopped',
      detail: message,
      notice: panelText(isNotGranted(error) ? 'denied' : 'start'),
    });
    await stopServer().catch(() => {});
  }
}

async function removeTokenFile() {
  try {
    await unlink(serverFolders(proc.dataDir).tokenFile);
  } catch {
    // The token file may already be gone, or the plugin may be unloading.
  }
}

/**
 * Runs a stop or token cleanup after any already queued, and makes a new start wait for it.
 * @param {() => Promise<void>} task
 */
function queueStop(task) {
  const next = stopping.then(task);
  stopping = next.catch(() => {});
  return next;
}

export function stopServer() {
  return queueStop(async () => {
    try {
      await stopSidecar();
    } catch (error) {
      const kind = error !== null && typeof error === 'object' ? /** @type {{ kind?: unknown }} */ (error).kind : undefined;
      if (kind !== 'unloaded') throw error;
    } finally {
      await removeTokenFile();
    }
  });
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
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * @returns {Promise<{ dataDir: string, cliDir: string, tokenFile: string, bundle: string, pluginDir: string }>}
 */
async function serverDirs() {
  const folders = serverFolders(proc.dataDir);
  const bundle = bundleDir(proc.dataDir);
  await mkdir(folders.dataDir, { recursive: true });
  await mkdir(folders.cliDir, { recursive: true });
  // The bundle folder is created right before extraction.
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
