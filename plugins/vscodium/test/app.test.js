import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPage } from '../ui/app.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup() {
  let active = null;
  const statusEl = {
    children: [],
    replaceChildren(...nodes) { this.children = nodes; },
    focus() { active = statusEl; },
  };
  const tryAgainEl = { hidden: true, disabled: false, focus() { active = tryAgainEl; } };
  const elsewhere = { focus() { active = elsewhere; } };
  const stateEl = { dataset: { status: 'starting' } };
  let kaganHandler = null;
  let clickHandler = null;
  const requests = [];
  const pending = [];
  const page = createPage({
    statusEl,
    tryAgainEl,
    stateEl,
    activeElement: () => active,
    createRow: () => ({ textContent: '', className: '' }),
    request: (message) => {
      requests.push(message);
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    },
    onKagan: (handler) => {
      kaganHandler = handler;
    },
    onClick: (element, handler) => {
      assert.equal(element, tryAgainEl);
      clickHandler = handler;
    },
  });
  return {
    page,
    statusEl,
    tryAgainEl,
    elsewhere,
    stateEl,
    requests,
    pending,
    active: () => active,
    fire: (detail) => kaganHandler({ detail }),
    click: () => clickHandler(),
  };
}

test('the page asks for its state on load and paints lines, failed and busy', async () => {
  const world = setup();
  assert.deepEqual(world.requests, [{ type: 'ready' }]);

  world.pending[0].resolve({ lines: ['Starting VSCodium.', 'Second line'], failed: false, busy: true });
  await tick();
  assert.deepEqual(world.statusEl.children.map((row) => row.textContent), [
    'Starting VSCodium.',
    'Second line',
  ]);
  assert.deepEqual(world.statusEl.children.map((row) => row.className), [
    'vscodium-title',
    'vscodium-detail',
  ]);
  assert.equal(world.stateEl.dataset.status, 'starting');
  assert.equal(world.tryAgainEl.hidden, true, 'Try again stays hidden while not failed');
  assert.equal(world.tryAgainEl.disabled, true, 'Try again is disabled while busy');

  world.fire({ lines: ['VSCodium stopped. Press Try again.'], failed: true, busy: false });
  assert.deepEqual(world.statusEl.children.map((row) => row.textContent), [
    'VSCodium stopped. Press Try again.',
  ]);
  assert.equal(world.stateEl.dataset.status, 'error');
  assert.equal(world.tryAgainEl.hidden, false, 'Try again shows on failure');
  assert.equal(world.tryAgainEl.disabled, false);

  world.fire({ lines: ['Busy failure.'], failed: true, busy: true });
  assert.equal(world.tryAgainEl.hidden, false);
  assert.equal(world.tryAgainEl.disabled, true);

  world.fire(null);
  assert.deepEqual(world.statusEl.children.map((row) => row.textContent), ['Busy failure.']);
});

test('the same state is not painted again', async () => {
  const world = setup();
  world.pending[0].resolve({ lines: ['Starting VSCodium.'], failed: false, busy: true });
  await tick();
  const first = world.statusEl.children;
  world.fire({ lines: ['Starting VSCodium.'], failed: false, busy: true });
  assert.equal(world.statusEl.children, first, 'an identical update keeps the rows');
  assert.equal(world.stateEl.dataset.status, 'starting');
});

test('Try again requests a retry and paints the reply', async () => {
  const world = setup();
  world.pending[0].resolve({ lines: ['VSCodium stopped. Press Try again.'], failed: true, busy: false });
  await tick();

  world.click();
  assert.deepEqual(world.requests, [{ type: 'ready' }, { type: 'retry' }]);
  world.pending[1].resolve({ lines: ['Starting VSCodium.'], failed: false, busy: true });
  await tick();
  assert.deepEqual(world.statusEl.children.map((row) => row.textContent), ['Starting VSCodium.']);
  assert.equal(world.tryAgainEl.hidden, true);
  assert.equal(world.tryAgainEl.disabled, true);
  assert.equal(world.stateEl.dataset.status, 'starting');
});

test('Try again keeps keyboard focus on the status and returns it on the next failure', async () => {
  const world = setup();
  world.pending[0].resolve({ lines: ['VSCodium stopped. Press Try again.'], failed: true, busy: false });
  await tick();
  world.tryAgainEl.focus();
  world.click();
  world.pending[1].resolve({ lines: ['Starting VSCodium.'], failed: false, busy: true });
  await tick();
  assert.equal(world.tryAgainEl.hidden, true);
  assert.equal(world.active(), world.statusEl, 'focus moves off the hidden button');

  world.fire({ lines: ['VSCodium did not start. Press Try again.'], failed: true, busy: false });
  assert.equal(world.tryAgainEl.hidden, false);
  assert.equal(world.active(), world.tryAgainEl, 'focus returns to Try again');
});

test('a failed request shows a plain error with the next step', async () => {
  const world = setup();
  world.pending[0].reject(new Error('the plugin was unloaded'));
  await tick();
  assert.equal(world.statusEl.children[0].textContent, 'VSCodium is not running.');
  assert.match(world.statusEl.children[1].textContent, /Close this panel, then open it again/);
  assert.equal(world.stateEl.dataset.status, 'error');
  assert.equal(world.tryAgainEl.hidden, true, 'retry cannot reach an unloaded plugin');

  world.page.showError(new Error('timed out'));
  assert.equal(world.statusEl.children[0].textContent, 'VSCodium is not answering.');
  assert.match(world.statusEl.children[1].textContent, /reload the plugin in Settings/);
  assert.equal(world.tryAgainEl.hidden, false);
});

test('long failure output wraps in the status area', async () => {
  const world = setup();
  const lines = ['VSCodium stopped (exit code 1). Press Try again.', 'x'.repeat(400), 'y'.repeat(400)];
  world.pending[0].resolve({ lines, failed: true, busy: false });
  await tick();
  assert.deepEqual(world.statusEl.children.map((row) => row.textContent), lines);
  assert.deepEqual(world.statusEl.children.map((row) => row.className), [
    'vscodium-title',
    'vscodium-detail',
    'vscodium-detail',
  ]);
});

test('the card starts at the top, Try again sits above output that shows in full', async () => {
  const css = await readFile(new URL('../ui/app.css', import.meta.url), 'utf8');
  const html = await readFile(new URL('../ui/open.html', import.meta.url), 'utf8');
  const main = css.match(/main\s*\{([^}]*)\}/)?.[1] ?? '';
  const status = css.match(/\.vscodium-status\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(main, /align-items:\s*flex-start/, 'the card is not centred vertically');
  assert.doesNotMatch(status, /(^|[;\s])(height|max-height)\s*:/, 'the output is not cut to a fixed height');
  assert.doesNotMatch(status, /(^|[;\s])overflow\s*:\s*(auto|hidden|scroll)/, 'the page scrolls, not the output box');
  assert.ok(html.indexOf('id="try-again"') < html.indexOf('id="vscodium-status"'), 'Try again sits above the output');
});

test('a failure does not steal focus from elsewhere after Try again', async () => {
  const world = setup();
  world.pending[0].resolve({ lines: ['VSCodium stopped. Press Try again.'], failed: true, busy: false });
  await tick();
  world.tryAgainEl.focus();
  world.click();
  world.pending[1].resolve({ lines: ['Starting VSCodium.'], failed: false, busy: true });
  await tick();
  assert.equal(world.active(), world.statusEl);
  world.elsewhere.focus();
  world.fire({ lines: ['VSCodium stopped again. Press Try again.'], failed: true, busy: false });
  assert.equal(world.active(), world.elsewhere, 'focus stays where the person moved it');
});

test('a stopped error moves focus off the hidden Try again button', async () => {
  const world = setup();
  world.pending[0].resolve({ lines: ['VSCodium stopped. Press Try again.'], failed: true, busy: false });
  await tick();
  world.tryAgainEl.focus();
  world.page.showError(new Error('the plugin was unloaded'));
  assert.equal(world.tryAgainEl.hidden, true);
  assert.equal(world.active(), world.statusEl, 'focus moves to the message instead of vanishing');
  world.fire({ lines: ['VSCodium stopped. Press Try again.'], failed: true, busy: false });
  assert.equal(world.active(), world.statusEl, 'the next failure does not move focus back');
});
