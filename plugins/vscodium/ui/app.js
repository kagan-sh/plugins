// @ts-check
// The panel's own page: shows the server status and offers Try again after a failure.
// The plugin loads the editor address into this panel once the server answers.

/** @typedef {{ textContent: string, className?: string }} Row */
/** @typedef {{ replaceChildren: (...nodes: Row[]) => void, focus?: () => void }} StatusElement */
/** @typedef {{ hidden: boolean, disabled: boolean, focus?: () => void }} ButtonElement */
/** @typedef {{ dataset: { status: string } }} StateElement */
/**
 * @typedef {{
 *   statusEl: StatusElement | null,
 *   tryAgainEl: ButtonElement | null,
 *   stateEl?: StateElement | null,
 *   activeElement?: () => unknown,
 *   createRow: () => Row,
 *   request: (message: unknown) => Promise<unknown>,
 *   onKagan: (handler: (event: { detail?: unknown }) => void) => void,
 *   onClick: (element: ButtonElement, handler: () => void) => void,
 * }} PageSeams
 */

/** @param {PageSeams} seams */
export function createPage(seams) {
  const { statusEl, tryAgainEl, stateEl, createRow, request } = seams;
  let lastState = '';
  let returnFocus = false;

  /** @param {unknown} state */
  function paint(state) {
    if (!state || typeof state !== 'object' || !statusEl || !tryAgainEl) return;
    const { lines, failed, busy } = /** @type {{ lines?: unknown, failed?: unknown, busy?: unknown }} */ (state);
    const list = (Array.isArray(lines) ? lines : []).map((line) => String(line));
    const signature = `${failed === true}\0${busy === true}\0${list.join('\0')}`;
    if (signature === lastState) return;
    lastState = signature;
    const rows = list.map((line, index) => {
      const row = createRow();
      row.textContent = line;
      row.className = index === 0 ? 'vscodium-title' : 'vscodium-detail';
      return row;
    });
    const showButton = failed === true;
    const hadFocus = seams.activeElement?.() === tryAgainEl;
    statusEl.replaceChildren(...rows);
    tryAgainEl.hidden = !showButton;
    tryAgainEl.disabled = busy === true;
    if (!showButton && hadFocus) {
      returnFocus = true;
      statusEl.focus?.();
    } else if (showButton && returnFocus) {
      returnFocus = false;
      if (!seams.activeElement || seams.activeElement() === statusEl) tryAgainEl.focus?.();
    }
    if (stateEl) stateEl.dataset.status = failed === true ? 'error' : busy === true ? 'starting' : 'idle';
  }

  /** @param {unknown} error */
  function showError(error) {
    if (!statusEl) return;
    const message = error instanceof Error ? error.message : String(error);
    const stopped = /unloaded|not loaded|not running/i.test(message);
    const title = createRow();
    title.textContent = stopped ? 'VSCodium is not running.' : 'VSCodium is not answering.';
    title.className = 'vscodium-title';
    const detail = createRow();
    detail.textContent = stopped
      ? 'Close this panel, then open it again to reload the plugin.'
      : 'Close this panel and open it again. If it still fails, reload the plugin in Settings → Plugins.';
    detail.className = 'vscodium-detail';
    const hadFocus = tryAgainEl !== null && seams.activeElement?.() === tryAgainEl;
    statusEl.replaceChildren(title, detail);
    lastState = '';
    if (tryAgainEl) {
      tryAgainEl.hidden = stopped;
      tryAgainEl.disabled = false;
    }
    if (stopped && hadFocus) {
      returnFocus = false;
      statusEl.focus?.();
    }
    if (stateEl) stateEl.dataset.status = 'error';
  }

  seams.onKagan((event) => paint(event.detail));

  if (tryAgainEl) {
    seams.onClick(tryAgainEl, () => {
      request({ type: 'retry' }).then(paint, showError);
    });
  }

  request({ type: 'ready' }).then(paint, showError);

  return { paint, showError };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined' && 'kagan' in window) {
  createPage({
    statusEl: /** @type {any} */ (document.getElementById('vscodium-status')),
    tryAgainEl: /** @type {any} */ (document.getElementById('try-again')),
    stateEl: /** @type {any} */ (document.getElementById('vscodium-state')),
    activeElement: () => document.activeElement,
    createRow: () => document.createElement('div'),
    request: (message) => window.kagan.request(message),
    onKagan: (handler) => window.addEventListener('kagan', /** @type {EventListener} */ (handler)),
    onClick: (element, handler) => /** @type {any} */ (element).addEventListener('click', handler),
  });
}
