// @ts-check
// The ACP Registry page: draws the catalog the plugin sends and forwards row
// actions. The page asks once for state and then listens for full state
// pushes; it never polls.

import { errorText } from '../lib/error.js';
import { FILTERS, viewModel } from '../lib/view.js';

/** @typedef {import('../lib/registry.js').Agent} Agent */
/** @typedef {import('../lib/registry.js').ProgramEntry} ProgramEntry */
/** @typedef {import('../lib/view.js').FilterId} FilterId */
/** @typedef {import('../lib/view.js').RowModel} RowModel */
/** @typedef {import('../lib/view.js').ViewModel} ViewModel */
/** @typedef {{ rev: number, agents: Agent[], programs: ProgramEntry[] | null,
 *   programsFailed: boolean, loading: boolean, error: string, errorTitle: string,
 *   busy: Record<string, string> }} State */

/** @type {State} */
let state = {
  rev: -1,
  agents: [],
  programs: null,
  programsFailed: false,
  loading: true,
  error: '',
  errorTitle: '',
  busy: {},
};
/** @type {string} */
let query = '';
/** @type {FilterId} */
let filter = 'all';
/** @type {string} */
let requestError = '';
/** @type {string} */
let renderedNotices = '';

/** @type {Map<string, { key: string, node: HTMLElement }>} */
const rowCache = new Map();

const summary = /** @type {HTMLElement} */ (document.getElementById('registry-summary'));
const refresh = /** @type {HTMLButtonElement} */ (document.getElementById('registry-refresh'));
const search = /** @type {HTMLInputElement} */ (document.getElementById('registry-search'));
const searchHint = /** @type {HTMLElement} */ (document.getElementById('registry-search-hint'));
const filters = /** @type {HTMLElement} */ (document.getElementById('registry-filters'));
const notices = /** @type {HTMLElement} */ (document.getElementById('registry-notices'));
const list = /** @type {HTMLElement} */ (document.getElementById('registry-list'));
const live = /** @type {HTMLElement} */ (document.getElementById('registry-live'));

/** @type {Map<string, HTMLButtonElement>} */
const filterButtons = new Map();
for (const entry of FILTERS) {
  const node = document.createElement('button');
  node.type = 'button';
  node.id = `registry-filter-${entry.id}`;
  node.className = 'kagan-button filter';
  node.textContent = entry.label;
  node.dataset.focusKey = node.id;
  node.addEventListener('click', () => {
    filter = entry.id;
    render();
  });
  filterButtons.set(entry.id, node);
  filters.append(node);
}

refresh.addEventListener('click', () => {
  if (state.loading) return;
  send({ type: 'refresh' });
});

search.addEventListener('input', () => {
  query = search.value;
  render();
});

search.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && (search.value || query || filter !== 'all')) {
    event.preventDefault();
    event.stopPropagation();
    clearFilters(false);
  }
});

/** @param {EventTarget | null} target */
function isTyping(target) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

window.addEventListener(
  'keydown',
  (event) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === '/') {
      if (event.repeat || isTyping(event.target)) return;
      event.preventDefault();
      search.focus();
      return;
    }
    if (event.key === 'Escape' && !isTyping(event.target) && (query || filter !== 'all')) {
      event.preventDefault();
      event.stopPropagation();
      clearFilters(false);
    }
  },
  true,
);

/**
 * @param {boolean} focusSearch
 */
function clearFilters(focusSearch) {
  query = '';
  filter = 'all';
  search.value = '';
  render();
  if (focusSearch) search.focus();
}

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** @param {unknown} value @returns {value is State} */
function isState(value) {
  if (!value || typeof value !== 'object') return false;
  const candidate = /** @type {Record<string, unknown>} */ (value);
  return (
    typeof candidate.rev === 'number' &&
    Array.isArray(candidate.agents) &&
    (candidate.programs === null || Array.isArray(candidate.programs)) &&
    typeof candidate.programsFailed === 'boolean' &&
    typeof candidate.busy === 'object' &&
    candidate.busy !== null &&
    !Array.isArray(candidate.busy) &&
    typeof candidate.loading === 'boolean' &&
    typeof candidate.error === 'string' &&
    typeof candidate.errorTitle === 'string'
  );
}

/** @param {State} next */
function accept(next) {
  if (next.rev < state.rev) return;
  state = next;
  requestError = '';
  render();
}

/** @param {unknown} message */
function send(message) {
  requestError = '';
  window.kagan.request(message).catch((error) => {
    requestError = errorText(error);
    render();
  });
}

/** @param {ViewModel} model */
function render(model = viewModel({ agents: state.agents, programs: state.programs, query, filter, busy: state.busy })) {
  summary.textContent = model.summary;
  const refreshLabel = state.loading ? 'Refreshing…' : 'Refresh';
  if (refresh.textContent !== refreshLabel) refresh.textContent = refreshLabel;
  if (state.loading) refresh.setAttribute('aria-disabled', 'true');
  else refresh.removeAttribute('aria-disabled');
  refresh.setAttribute('aria-busy', state.loading ? 'true' : 'false');
  refresh.title = state.loading ? 'Refreshing agent list' : 'Refresh agent list';
  searchHint.hidden = query.length > 0;
  for (const entry of model.filters) {
    const node = filterButtons.get(entry.id);
    if (!node) continue;
    node.setAttribute('aria-pressed', entry.selected ? 'true' : 'false');
  }
  let liveText = '';
  if (state.loading) {
    liveText = 'Refreshing agent list.';
  } else {
    const busyId = Object.keys(state.busy)[0];
    if (busyId) {
      const row = model.rows.find((entry) => entry.id === busyId);
      const verb = state.busy[busyId] === 'remove' ? 'Removing' : row?.showUpdate ? 'Updating' : 'Adding';
      liveText = `${verb} ${row?.name ?? busyId}.`;
    }
  }
  if (live.textContent !== liveText) live.textContent = liveText;
  renderNotices(model);
  renderRows(model);
}

/** @param {ViewModel} model */
function renderNotices(model) {
  /** @type {Array<[string, string?, string?, boolean?]>} */
  const alerts = [];
  if (requestError) {
    alerts.push([
      'registry-request-error',
      'The plugin did not answer',
      `${requestError}. Reopen this page and try again.`,
      false,
    ]);
  }
  if (state.loading && state.agents.length === 0) {
    alerts.push(['loading']);
  } else if (state.error && state.agents.length === 0) {
    alerts.push(['registry-error', state.errorTitle || 'Could not load agents', state.error, false]);
  } else {
    if (state.error) {
      alerts.push(['registry-stale', state.errorTitle || 'Could not refresh', state.error, false]);
    }
    if (state.programsFailed) {
      alerts.push([
        'registry-programs',
        'Could not list saved programs',
        state.programs
          ? 'What is installed may have changed. Press Refresh to try again.'
          : 'Add, Update and Remove are hidden until this works. Press Refresh to try again.',
        false,
      ]);
    }
    if (model.rows.length === 0) {
      const canClear = state.agents.length > 0 && (query.trim() !== '' || filter !== 'all');
      alerts.push(['empty', model.empty, '', canClear]);
    }
  }
  const key = JSON.stringify(alerts);
  if (key === renderedNotices) return;
  renderedNotices = key;
  const nodes = [];
  for (const item of alerts) {
    if (item[0] === 'loading') {
      const row = el('div', 'loading-row');
      const status = el('span', 'kagan-status', 'Loading agents…');
      status.dataset.status = 'starting';
      row.append(status);
      nodes.push(row);
    } else if (item[0] === 'empty') {
      const empty = el('div', 'kagan-empty');
      empty.id = 'registry-empty';
      empty.append(el('div', 'empty-text', item[1] ?? ''));
      if (item[3]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'kagan-button empty-action';
        button.textContent = 'Clear search and filters';
        button.addEventListener('click', () => clearFilters(true));
        empty.append(button);
      }
      nodes.push(empty);
    } else {
      const card = el('div', 'notice error');
      card.id = item[0];
      card.setAttribute('role', 'alert');
      card.append(el('div', 'notice-title', item[1] ?? ''), el('div', 'notice-body', item[2] ?? ''));
      nodes.push(card);
    }
  }
  notices.replaceChildren(...nodes);
}

/**
 * @param {string} id
 * @param {string} label
 * @param {string} name
 * @param {string} className
 * @param {boolean} busy
 * @param {() => void} onClick
 */
function actionButton(id, label, name, className, busy, onClick) {
  const node = document.createElement('button');
  node.type = 'button';
  node.id = id;
  node.className = `kagan-button ${className}`.trim();
  node.textContent = label;
  node.setAttribute('aria-label', name);
  node.title = name;
  node.dataset.focusKey = id;
  if (busy) {
    node.setAttribute('aria-disabled', 'true');
    node.setAttribute('aria-busy', 'true');
  }
  node.addEventListener('click', () => {
    if (node.getAttribute('aria-disabled') === 'true') return;
    onClick();
  });
  return node;
}

/** @param {RowModel} row */
function rowNode(row) {
  const card = el('div', 'agent-row');
  card.id = `registry-card-${row.id}`;
  card.dataset.agent = row.id;
  card.tabIndex = -1;
  card.setAttribute('role', 'listitem');
  if (row.busy) card.setAttribute('aria-busy', 'true');
  const main = el('div', 'agent-main');
  const titleRow = el('div', 'title-row');
  const name = el('div', 'agent-name', row.name);
  name.id = `registry-name-${row.id}`;
  const meta = el('span', 'meta', row.meta);
  meta.title = row.meta;
  titleRow.append(name, meta);
  if (row.pill) {
    titleRow.append(el('span', `kagan-chip pill pill-${row.status}`, row.pill.label));
  }
  main.append(titleRow);
  if (row.description) {
    const description = el('div', 'description', row.description);
    description.id = `registry-desc-${row.id}`;
    description.title = row.description;
    main.append(description);
  }
  row.runs.forEach((run, index) => {
    const wrapper = el('div', 'run');
    wrapper.append(el('span', 'run-label', run.label));
    const line = el('div', 'line command', run.line);
    line.id = index === 0 ? `registry-line-${row.id}` : `registry-line-${row.id}-${index}`;
    wrapper.append(line);
    main.append(wrapper);
  });
  if (row.binaryNote) {
    const note = el('div', 'line', row.binaryNote);
    note.id = `registry-binary-${row.id}`;
    main.append(note);
  }
  if (row.hint) {
    const hint = el('div', 'hint', row.hint);
    hint.id = `registry-hint-${row.id}`;
    main.append(hint);
  }
  const actions = el('div', 'actions');
  actions.id = `registry-actions-${row.id}`;
  if (row.showAdd) {
    actions.append(
      actionButton(
        `registry-add-${row.id}`,
        row.addLabel,
        row.addName,
        '',
        row.busy,
        () => send({ type: 'add', id: row.id, line: row.targetLine }),
      ),
    );
  }
  if (row.showUpdate) {
    actions.append(
      actionButton(
        `registry-update-${row.id}`,
        row.updateLabel,
        row.updateName,
        'primary',
        row.busy,
        () => send({ type: 'add', id: row.id, line: row.targetLine }),
      ),
    );
  }
  if (row.showRemove) {
    actions.append(
      actionButton(
        `registry-remove-${row.id}`,
        row.removeLabel,
        row.removeName,
        'ghost',
        row.busy,
        () => send({ type: 'remove', id: row.id }),
      ),
    );
  }
  if (row.repository) {
    const url = row.repository;
    actions.append(
      actionButton(
        `registry-repo-${row.id}`,
        'Repository',
        row.repoName,
        'ghost',
        false,
        () => send({ type: 'openUrl', url }),
      ),
    );
  }
  if (row.website) {
    const url = row.website;
    actions.append(
      actionButton(
        `registry-site-${row.id}`,
        'Website',
        row.websiteName,
        'ghost',
        false,
        () => send({ type: 'openUrl', url }),
      ),
    );
  }
  card.append(main, actions);
  return card;
}

/** @param {{ key?: string, row?: string | null, index?: number } | null} active */
function restoreFocus(active) {
  if (!active) return;
  if (document.activeElement instanceof HTMLElement && list.contains(document.activeElement)) {
    return;
  }
  let target = null;
  if (active.key) {
    target = list.querySelector(`[data-focus-key="${CSS.escape(active.key)}"]`);
  }
  if (!(target instanceof HTMLElement) && active.row) {
    target = document.getElementById(`registry-card-${active.row}`);
  }
  if (
    !(target instanceof HTMLElement) &&
    typeof active.index === 'number' &&
    list.children.length > 0
  ) {
    const index = Math.min(Math.max(active.index, 0), list.children.length - 1);
    const candidate = list.children[index];
    if (candidate instanceof HTMLElement) target = candidate;
  }
  if (!(target instanceof HTMLElement)) target = search;
  if (target instanceof HTMLElement) target.focus({ preventScroll: true });
}

/** @param {ViewModel} model */
function renderRows(model) {
  const activeElement = document.activeElement;
  let active = null;
  if (activeElement instanceof HTMLElement && list.contains(activeElement)) {
    const card = activeElement.closest('[data-agent]');
    const row = card?.getAttribute('data-agent') ?? null;
    const index = card ? Array.from(list.children).indexOf(card) : -1;
    active = { key: activeElement.dataset.focusKey, row, index };
  }
  const seen = new Set();
  /** @type {HTMLElement[]} */
  const nodes = [];
  for (const row of model.rows) {
    seen.add(row.id);
    const key = JSON.stringify(row);
    let entry = rowCache.get(row.id);
    if (!entry || entry.key !== key) {
      entry = { key, node: rowNode(row) };
      rowCache.set(row.id, entry);
    }
    nodes.push(entry.node);
  }
  for (const id of Array.from(rowCache.keys())) {
    if (!seen.has(id)) rowCache.delete(id);
  }
  const current = Array.from(list.children);
  if (current.length === nodes.length && current.every((node, index) => node === nodes[index])) {
    return;
  }
  const sameRows =
    current.length === nodes.length &&
    current.every(
      (node, index) => node instanceof HTMLElement && node.dataset.agent === nodes[index].dataset.agent,
    );
  if (sameRows) {
    for (let index = 0; index < nodes.length; index += 1) {
      if (current[index] !== nodes[index]) current[index].replaceWith(nodes[index]);
    }
  } else {
    list.replaceChildren(...nodes);
  }
  restoreFocus(active);
}

window.addEventListener('kagan', (event) => {
  const detail = /** @type {CustomEvent} */ (event).detail;
  if (isState(detail)) accept(detail);
});

window.kagan.request({ type: 'state' }).then(
  (value) => {
    if (isState(value)) accept(value);
  },
  (error) => {
    requestError = errorText(error);
    render();
  },
);

render();
