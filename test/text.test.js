import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_THREAD, RESTARTING, STARTING, STARTUP_TIMEOUT, panelText, plainError, statusLines } from '../text.js';

test('the panel shows plain recovery text for every failure, never raw output', () => {
  for (const kind of ['start', 'bundle', 'denied', 'port', 'invalid', 'timeout', 'stopped', 'folder']) {
    const text = panelText(/** @type {any} */ (kind));
    assert.match(text, /Try again/, kind);
    assert.doesNotMatch(text, /exit code|stderr|stdout|ENOENT|EADDRINUSE|Error|tkn|\/Users|\/private|\/tmp/, kind);
  }
});

test('the restarting line says the host is starting the editor again', () => {
  assert.equal(RESTARTING, 'VSCodium stopped. Starting it again…');
  assert.equal(STARTUP_TIMEOUT, 'VSCodium took too long to start. Press Try again.');
});

test('the status block is one row per line, and says starting when empty', () => {
  assert.deepEqual(statusLines('VSCodium stopped (exit code 1).\nline two\nline three'), [
    'VSCodium stopped (exit code 1).',
    'line two',
    'line three',
  ]);
  assert.deepEqual(statusLines(''), [STARTING]);
});

test('the panel says when there is no thread, and when the editor is still starting', () => {
  assert.match(NO_THREAD, /Open a thread first/);
  assert.match(STARTING, /first start/);
});

test('a denied power names the permission to approve, other errors keep their message', () => {
  const denied = plainError(new Error('program realpath is not granted for run'));
  assert.match(denied, /permission/);
  assert.doesNotMatch(denied, /not granted/);
  assert.equal(plainError(new Error('/work/a.ts is outside this thread\'s folder.')), '/work/a.ts is outside this thread\'s folder.');
  assert.equal(plainError('boom'), 'boom');
});
