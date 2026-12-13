import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FIRST_PORT,
  PORT_SPAN,
  RETIRE_MS,
  START_DEADLINE_MS,
  StartFailure,
  bringUp,
  connectionToken,
  crashNotice,
  endedFailure,
  failureDetail,
  isNotGranted,
  notFoundDetail,
  outputTail,
  portBusy,
  portOrder,
  refineStart,
  refinedKind,
  retired,
  scrub,
  serveWebArgs,
  serverFolders,
  startExpired,
  versionLooksRight,
  versionReady,
  versionUrl,
} from '../server.js';
import { STARTUP_TIMEOUT } from '../text.js';

const token = 'ab'.repeat(16);

test('serve-web listens on this machine with a connection token', () => {
  assert.deepEqual(serveWebArgs({ port: 47321, token, dataDir: '/tmp/editor-data', cliDir: '/tmp/editor-cli' }), [
    'serve-web',
    '--host', '127.0.0.1',
    '--port', '47321',
    '--connection-token', token,
    '--accept-server-license-terms',
    '--disable-telemetry',
    '--log', 'off',
    '--server-data-dir', '/tmp/editor-data',
    '--cli-data-dir', '/tmp/editor-cli',
  ]);
});

test('a bad port or token is refused', () => {
  assert.throws(() => serveWebArgs({ port: 0, token }), /port/);
  assert.throws(() => serveWebArgs({ port: 47321, token: 'short' }), /token/);
  assert.throws(() => serveWebArgs({ port: 47321, token, dataDir: 'relative' }), /server data folder/);
  assert.throws(() => serveWebArgs({ port: 47321, token, cliDir: 'relative' }), /CLI data folder/);
});

test('the connection token is hex from the random bytes', () => {
  const bytes = new Uint8Array(16);
  bytes[0] = 0x0a;
  bytes[15] = 0xff;
  assert.equal(connectionToken(bytes), '0a0000000000000000000000000000ff');
  assert.throws(() => connectionToken(new Uint8Array(8)), /16 random bytes/);
});

test('server files stay in the plugin data folder', () => {
  assert.deepEqual(serverFolders('/data/plugins/vscodium/data/'), {
    dataDir: '/data/plugins/vscodium/data/server',
    cliDir: '/data/plugins/vscodium/data/cli',
  });
  assert.throws(() => serverFolders(undefined), /data folder is missing/);
});

test('a Windows data folder is used as the system writes it', () => {
  assert.deepEqual(serverFolders('C:\\Users\\me\\AppData\\kagan\\plugins\\dev.kagan.vscodium\\data'), {
    dataDir: 'C:\\Users\\me\\AppData\\kagan\\plugins\\dev.kagan.vscodium\\data\\server',
    cliDir: 'C:\\Users\\me\\AppData\\kagan\\plugins\\dev.kagan.vscodium\\data\\cli',
  });
  assert.deepEqual(serveWebArgs({ port: 47321, token, dataDir: 'C:\\data' }).slice(-2), ['--server-data-dir', 'C:\\data']);
});

test('the saved port is tried first when it is granted, then the rest once each', () => {
  assert.deepEqual(portOrder(FIRST_PORT + 2), [FIRST_PORT + 2, FIRST_PORT, FIRST_PORT + 1]);
  assert.equal(portOrder(FIRST_PORT).length, PORT_SPAN);
  assert.deepEqual(portOrder('nope'), [FIRST_PORT, FIRST_PORT + 1, FIRST_PORT + 2]);
  assert.deepEqual(portOrder(FIRST_PORT + 99), [FIRST_PORT, FIRST_PORT + 1, FIRST_PORT + 2]);
});

test('a server that has not answered by the deadline is given up on, with a plain message', () => {
  assert.ok(START_DEADLINE_MS >= 2 * 60 * 1000 && START_DEADLINE_MS <= 10 * 60 * 1000);
  assert.equal(startExpired(1000, 1000 + START_DEADLINE_MS - 1), false);
  assert.equal(startExpired(1000, 1000 + START_DEADLINE_MS), true);
  assert.match(STARTUP_TIMEOUT, /Try again/);
  assert.doesNotMatch(STARTUP_TIMEOUT, /\bport\b|exit|stderr|stdout/);
});

test('a server is retired at the end of its lifetime, not before, so the panel can start the next one', () => {
  assert.equal(RETIRE_MS, 4 * 60 * 60 * 1000);
  assert.equal(retired(1000, 1000 + RETIRE_MS - 1), false);
  assert.equal(retired(1000, 1000 + RETIRE_MS), true);
});

test('a missing permission is recognised from the raw message, before anything makes it plain', () => {
  assert.equal(isNotGranted(new Error('fetch to http://127.0.0.1:47321/version is not granted')), true);
  assert.equal(isNotGranted(new Error('connection refused')), false);
  assert.equal(isNotGranted('not granted'), true);
});

test('the version check answers only for a running server', () => {
  assert.equal(versionUrl(47321), 'http://127.0.0.1:47321/version');
  assert.equal(versionReady(200), true);
  assert.equal(versionReady(403), false);
});

function controlledStarts(answering = new Set()) {
  let now = 0;
  const ended = new Map();
  const launched = [];
  let mostAlive = 0;
  const clock = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    listening: async (port) => answering.has(port),
    ended: (attempt) => ended.get(attempt) ?? null,
  };
  const env = (stuck) => ({
    stuck,
    ports: [FIRST_PORT, FIRST_PORT + 1],
    launch: (port) => {
      const attempt = { port, token: 'a'.repeat(32), startedAt: 0, promise: null };
      launched.push(attempt);
      mostAlive = Math.max(mostAlive, launched.filter((item) => !ended.has(item)).length);
      return attempt;
    },
    clock,
    deadlineMs: START_DEADLINE_MS,
    // No test here ends a start for the probe to answer, so a probe call would be a bug.
    probe: async () => { throw new Error('the launcher probe ran without an ended start'); },
  });
  return { answering, ended, launched, env, mostAlive: () => mostAlive };
}

function endedStart(probe) {
  const world = controlledStarts();
  const base = world.env(null);
  return {
    ...base,
    probe,
    launch: (port) => {
      const attempt = base.launch(port);
      world.ended.set(attempt, { result: { exitCode: 1, stdout: '', stderr: 'boom' } });
      return attempt;
    },
  };
}

test('bringUp names the launcher when a start ended and codium answers no version', async () => {
  const env = endedStart(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
  await assert.rejects(bringUp(env), (error) => error.kind === 'launcher');
});

test('bringUp keeps the start kind when the codium that ended answers its version', async () => {
  const env = endedStart(async () => ({ exitCode: 0, stdout: '1.143.17232', stderr: '' }));
  await assert.rejects(bringUp(env), (error) => error.kind === 'start');
});

test('a timed-out start is kept: later tries wait on that process, and no second server is alive with it', async () => {
  const world = controlledStarts();
  const first = await bringUp(world.env(null));
  assert.ok('stuck' in first, 'the first start times out and is kept');
  assert.equal(world.launched.length, 1);

  const second = await bringUp(world.env(first.stuck));
  assert.ok('stuck' in second);
  assert.equal(second.stuck, first.stuck);
  assert.equal(world.launched.length, 1, 'no new process while the kept one is alive');

  world.answering.add(FIRST_PORT);
  const third = await bringUp(world.env(second.stuck));
  assert.ok('server' in third);
  assert.equal(third.server, first.stuck);
  assert.equal(world.launched.length, 1);
  assert.equal(world.mostAlive(), 1);
});

test('when the kept process has ended, a new start is allowed, and still only one server is alive', async () => {
  const world = controlledStarts();
  const first = await bringUp(world.env(null));
  assert.ok('stuck' in first);
  world.ended.set(first.stuck, { result: { exitCode: 1, stdout: '', stderr: 'boom' } });

  const again = await bringUp(world.env(first.stuck));
  assert.ok('stuck' in again);
  assert.notEqual(again.stuck, first.stuck);
  assert.equal(world.launched.length, 2);
  assert.equal(world.mostAlive(), 1, 'the ended process no longer counts as alive');
});

test('a launch that needs its own async setup still opens exactly one server', async () => {
  const world = controlledStarts();
  const base = world.env(null);
  const attempts = [];
  const outcome = await bringUp({
    ...base,
    launch: async (port) => {
      const attempt = base.launch(port);
      attempts.push(attempt);
      world.answering.add(port);
      return attempt;
    },
  });
  assert.ok('server' in outcome, 'the async launch still serves');
  assert.equal(attempts.length, 1, 'one launch, not one per wait');
});

test('an ended start says which plain kind it was, and keeps the reason for the log', () => {
  const attempt = { port: FIRST_PORT, token: 'b'.repeat(32), startedAt: 0, promise: null };
  assert.equal(endedFailure(attempt, { error: new Error('spawn codium ENOENT: not found') }).kind, 'missing');
  assert.equal(endedFailure(attempt, { error: new Error('program codium is not granted for run') }).kind, 'denied');
  assert.equal(endedFailure(attempt, { result: { exitCode: 1, stdout: '', stderr: 'EADDRINUSE 47321' } }).kind, 'port');
  const failed = endedFailure(attempt, { result: { exitCode: 2, stdout: '', stderr: `token ${'b'.repeat(32)} bad` } });
  assert.equal(failed.kind, 'start');
  assert.equal(failed.detail.includes('b'.repeat(32)), false);
});

test('a start that ended during startup shows its output, which is the #4 case', () => {
  const attempt = { port: FIRST_PORT, token: 'c'.repeat(32), startedAt: 0, promise: null };
  const ended = endedFailure(attempt, {
    result: {
      exitCode: 1,
      stdout: '',
      stderr: 'Failed to connect to Wayland display :0.\nThe platform failed to initialize. Exiting.',
    },
  });
  assert.match(ended.notice, /VSCodium stopped \(exit code 1\)/);
  assert.match(ended.notice, /Failed to connect to Wayland display :0\./);
  assert.match(ended.notice, /The platform failed to initialize\. Exiting\./);
  assert.equal(endedFailure(attempt, { error: new Error('spawn codium ENOENT: not found') }).notice, undefined);
  assert.equal(endedFailure(attempt, { result: { exitCode: 1, stdout: '', stderr: 'EADDRINUSE 47321' } }).notice, undefined);
});

test('a busy port is not a missing editor', () => {
  assert.equal(portBusy('could not start server on the given host/port: Address already in use (os error 48)'), true);
  assert.equal(portBusy('Error: listen EADDRINUSE: address already in use 127.0.0.1:47321'), true);
  assert.equal(portBusy('Web UI available at http://127.0.0.1:47321'), false);
});

test('raw process output and the connection token go to the log, with the token removed', () => {
  const detail = failureDetail(`refused token ${token} at /private/tmp/x\nstderr: boom`, 1, token);
  assert.match(detail, /exit code 1/);
  assert.match(detail, /stderr: boom/);
  assert.equal(detail.includes(token), false);
  assert.equal(scrub(`see ${token}`, token).includes(token), false);
});

test('a missing codium command keeps its reason in the log', () => {
  assert.match(notFoundDetail(new Error('spawn codium ENOENT')), /Could not start codium: spawn codium ENOENT/);
});

test('a stopped editor shows the exit code and the last lines of stderr', () => {
  const notice = crashNotice(
    'Web UI available at http://127.0.0.1:47321',
    `Failed to connect to Wayland display :0.\nThe platform failed to initialize. Exiting.\n${token}`,
    1,
    token,
  );
  assert.match(notice, /VSCodium stopped \(exit code 1\)\. Press Try again\./);
  assert.match(notice, /Failed to connect to Wayland display :0\./);
  assert.match(notice, /The platform failed to initialize\. Exiting\./);
  assert.equal(notice.includes(token), false, 'the connection token is scrubbed');
  assert.equal(notice.includes('Web UI available'), false, 'stdout stays out when stderr has lines');
});

test('a crash with no exit code says none, falls back to stdout, and stays short', () => {
  const notice = crashNotice('line one\nline two\nline three', '', null, token);
  assert.match(notice, /exit code none/);
  assert.match(notice, /line three/);
  assert.equal(notice.split('\n').length, 4, 'the status line and three lines at most');
  assert.ok(outputTail('', '', token).length === 0);
  assert.equal(outputTail('', 'a\nb\nc\nd\ne', token).join('|'), 'c|d|e', 'the panel keeps its last three lines');
  const long = outputTail('', 'x'.repeat(500), token, 5, 20);
  assert.equal(long.length, 1);
  assert.equal(long[0].length, 21, 'a long line is cut, with an ellipsis');
  assert.equal(outputTail('', 'a\n\nb\n', token).join('|'), 'a|b', 'blank lines are dropped');
});

test('the desktop codium is not mistaken for the CLI launcher', () => {
  assert.equal(versionLooksRight('1.143.17232\nc072cf6\narm64', 0), true);
  assert.equal(versionLooksRight('', 0), false, 'the Linux tarball root binary prints no version');
  assert.equal(versionLooksRight('1.143.17232', 1), false);
  assert.equal(versionLooksRight(undefined, 0), false);
  assert.equal(versionLooksRight('', 0, '1.143.17232'), true, 'a CLI that prints its version to stderr is still the launcher');
  assert.equal(versionLooksRight('', 0, 'codium: no version'), false);

  const wrong = { exitCode: 0, stdout: '', stderr: '' };
  const right = { exitCode: 0, stdout: '1.143.17232' };
  assert.equal(refinedKind('start', wrong), 'launcher');
  assert.equal(refinedKind('start', right), 'start');
  assert.equal(refinedKind('start', { exitCode: 0, stdout: '', stderr: '1.143.17232' }), 'start');
  assert.equal(refinedKind('start', { exitCode: null, stdout: '' }), 'start', 'a probe that never answered proves nothing');
  assert.equal(refinedKind('missing', wrong), 'missing', 'a missing command stays not found');
  assert.equal(refinedKind('port', wrong), 'port');
  assert.equal(refinedKind('timeout', wrong), 'timeout', 'a stuck process keeps its own wait');
});

test('an ended start is renamed to the launcher only when the probe answered without a version', async () => {
  const failed = new StartFailure('start', 'exit code 1\nboom', 'VSCodium stopped (exit code 1).');
  const probe = (answer) => async () => answer;

  const named = await refineStart(failed, probe({ exitCode: 0, stdout: '', stderr: '' }));
  assert.ok(named instanceof StartFailure);
  assert.equal(named.kind, 'launcher');
  assert.equal(named.detail, 'exit code 1\nboom', 'the log keeps the start detail');
  assert.equal(named.notice, undefined, 'the panel shows the launcher fix, not the crash tail');

  const unanswered = await refineStart(failed, probe({ exitCode: null, stdout: '', stderr: '' }));
  assert.equal(unanswered, failed, 'a probe that never answered is not the launcher');

  const right = await refineStart(failed, probe({ exitCode: 0, stdout: '', stderr: '1.143.17232' }));
  assert.equal(right, failed, 'a CLI that prints its version to stderr is not renamed');

  const timeout = new StartFailure('timeout', 'no answer from the server');
  assert.equal(
    await refineStart(timeout, async () => { throw new Error('a timeout is never probed'); }),
    timeout,
  );
  const plain = new Error('boom');
  assert.equal(
    await refineStart(plain, async () => { throw new Error('a plain error is never probed'); }),
    plain,
  );
});
