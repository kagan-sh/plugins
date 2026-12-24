import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flush, until, withPanel } from './runtime-fixture.js';
import { pollDelay } from '../server.js';

test('a saved port is live-checked before the editor address loads', async (t) => {
  const { loads, panel, events, setVersionReady } = await withPanel(t, {
    savedPort: 47321,
    versionReady: false,
  });
  const running = panel.sync();
  await until(() => events.length >= 2);
  assert.equal(events[0], 'probe http://127.0.0.1:47321/version');
  assert.equal(events[1], 'start 47321');
  assert.equal(loads.length, 0, 'a dead saved port loaded the editor before it answered');
  setVersionReady(true);
  t.mock.timers.tick(pollDelay(0));
  await running;
  await flush();
  assert.match(loads.at(-1), /^http:\/\/127\.0\.0\.1:47321\//);
});
