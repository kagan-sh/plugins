// @ts-check
// The panel's own page: shows the server status and offers Try again after a failure.
// The plugin loads the editor address into this panel once the server answers.

/** @typedef {{ textContent: string }} Row */
/** @typedef {{ replaceChildren: (...nodes: Row[]) => void }} StatusElement */
/** @typedef {{ hidden: boolean, disabled: boolean }} ButtonElement */
/**
 * @typedef {{
 *   statusEl: StatusElement | null,
 *   tryAgainEl: ButtonElement | null,
 *   createRow: () => Row,
 *   request: (message: unknown) => Promise<unknown>,
 *   onKagan: (handler: (event: { detail?: unknown }) => void) => void,
 *   onClick: (element: ButtonElement, handler: () => void) => void,
 * }} PageSeams
 */

/** @param {PageSeams} seams */
export function createPage(seams) {
  const { statusEl, tryAgainEl, createRow, request } = seams;

  /** @param {unknown} state */
  function paint(state) {
    if (!state || typeof state !== 'object' || !statusEl || !tryAgainEl) return;
    const { lines, failed, busy } = /** @type {{ lines?: unknown, failed?: unknown, busy?: unknown }} */ (state);
    const rows = (Array.isArray(lines) ? lines : []).map((line) => {
      const row = createRow();
      row.textContent = String(line);
      return row;
    });
    statusEl.replaceChildren(...rows);
    tryAgainEl.hidden = failed !== true;
    tryAgainEl.disabled = busy === true;
  }

  /** @param {unknown} error */
  function showError(error) {
    if (!statusEl) return;
    const row = createRow();
    row.textContent = String(error);
    statusEl.replaceChildren(row);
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
    statusEl: /** @type {HTMLElement | null} */ (document.getElementById('vscodium-status')),
    tryAgainEl: /** @type {HTMLButtonElement | null} */ (document.getElementById('try-again')),
    createRow: () => document.createElement('div'),
    request: (message) => window.kagan.request(message),
    onKagan: (handler) => window.addEventListener('kagan', /** @type {EventListener} */ (handler)),
    onClick: (element, handler) => element.addEventListener('click', handler),
  });
}
