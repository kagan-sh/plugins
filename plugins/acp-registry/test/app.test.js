// @ts-check
// ui/app.js driven through a small DOM stub: rendering, keys, focus and requests.

import { test } from 'node:test';
import assert from 'node:assert/strict';

function matches(node, selector) {
  if (selector.startsWith('#')) return node.id === selector.slice(1);
  if (selector.startsWith('.')) return String(node.className).split(/\s+/).includes(selector.slice(1));
  const attr = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (attr) {
    if (attr[1].startsWith('data-')) {
      const key = attr[1].slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      const value = node.dataset[key];
      if (value === undefined) return false;
      return attr[2] === undefined || String(value) === attr[2];
    }
    const value = node.getAttribute(attr[1]);
    if (value === null || value === undefined) return false;
    return attr[2] === undefined || value === attr[2];
  }
  return node.tagName === selector.toUpperCase();
}

class FakeElement {
  /** @param {string} tag @param {FakeDocument} doc */
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this._text = '';
    this.id = '';
    this.className = '';
    this.title = '';
    this.type = '';
    this.value = '';
    this.hidden = false;
    this.tabIndex = -1;
    this.isContentEditable = false;
  }
  get textContent() {
    if (this.children.length > 0) {
      return this.children.map((child) => child.textContent).join('');
    }
    return this._text;
  }
  set textContent(value) {
    this._text = String(value);
    for (const child of this.children) child.parentNode = null;
    this.children = [];
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.children.push(node);
    }
  }
  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    node.parentNode = null;
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
    this.ownerDocument.syncFocus();
  }
  replaceWith(node) {
    const parent = this.parentNode;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    this.parentNode = null;
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = parent;
    parent.children[index] = node;
    this.ownerDocument.syncFocus();
  }
  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    if (this.title && name === 'title') return this.title;
    const value = this.attributes.get(name);
    return value === undefined ? null : value;
  }
  setAttribute(name, value) {
    const text = String(value);
    this.attributes.set(name, text);
    if (name === 'id') this.id = text;
    if (name === 'class') this.className = text;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    if (!event.preventDefault) {
      event.defaultPrevented = false;
      event.preventDefault = () => {
        event.defaultPrevented = true;
      };
      event.stopPropagation = () => {};
    }
    for (const listener of this.listeners.get(event.type) ?? []) listener.call(this, event);
    return !event.defaultPrevented;
  }
  click() {
    this.dispatchEvent({ type: 'click' });
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }
  closest(selector) {
    let current = this;
    while (current) {
      if (matches(current, selector)) return current;
      current = current.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matches(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class FakeDocument {
  constructor() {
    this.body = new FakeElement('body', this);
    this.activeElement = this.body;
  }
  createElement(tag) {
    return new FakeElement(tag, this);
  }
  syncFocus() {
    const active = this.activeElement;
    if (!active || active === this.body) return;
    if (!this.body.contains(active)) this.activeElement = this.body;
  }
  getElementById(id) {
    const find = (node) => {
      for (const child of node.children) {
        if (child.id === id) return child;
        const hit = find(child);
        if (hit) return hit;
      }
      return null;
    };
    return find(this.body);
  }
  querySelector(selector) {
    return this.body.querySelector(selector);
  }
}

const document = new FakeDocument();
/** @param {string} tag @param {string} id @param {string} [className] */
function rootEl(tag, id, className = '') {
  const node = document.createElement(tag);
  node.id = id;
  node.className = className;
  document.body.append(node);
  return node;
}
rootEl('div', 'registry-summary', 'summary');
const refresh = rootEl('button', 'registry-refresh', 'kagan-button');
rootEl('input', 'registry-search', 'kagan-field');
rootEl('kbd', 'registry-search-hint', 'shortcut');
rootEl('div', 'registry-filters', 'filters');
rootEl('div', 'registry-live', 'sr-only');
rootEl('div', 'registry-notices', 'notices');
rootEl('div', 'registry-list', 'list');

const makeAgent = (fields = {}) => ({
  id: 'demo',
  name: 'Demo',
  version: '1.0.0',
  description: 'Demo agent',
  repository: 'https://github.com/example/demo',
  icon: null,
  authors: ['Ada <ada@example.com>'],
  license: 'MIT',
  website: null,
  distribution: { npx: { package: '@demo/agent', args: ['--acp'] } },
  ...fields,
});
const agentDemo = makeAgent();
const agentUpdate = makeAgent({
  id: 'upd',
  name: 'Update Agent',
  distribution: { uvx: { package: 'upd', args: ['--acp'] } },
});
const agentInstalled = makeAgent({
  id: 'inst',
  name: 'Installed Agent',
  distribution: { npx: { package: '@inst/agent', args: ['--acp'] } },
});
const savedPrograms = [
  {
    command: 'uvx upd --acp --old',
    label: 'Update Agent',
    source: 'saved',
    installed: true,
    acp: true,
  },
  {
    command: 'npx -y @inst/agent --acp',
    label: 'Installed Agent',
    source: 'saved',
    installed: true,
    acp: true,
  },
];
const initial = {
  rev: 1,
  agents: [agentDemo, agentUpdate, agentInstalled],
  programs: savedPrograms,
  programsFailed: false,
  loading: false,
  error: '',
  errorTitle: '',
  busy: {},
};
let nextRev = 2;
/** @param {Partial<typeof initial>} fields */
function state(fields = {}) {
  return { ...initial, rev: nextRev++, ...fields };
}
const sent = [];
const listeners = new Map();
const window = {
  addEventListener(type, listener) {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(listener);
  },
  dispatchEvent(event) {
    if (!event.target) event.target = document.body;
    if (!event.preventDefault) {
      event.defaultPrevented = false;
      event.preventDefault = () => {
        event.defaultPrevented = true;
      };
      event.stopPropagation = () => {};
    }
    for (const listener of listeners.get(event.type) ?? []) listener.call(window, event);
    return !event.defaultPrevented;
  },
  kagan: {
    request(message) {
      sent.push(message);
      if (message && message.type === 'state') return Promise.resolve(initial);
      return Promise.resolve(null);
    },
    post() {},
  },
};
function push(detail) {
  window.dispatchEvent({ type: 'kagan', detail });
}
function keydown(key, target = document.body, extra = {}) {
  const event = { type: 'keydown', key, target, repeat: false, metaKey: false, ctrlKey: false, altKey: false, ...extra };
  window.dispatchEvent(event);
  if (target && target !== document.body && typeof target.dispatchEvent === 'function') {
    target.dispatchEvent(event);
  }
  return event;
}

globalThis.document = /** @type {any} */ (document);
globalThis.window = /** @type {any} */ (window);
globalThis.HTMLElement = /** @type {any} */ (FakeElement);
globalThis.CSS = /** @type {any} */ ({
  escape: (value) => String(value).replace(/["\\]/g, '\\$&'),
});
await import('../ui/app.js');
await new Promise((resolve) => setTimeout(resolve, 0));

const list = /** @type {FakeElement} */ (document.getElementById('registry-list'));
const search = /** @type {FakeElement} */ (document.getElementById('registry-search'));
const summary = /** @type {FakeElement} */ (document.getElementById('registry-summary'));
const live = /** @type {FakeElement} */ (document.getElementById('registry-live'));
const notices = /** @type {FakeElement} */ (document.getElementById('registry-notices'));

test('the page draws runs, target lines, credit and links from the state', () => {
  assert.equal(summary.textContent, '3 agents · 2 installed · 1 update');
  assert.equal(list.children.length, 3);
  const updCard = document.getElementById('registry-card-upd');
  assert.ok(updCard);
  const labels = updCard.querySelectorAll('.run-label').map((node) => node.textContent);
  assert.deepEqual(labels, ['Runs', 'Update to']);
  const lines = updCard.querySelectorAll('.command').map((node) => node.textContent);
  assert.deepEqual(lines, ['uvx upd --acp --old', 'uvx upd --acp']);
  const meta = updCard.querySelector('.meta');
  assert.match(meta.textContent, /by Ada · MIT/);
  assert.match(document.getElementById('registry-repo-upd').title, /github\.com/);
  assert.equal(document.querySelector('.agent-mark'), null);
});

test('add and update send the shown line and busy rows keep focus', () => {
  const add = document.getElementById('registry-add-demo');
  add.focus();
  add.click();
  assert.deepEqual(sent.at(-1), { type: 'add', id: 'demo', line: 'npx -y @demo/agent --acp' });
  const update = document.getElementById('registry-update-upd');
  update.focus();
  update.click();
  assert.deepEqual(sent.at(-1), { type: 'add', id: 'upd', line: 'uvx upd --acp' });

  const focusedAdd = document.getElementById('registry-add-demo');
  focusedAdd.focus();
  const untouched = document.getElementById('registry-card-inst');
  const busyBefore = document.getElementById('registry-card-demo');
  push(state({ busy: { demo: 'add' } }));
  assert.equal(document.getElementById('registry-card-inst'), untouched);
  assert.notEqual(document.getElementById('registry-card-demo'), busyBefore);
  const busyButton = document.getElementById('registry-add-demo');
  assert.equal(busyButton.textContent, 'Adding…');
  assert.equal(busyButton.getAttribute('aria-disabled'), 'true');
  assert.equal(busyButton.getAttribute('aria-busy'), 'true');
  assert.equal(document.activeElement, busyButton);
  const count = sent.length;
  busyButton.click();
  assert.equal(sent.length, count);
  assert.equal(live.textContent, 'Adding Demo.');

  push(state({ busy: {} }));
  const restored = document.getElementById('registry-add-demo');
  assert.equal(restored.textContent, 'Add');
  assert.equal(document.activeElement, restored);
  assert.equal(live.textContent, '');
});

test('refresh uses aria-disabled so focus stays on the button', () => {
  refresh.focus();
  push(state({ loading: true }));
  assert.equal(refresh.textContent, 'Refreshing…');
  assert.equal(refresh.getAttribute('aria-disabled'), 'true');
  assert.equal(/** @type {any} */ (refresh).disabled, undefined);
  assert.equal(document.activeElement, refresh);
  assert.equal(live.textContent, 'Refreshing agent list.');
  const count = sent.length;
  refresh.click();
  assert.equal(sent.length, count);
  push(state({ loading: false }));
  assert.equal(refresh.textContent, 'Refresh');
  assert.equal(refresh.getAttribute('aria-disabled'), null);
  assert.equal(document.activeElement, refresh);
});

test('slash focuses search, Escape clears filters, and R no longer refreshes', () => {
  document.body.focus();
  const slash = keydown('/');
  assert.equal(slash.defaultPrevented, true);
  assert.equal(document.activeElement, search);
  search.focus();
  assert.equal(keydown('/', search).defaultPrevented, false);

  search.value = 'nothing-like-this';
  search.dispatchEvent({ type: 'input' });
  assert.equal(list.children.length, 0);
  const clear = notices.querySelector('.empty-action');
  assert.ok(clear);
  clear.click();
  assert.equal(search.value, '');
  assert.equal(list.children.length, 3);
  assert.equal(document.activeElement, search);

  const filterInstalled = document.getElementById('registry-filter-installed');
  filterInstalled.click();
  assert.equal(list.children.length, 2);
  const escape = keydown('Escape');
  assert.equal(escape.defaultPrevented, true);
  assert.equal(list.children.length, 3);

  search.value = 'demo';
  search.dispatchEvent({ type: 'input' });
  const searchEscape = keydown('Escape', search);
  assert.equal(searchEscape.defaultPrevented, true);
  assert.equal(search.value, '');
  assert.equal(list.children.length, 3);

  const refreshCount = sent.filter((message) => message && message.type === 'refresh').length;
  keydown('r');
  keydown('R');
  assert.equal(sent.filter((message) => message && message.type === 'refresh').length, refreshCount);
});

test('removing under the Installed filter moves focus to the next row, not BODY', () => {
  const filterInstalled = document.getElementById('registry-filter-installed');
  filterInstalled.click();
  assert.equal(list.children.length, 2);
  const remove = document.getElementById('registry-remove-upd');
  remove.focus();
  push(state({ programs: [savedPrograms[1]] }));
  assert.equal(list.children.length, 1);
  assert.notEqual(document.activeElement, document.body);
  assert.equal(document.activeElement.dataset.agent, 'inst');

  push(state({ programs: [] }));
  assert.equal(list.children.length, 0);
  assert.equal(document.activeElement, search);
  const filterAll = document.getElementById('registry-filter-all');
  filterAll.click();
  assert.equal(list.children.length, 3);
});

test('an error notice stays in place while a refresh runs and a lower rev is ignored', () => {
  const error = 'Could not refresh the agent list (HTTP 500). Press Refresh to try again.';
  push(state({ error, errorTitle: 'Showing the last list' }));
  const before = document.getElementById('registry-stale');
  assert.ok(before);
  assert.match(before.textContent, /Showing the last list/);
  assert.match(before.textContent, /Could not refresh/);
  push(state({ error, errorTitle: 'Showing the last list', loading: true }));
  assert.equal(document.getElementById('registry-stale'), before);
  push(state({ rev: 1, agents: [], programs: [], error: '', errorTitle: '', loading: false, busy: {} }));
  assert.equal(list.children.length, 3);
  push(state({ error: '', errorTitle: '', loading: false }));
  assert.equal(document.getElementById('registry-stale'), null);
});

test('a notice takes its title from the state, with and without a list', () => {
  push(
    state({
      error: 'Could not save the agent cache: ENOSPC. Free some disk space, then press Refresh.',
      errorTitle: 'Agent list not saved',
    }),
  );
  const saved = document.getElementById('registry-stale');
  assert.ok(saved);
  assert.match(saved.textContent, /Agent list not saved/);
  assert.doesNotMatch(saved.textContent, /Showing the last list/);

  push(state({ agents: [], error: 'Something broke.', errorTitle: 'A title of its own' }));
  assert.match(document.getElementById('registry-error').textContent, /A title of its own/);

  push(state());
  assert.equal(document.getElementById('registry-stale'), null);
  assert.equal(document.getElementById('registry-error'), null);
});

test('unknown saved programs hide the row actions and say so beside other errors', () => {
  push(
    state({ programs: null, programsFailed: true, error: 'Offline.', errorTitle: 'Showing the last list' }),
  );
  assert.equal(list.children.length, 3);
  assert.equal(summary.textContent, '3 agents');
  for (const id of ['add-demo', 'update-upd', 'remove-upd']) {
    assert.equal(document.getElementById(`registry-${id}`), null, id);
  }
  assert.ok(document.getElementById('registry-stale'));
  const notice = document.getElementById('registry-programs');
  assert.match(notice.textContent, /Could not list saved programs.*hidden until this works\. Press Refresh/);

  push(state({ programsFailed: true }));
  assert.ok(document.getElementById('registry-update-upd'));
  assert.match(document.getElementById('registry-programs').textContent, /may have changed\. Press Refresh/);

  push(state());
  assert.equal(document.getElementById('registry-programs'), null);
});

test('a failed page request shows a notice saying to reopen the page', async () => {
  const original = window.kagan.request;
  window.kagan.request = () => Promise.reject(new Error('bridge closed'));
  try {
    refresh.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const notice = document.getElementById('registry-request-error');
    assert.ok(notice);
    assert.match(notice.textContent, /The plugin did not answer/);
    assert.match(notice.textContent, /bridge closed/);
    assert.match(notice.textContent, /Reopen this page and try again/);
  } finally {
    window.kagan.request = original;
  }
  refresh.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  push(state({ error: '', errorTitle: '' }));
  assert.equal(document.getElementById('registry-request-error'), null);
});
