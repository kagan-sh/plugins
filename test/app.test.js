import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPage } from '../ui/app.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup() {
  const statusEl = { children: [], replaceChildren(...nodes) { this.children = nodes; } };
  const tryAgainEl = { hidden: true, disabled: false };
  let kaganHandler = null;
  let clickHandler = null;
  const requests = [];
  const pending = [];
  const page = createPage({
    statusEl,
    tryAgainEl,
    createRow: () => ({ textContent: '' }),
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
    requests,
    pending,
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
  assert.equal(world.tryAgainEl.hidden, true, 'Try again stays hidden while not failed');
  assert.equal(world.tryAgainEl.disabled, true, 'Try again is disabled while busy');

  world.fire({ lines: ['VSCodium stopped. Press Try again.'], failed: true, busy: false });
  assert.deepEqual(world.statusEl.children.map((row) => row.textContent), [
    'VSCodium stopped. Press Try again.',
  ]);
  assert.equal(world.tryAgainEl.hidden, false, 'Try again shows on failure');
  assert.equal(world.tryAgainEl.disabled, false);

  world.fire({ lines: ['Busy failure.'], failed: true, busy: true });
  assert.equal(world.tryAgainEl.hidden, false);
  assert.equal(world.tryAgainEl.disabled, true);

  world.fire(null);
  assert.deepEqual(world.statusEl.children.map((row) => row.textContent), ['Busy failure.']);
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
});

test('a failed request or retry shows the error text in the status', async () => {
  const world = setup();
  world.pending[0].reject(new Error('the plugin was unloaded'));
  await tick();
  assert.deepEqual(world.statusEl.children.map((row) => row.textContent), ['Error: the plugin was unloaded']);

  world.click();
  world.pending[1].reject(new Error('retry failed'));
  await tick();
  assert.deepEqual(world.statusEl.children.map((row) => row.textContent), ['Error: retry failed']);
});
