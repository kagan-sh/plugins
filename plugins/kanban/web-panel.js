// @ts-check
// Shared controller for a panel page's plugin side: coalesced state pushes,
// serialized refreshes and busy actions. Nothing polls.
import { log } from "kagan/host";
import { post } from "kagan/panel";

/** kagan refuses a message to a page with more bytes than this. */
const MESSAGE_LIMIT = 1024 * 1024;

/** @param {unknown} error */
export const errorText = (error) => error instanceof Error ? error.message : String(error);

/**
 * @param {object} options
 * @param {string} options.panel
 * @param {{ busy: boolean, error: string, attached: boolean }} options.state
 * @param {() => any} options.snapshot
 * @param {() => Promise<void>} options.refresh
 * @param {() => void} [options.before]
 */
export function panelController({ panel, state, snapshot, refresh, before = () => {} }) {
  let pushQueued = false;
  let refreshing = false;
  let dirty = false;
  let notifyNext = true;
  let refreshAfterBusy = false;
  let heldError = "";
  /** @type {(() => void)[]} */
  let waiters = [];

  /** @param {any} message */
  const send = (message) => {
    void post(panel, message).catch((error) => {
      // A closed page is left alone until it asks again. An open page that was sent too much still gets the next state.
      if (new TextEncoder().encode(JSON.stringify(message)).length < MESSAGE_LIMIT) state.attached = false;
      else log("warn", `Couldn't update ${panel}: ${errorText(error)}`);
    });
  };

  const schedulePush = () => {
    if (pushQueued) return;
    pushQueued = true;
    Promise.resolve().then(() => {
      pushQueued = false;
      if (state.attached) send({ type: "state", state: snapshot() });
    });
  };

  const startRefresh = (notify = true) => {
    if (refreshing) {
      dirty = true;
      if (notify) notifyNext = true;
      return;
    }
    notifyNext = notify;
    refreshing = true;
    void (async () => {
      try {
        do {
          dirty = false;
          const notifyPass = notifyNext;
          notifyNext = false;
          await refresh();
          if (heldError) state.error = heldError;
          if (notifyPass) schedulePush();
        } while (dirty);
      } catch (error) {
        state.error = heldError || errorText(error);
        schedulePush();
      } finally {
        refreshing = false;
        const done = waiters;
        waiters = [];
        for (const resolve of done) resolve();
      }
    })();
  };

  const scheduleRefresh = () => {
    if (!state.attached) return;
    if (state.busy) { refreshAfterBusy = true; return; }
    startRefresh(true);
  };

  const refreshNow = (notify = true) => {
    if (!state.attached) return Promise.resolve();
    return new Promise((resolve) => {
      waiters.push(() => resolve(undefined));
      if (refreshing) {
        dirty = true;
        if (notify) notifyNext = true;
      } else {
        startRefresh(notify);
      }
    });
  };

  const finish = async (fn) => {
    let ok = true;
    let error = "";
    try {
      await fn();
      refreshAfterBusy = false;
      await refreshNow(false);
    } catch (caught) {
      ok = false;
      error = errorText(caught);
      state.error = error;
      heldError = error;
    }
    state.busy = false;
    if (refreshAfterBusy) {
      refreshAfterBusy = false;
      await refreshNow(true);
    }
    return { ok, error };
  };

  /** @param {() => Promise<any>} fn @param {{ keepMessages?: boolean }} [options] keepMessages: leave the last action's error and note on screen */
  const act = async (fn, { keepMessages = false } = {}) => {
    if (state.busy) return { ok: false, busy: true, state: snapshot() };
    state.busy = true;
    if (!keepMessages) {
      clearError();
      before();
    }
    const { ok } = await finish(fn);
    const current = snapshot();
    return ok ? { ok: true, state: current } : { ok: false, error: state.error, state: current };
  };

  /** @param {() => Promise<any>} fn @param {Record<string, any>} meta */
  const actBackground = (fn, meta) => {
    if (state.busy) return;
    state.busy = true;
    state.error = "";
    heldError = "";
    before();
    schedulePush();
    void finish(fn).then(({ ok, error }) => {
      schedulePush();
      send({ type: "result", ...meta, ok, error: error || undefined });
    });
  };

  const clearError = () => {
    state.error = "";
    heldError = "";
  };

  const dismissError = () => {
    clearError();
    schedulePush();
  };

  return { send, schedulePush, scheduleRefresh, refreshNow, act, actBackground, clearError, dismissError };
}
