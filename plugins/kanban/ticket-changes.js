// @ts-check
// In-process change notifications for ticket writes. Listeners run after the write commits and
// must not make a write fail, so emit swallows listener errors.
const listeners = new Set();

/** @param {(change: any) => void | Promise<void>} listener */
export function onTicketChange(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** @param {any} change */
export function emitTicketChange(change) {
  for (const listener of [...listeners]) {
    try {
      const result = listener(change);
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // A listener is an observer of a committed write; it must not undo or fail it.
    }
  }
}
