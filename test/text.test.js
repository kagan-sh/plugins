import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DESKTOP_WINDOW_LINE, NO_THREAD, STARTING, panelText, plainError, startupTimeout, statusLines } from '../text.js';

test('the panel shows plain recovery text for every failure, never raw output', () => {
  for (const kind of ['start', 'missing', 'launcher', 'bundle', 'denied', 'port', 'timeout', 'stopped', 'folder']) {
    const text = panelText(/** @type {any} */ (kind));
    assert.match(text, /Try again/, kind);
    assert.doesNotMatch(text, /exit code|stderr|stdout|ENOENT|EADDRINUSE|Error|tkn|\/Users|\/private|\/tmp/, kind);
  }
  assert.match(panelText('missing'), /Shell Command/);
  assert.match(panelText('launcher'), /Shell Command/, 'macOS has its own way to install the command');
});

test('a Linux start that never answers names the desktop binary that opened a window', () => {
  const linux = startupTimeout('linux');
  assert.equal(linux, `VSCodium took too long to start. Press Try again.\n${DESKTOP_WINDOW_LINE}`, 'the Linux timeout carries the desktop window line');
  assert.match(linux, /took too long/);
  assert.match(linux, /Try again/);
  assert.match(linux, /window opens instead/);
  assert.match(linux, /bin folder/);
  for (const platform of ['darwin', 'win32']) {
    assert.equal(startupTimeout(platform), 'VSCodium took too long to start. Press Try again.', platform);
    assert.doesNotMatch(startupTimeout(platform), /window opens instead/);
  }
  assert.match(DESKTOP_WINDOW_LINE, /PATH points at the desktop binary/);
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
