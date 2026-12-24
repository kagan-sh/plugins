// @ts-check
// The panel state machine: what the panel shows and how page and server events change it.
// Host calls come in as seams, so every branch runs under node --test.

import { editorPageUrl } from './page.js';
import { panelRequest, pinState } from './target.js';
import { NO_THREAD, RESTARTING, STARTING, panelText, plainError, statusLines } from './text.js';

const PANEL = 'open';

/** @typedef {import('./target.js').TargetState} TargetState */
/** @typedef {{ threadId: string | null, folder: string }} Target */
/** @typedef {{ threadId: string, folder: string, url: string, token: string, open: import('./open.js').OpenSpec | null }} Shown */
/** @typedef {import('./pending.js').Pending<import('./open.js').OpenSpec>} PendingQueue */
/** @typedef {{ port: number, token: string }} ServerInfo */
/** @typedef {{ kind: 'ready' } | { kind: 'restarting' } | { kind: 'progress', status: string } | { kind: 'stopped', detail: string, notice?: string }} ServerEvent */
/** @typedef {{ lines: string[], failed: boolean, busy: boolean }} ViewState */
/**
 * @typedef {{
 *   context: () => { threadId?: string | null, projectId?: string | null, props?: unknown },
 *   log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void,
 *   onContextChanged: () => Promise<unknown>,
 *   load: (panelId: string, url: string | null) => Promise<void>,
 *   post: (panelId: string, message: unknown) => Promise<void>,
 *   ensureServer: () => Promise<ServerInfo>,
 *   startStatus: () => string | null,
 *   kindOf: (error: unknown) => import('./server.js').FailureKind,
 *   detailOf: (error: unknown) => string,
 *   noticeOf: (error: unknown) => string | undefined,
 *   pending: PendingQueue,
 *   serverActive: () => boolean,
 *   threadFolder: (threadId: string) => Promise<string>,
 * }} PanelSeams
 */

/** @param {PanelSeams} seams */
export function createPanel(seams) {
  /** @type {TargetState} */
  let targets = { pin: null, honoured: '' };
  let status = STARTING;
  let failed = false;
  let busy = false;
  let generation = 0;
  /** @type {Shown | null} */
  let shown = null;

  /** The address the live page shows, or '' while it shows its own HTML. */
  let loadedUrl = '';

  /** Set while returning to the panel's own HTML, so that load shows the state instead of retrying. */
  let skipNextReadySync = false;

  /** @returns {ViewState} */
  function viewState() {
    return { lines: statusLines(status), failed, busy };
  }

  function publish() {
    if (loadedUrl) return;
    seams.post(PANEL, viewState()).catch(() => {});
  }

  /** Returns the panel to its own HTML page (or leaves it there), then sends the current state. */
  async function showOwnPage() {
    if (!loadedUrl) {
      publish();
      return;
    }
    loadedUrl = '';
    skipNextReadySync = true;
    try {
      await seams.load(PANEL, null);
    } catch {
      // The panel closed; its next page asks for the state again.
      skipNextReadySync = false;
    }
    publish();
  }

  /**
   * @template T
   * @param {Promise<T>} promise
   * @returns {Promise<{ value: T } | { error: unknown }>}
   */
  async function settle(promise) {
    try {
      return { value: await promise };
    } catch (error) {
      return { error };
    }
  }

  /**
   * Shows a failure instead of the page. It takes a generation, so a sync still waiting on the
   * server cannot paint over it with a page from a process that has stopped.
   * @param {import('./server.js').FailureKind} kind
   * @param {string} detail
   * @param {string} [notice] the line to show, when the failure has one a person can act on
   */
  async function showFailure(kind, detail, notice = panelText(kind)) {
    generation += 1;
    seams.log('error', detail || kind);
    shown = null;
    failed = true;
    busy = false;
    status = notice;
    await showOwnPage();
  }

  /** @param {string} text */
  async function idle(text) {
    shown = null;
    failed = false;
    busy = false;
    status = text;
    await showOwnPage();
  }

  /**
   * The folder to show: the one this panel was opened for, while it lasts, else the shown thread's.
   * @returns {Promise<Target | null>}
   */
  async function resolveTarget() {
    const current = seams.context();
    const threadId = current.threadId ?? null;
    targets = pinState(targets, panelRequest(current.props), threadId);
    if (targets.pin) return { threadId, folder: targets.pin.folder };
    if (!threadId) return null;
    return { threadId, folder: await seams.threadFolder(threadId) };
  }

  /**
   * The target, or why there is none. A failure is shown here, once, for both attempts.
   * @param {{ value: Target | null } | { error: unknown }} result
   * @returns {Promise<Target | null>}
   */
  async function settleTarget(result) {
    if ('error' in result) {
      await showFailure('folder', plainError(result.error));
      return null;
    }
    if (result.value) return result.value;
    await idle(NO_THREAD);
    return null;
  }

  /**
   * Shows `url` in the panel's page unless it already shows it. A new open request loads again
   * even at the same address, so the editor takes the file the request names.
   * @param {string} url
   * @param {boolean} force
   * @returns {Promise<boolean>}
   */
  async function showEditorUrl(url, force) {
    if (!force && loadedUrl === url) return true;
    try {
      await seams.load(PANEL, url);
    } catch {
      return false;
    }
    loadedUrl = url;
    return true;
  }

  /** Whether the panel still has a page open; loading its own HTML is harmless while it shows it. */
  async function panelOpen() {
    try {
      await seams.load(PANEL, null);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @param {{ probe?: boolean }} [options]
   * @returns {Promise<void>}
   */
  async function sync(options = {}) {
    const turn = ++generation;
    const fresh = () => turn === generation;
    // A context change can wake this plugin while its panel is closed. Only a page that is open
    // may start the editor server.
    if (options.probe && !seams.serverActive()) {
      if (!(await panelOpen()) || !fresh()) return;
    }
    const target = async () => {
      const result = await settle(resolveTarget());
      if (!fresh()) return null;
      return settleTarget(result);
    };
    const first = await target();
    if (!first || !fresh()) return;
    failed = false;
    if (!loadedUrl) {
      busy = true;
      // An install in flight reports its own progress; a sync must not paint STARTING over it.
      status = seams.startStatus() ?? STARTING;
      publish();
    }
    const server = await settle(seams.ensureServer());
    if (!fresh()) return;
    if ('error' in server) {
      await showFailure(seams.kindOf(server.error), seams.detailOf(server.error), seams.noticeOf(server.error));
      return;
    }
    const current = await target();
    if (!current) return;
    const threadId = current.threadId ?? '';
    // Only the thread on screen takes its request; another thread's stays queued for its own view.
    const spec = threadId ? seams.pending.take(threadId) : null;
    const last = shown !== null && shown.threadId === threadId && shown.folder === current.folder
      ? shown
      : null;
    // The same page stays on screen, and the file it was opened at stays with it. A new server has a
    // new token, so its page is built again.
    const open = spec ?? last?.open ?? null;
    let url;
    try {
      url = last !== null && last.token === server.value.token && !spec
        ? last.url
        : editorPageUrl({
          port: server.value.port,
          token: server.value.token,
          folder: current.folder,
          file: open?.path,
          line: open?.line,
          column: open?.column,
        });
    } catch (error) {
      if (spec && threadId) seams.pending.put(threadId, spec);
      await showFailure('folder', plainError(error));
      return;
    }
    if (!fresh()) {
      if (spec && threadId) seams.pending.put(threadId, spec);
      return;
    }
    const loaded = await showEditorUrl(url, spec !== null);
    if (!loaded) {
      // The panel closed between steps: keep the queued request for when it is shown again.
      if (spec && threadId) seams.pending.put(threadId, spec);
      busy = false;
      loadedUrl = '';
      shown = null;
      return;
    }
    shown = { threadId, folder: current.folder, url, token: server.value.token, open };
    failed = false;
    busy = false;
    status = '';
  }

  /**
   * A page job from ui/open.html: it asks for the current state on load, or retries a failed start.
   * The sync runs in the background so the ten-second page job never waits on the editor server.
   * @param {{ message?: unknown }} job
   * @returns {Promise<ViewState>}
   */
  function onPage(job) {
    const message = job.message !== null && typeof job.message === 'object'
      ? /** @type {{ type?: unknown }} */ (job.message)
      : {};
    if (message.type === 'ready') {
      loadedUrl = '';
      if (skipNextReadySync) {
        skipNextReadySync = false;
        publish();
      } else {
        sync().catch(() => {});
      }
      return Promise.resolve(viewState());
    }
    if (message.type === 'retry') {
      if (!busy) {
        skipNextReadySync = false;
        failed = false;
        shown = null;
        status = STARTING;
        if (loadedUrl) showOwnPage().catch(() => {});
        else publish();
        sync().catch(() => {});
      }
      return Promise.resolve(viewState());
    }
    return Promise.reject(new Error(`Unknown page message ${String(message.type)}`));
  }

  /** Follows the thread on screen while the panel is open. */
  async function watchContext() {
    for (;;) {
      try {
        await seams.onContextChanged();
      } catch {
        // The plugin unloaded, so the host has no more context changes to send.
        return;
      }
      await sync({ probe: true }).catch(() => {});
    }
  }

  /**
   * @param {ServerEvent} event
   * @returns {Promise<void>}
   */
  async function serverEvent(event) {
    if (event.kind === 'stopped') {
      await showFailure('stopped', event.detail, event.notice);
      return;
    }
    // A download or extraction reports itself; the waiting sync must not paint STARTING over it.
    if (event.kind === 'progress') {
      if (!loadedUrl) {
        busy = true;
        status = event.status;
        publish();
      }
      return;
    }
    // A crashed server is restarted by the host, so the panel says it is starting again meanwhile.
    if (event.kind === 'restarting') {
      failed = false;
      busy = true;
      status = RESTARTING;
      await showOwnPage();
      return;
    }
    await sync().catch(() => {});
  }

  return { onPage, sync, watchContext, serverEvent };
}
