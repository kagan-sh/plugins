// @ts-check
// Shared controller for a panel page's plugin side: coalesced state pushes,
// serialized refreshes and busy actions. Nothing polls.
import { post } from "kagan/panel";

/** @param {unknown} error */
export const errorText = (error) => error instanceof Error ? error.message : String(error);

/**
 * @param {object} options
 * @param {string} options.panel
 * @param {{ busy: boolean, error: string }} options.state
 * @param {() => any} options.snapshot
 * @param {() => Promise<void>} options.refresh
 * @param {() => void} [options.before]
 */
export function panelController({ panel, state, snapshot, refresh, before = () => {} }) {
  let pushQueued = false;
  let refreshing = false;
  let dirty = false;

  /** @param {any} message */
  const send = (message) => {
    void post(panel, message).catch(() => {});
  };

  const schedulePush = () => {
    if (pushQueued) return;
    pushQueued = true;
    Promise.resolve().then(() => {
      pushQueued = false;
      send({ type: "state", state: snapshot() });
    });
  };

  const scheduleRefresh = () => {
    if (refreshing) { dirty = true; return; }
    refreshing = true;
    void (async () => {
      try {
        do {
          dirty = false;
          await refresh();
          schedulePush();
        } while (dirty);
      } catch (error) {
        state.error = errorText(error);
        schedulePush();
      } finally {
        refreshing = false;
      }
    })();
  };

  /** @param {() => Promise<any>} fn */
  const finish = async (fn) => {
    let ok = true;
    let error = "";
    try {
      await fn();
      await refresh();
    } catch (caught) {
      ok = false;
      error = errorText(caught);
      state.error = error;
    }
    state.busy = false;
    return { ok, error };
  };

  /** @param {() => Promise<any>} fn */
  const act = async (fn) => {
    if (state.busy) return { ok: false, busy: true, state: snapshot() };
    state.busy = true;
    state.error = "";
    before();
    const { ok } = await finish(fn);
    const current = snapshot();
    schedulePush();
    return ok ? { ok: true, state: current } : { ok: false, error: state.error, state: current };
  };

  /** @param {() => Promise<any>} fn @param {Record<string, any>} meta */
  const actBackground = (fn, meta) => {
    if (state.busy) return;
    state.busy = true;
    state.error = "";
    before();
    schedulePush();
    void finish(fn).then(({ ok, error }) => {
      schedulePush();
      send({ type: "result", ...meta, ok, error: error || undefined });
    });
  };

  return { send, schedulePush, scheduleRefresh, act, actBackground };
}
