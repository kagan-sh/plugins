// @ts-check
// In-process change notifications for ticket writes and live gate transitions. Listeners run after
// the write commits and must not make a write fail, so emit swallows listener errors.
const listeners = new Set();
const transitionListeners = new Set();

/** @param {Set<(value: any) => void | Promise<void>>} set @param {(value: any) => void | Promise<void>} listener */
function subscribe(set, listener) {
  set.add(listener);
  return () => { set.delete(listener); };
}

/** @param {Set<(value: any) => void | Promise<void>>} set @param {any} value */
function emit(set, value) {
  for (const listener of [...set]) {
    try {
      const result = listener(value);
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // A listener is an observer of a committed write; it must not undo or fail it.
    }
  }
}

/** @param {(change: any) => void | Promise<void>} listener */
export function onTicketChange(listener) {
  return subscribe(listeners, listener);
}

/** @param {any} change */
export function emitTicketChange(change) {
  emit(listeners, change);
}

/** @param {(transition: any) => void | Promise<void>} listener */
export function onTransition(listener) {
  return subscribe(transitionListeners, listener);
}

/** @param {any} transition */
export function emitTransition(transition) {
  emit(transitionListeners, transition);
}
