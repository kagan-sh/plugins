import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FIRST_PORT,
  PORT_SPAN,
  START_DEADLINE_MS,
  StartFailure,
  awaitStart,
  bringUp,
  connectionToken,
  crashNotice,
  endedFailure,
  failureDetail,
  isNotGranted,
  outputTail,
  portBusy,
  portOrder,
  scrub,
  serveWebArgs,
  serverFolders,
  startExpired,
  versionReady,
  versionUrl,
  watchSidecar,
} from '../server.js';
import { STARTUP_TIMEOUT } from '../text.js';

const token = 'ab'.repeat(16);

test('serve-web listens on this machine with a connection token file, never the token on argv', () => {
  const tokenFile = '/tmp/editor-token';
  const args = serveWebArgs({ port: 47321, tokenFile, dataDir: '/tmp/editor-data', cliDir: '/tmp/editor-cli' });
  assert.deepEqual(args, [
    'serve-web',
    '--host', '127.0.0.1',
    '--port', '47321',
    '--connection-token-file', tokenFile,
    '--accept-server-license-terms',
    '--disable-telemetry',
    '--log', 'off',
    '--server-data-dir', '/tmp/editor-data',
    '--cli-data-dir', '/tmp/editor-cli',
  ]);
  assert.equal(args.includes('--connection-token'), false);
  assert.equal(args.includes(token), false);
});

test('a bad port or token file is refused', () => {
  assert.throws(() => serveWebArgs({ port: 0, tokenFile: '/tmp/editor-token' }), /port/);
  assert.throws(() => serveWebArgs({ port: 47321, tokenFile: 'relative' }), /token file/);
  assert.throws(() => serveWebArgs({ port: 47321, tokenFile: '/tmp/editor-token', dataDir: 'relative' }), /server data folder/);
  assert.throws(() => serveWebArgs({ port: 47321, tokenFile: '/tmp/editor-token', cliDir: 'relative' }), /CLI data folder/);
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
    tokenFile: '/data/plugins/vscodium/data/token',
  });
  assert.throws(() => serverFolders(undefined), /data folder is missing/);
});

test('a Windows data folder is used as the system writes it', () => {
  assert.deepEqual(serverFolders('C:\\Users\\me\\AppData\\kagan\\plugins\\dev.kagan.vscodium\\data'), {
    dataDir: 'C:\\Users\\me\\AppData\\kagan\\plugins\\dev.kagan.vscodium\\data\\server',
    cliDir: 'C:\\Users\\me\\AppData\\kagan\\plugins\\dev.kagan.vscodium\\data\\cli',
    tokenFile: 'C:\\Users\\me\\AppData\\kagan\\plugins\\dev.kagan.vscodium\\data\\token',
  });
  assert.deepEqual(
    serveWebArgs({ port: 47321, tokenFile: 'C:\\data\\token', dataDir: 'C:\\data' }).slice(-2),
    ['--server-data-dir', 'C:\\data'],
  );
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

test('start polling starts fast and backs off to one second', async () => {
  let now = 0;
  const sleeps = [];
  const clock = {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    listening: async () => false,
    ended: () => null,
  };
  const result = await awaitStart({ port: FIRST_PORT, token: 'a'.repeat(32), startedAt: 0 }, clock, START_DEADLINE_MS);
  assert.equal(result.outcome, 'timeout');
  assert.deepEqual(sleeps.slice(0, 5), [100, 200, 400, 800, 1000]);
  assert.equal(sleeps.at(-1), 1000);
  assert.ok(sleeps.length < 260, `polled ${sleeps.length} times over the deadline`);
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

function controlledStarts(options = {}) {
  const answers = options.answers ?? new Set([FIRST_PORT, FIRST_PORT + 1]);
  const occupied = options.occupied ?? new Set();
  let now = 0;
  const ended = new Map();
  const launched = [];
  const events = [];
  let mostAlive = 0;
  const clock = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    listening: async (port) => occupied.has(port) || (launched.some((item) => item.port === port) && answers.has(port)),
    ended: (attempt) => ended.get(attempt) ?? null,
  };
  const env = (overrides = {}) => ({
    ports: [FIRST_PORT, FIRST_PORT + 1],
    launch: (port) => {
      const attempt = { port, token: 'a'.repeat(32), startedAt: 0 };
      launched.push(attempt);
      events.push(`launch ${port}`);
      mostAlive = Math.max(mostAlive, launched.filter((item) => !ended.has(item)).length);
      return attempt;
    },
    stop: async () => {
      events.push('stop');
    },
    clock,
    deadlineMs: START_DEADLINE_MS,
    ...overrides,
  });
  return { answers, occupied, ended, launched, env, events, mostAlive: () => mostAlive };
}

test('a port another listener answers on is skipped for the next one', async () => {
  const world = controlledStarts({ occupied: new Set([FIRST_PORT]) });
  const outcome = await bringUp(world.env());
  assert.equal(outcome.server.port, FIRST_PORT + 1);
  assert.deepEqual(world.launched.map((attempt) => attempt.port), [FIRST_PORT + 1]);
  assert.deepEqual(world.events, [`launch ${FIRST_PORT + 1}`]);
});

test('a port the host refuses as busy moves to the next port', async () => {
  const world = controlledStarts();
  const base = world.env();
  const outcome = await bringUp({
    ...base,
    launch: async (port) => {
      if (port === FIRST_PORT) {
        world.events.push(`launch ${port}`);
        throw new StartFailure('port', 'port is busy');
      }
      return base.launch(port);
    },
  });
  assert.equal(outcome.server.port, FIRST_PORT + 1);
  assert.deepEqual(world.events, [`launch ${FIRST_PORT}`, `launch ${FIRST_PORT + 1}`]);
});

test('a busy-port restarting ends the attempt, stops the sidecar, and tries the next port', async () => {
  const world = controlledStarts();
  const base = world.env();
  const outcome = await bringUp({
    ...base,
    launch: (port) => {
      const attempt = base.launch(port);
      if (port === FIRST_PORT) {
        world.ended.set(attempt, {
          status: {
            seq: 2,
            program: 'codium/bin/codium',
            state: 'restarting',
            port,
            pid: null,
            restarts: 1,
            exitCode: null,
            reason: 'port-busy',
            tail: '',
          },
        });
      }
      return attempt;
    },
  });
  assert.equal(outcome.server.port, FIRST_PORT + 1);
  assert.deepEqual(world.events, [`launch ${FIRST_PORT}`, 'stop', `launch ${FIRST_PORT + 1}`]);
});

test('a timed-out start is stopped before bringUp tries the next port', async () => {
  const world = controlledStarts({ answers: new Set([FIRST_PORT + 1]) });
  const outcome = await bringUp({ ...world.env(), deadlineMs: 1000 });
  assert.equal(outcome.server.port, FIRST_PORT + 1);
  assert.deepEqual(world.events, [`launch ${FIRST_PORT}`, 'stop', `launch ${FIRST_PORT + 1}`]);
});

test('every port timing out reports timeout after stopping each sidecar', async () => {
  const world = controlledStarts({ answers: new Set() });
  await assert.rejects(
    bringUp({ ...world.env(), deadlineMs: 1000 }),
    (error) => error instanceof StartFailure && error.kind === 'timeout',
  );
  assert.deepEqual(world.events, [`launch ${FIRST_PORT}`, 'stop', `launch ${FIRST_PORT + 1}`, 'stop']);
});

test('a start that ended without answering shows its output and does not try another port', async () => {
  const world = controlledStarts();
  const base = world.env();
  await assert.rejects(
    bringUp({
      ...base,
      launch: (port) => {
        const attempt = base.launch(port);
        world.ended.set(attempt, {
          status: {
            seq: 2,
            program: 'codium/bin/codium',
            state: 'failed',
            port,
            pid: null,
            restarts: 2,
            exitCode: 1,
            tail: 'Failed to connect to Wayland display :0.',
          },
        });
        return attempt;
      },
    }),
    (error) => error.kind === 'start' && /Wayland/.test(error.notice),
  );
  assert.deepEqual(world.events, [`launch ${FIRST_PORT}`]);
});

test('an ended start says which plain kind it was, and keeps the reason for the log', () => {
  const attempt = { port: FIRST_PORT, token: 'b'.repeat(32), startedAt: 0 };
  const status = (fields) => ({
    status: {
      seq: 2,
      program: 'codium/bin/codium',
      state: 'failed',
      port: FIRST_PORT,
      pid: null,
      restarts: 2,
      exitCode: 1,
      tail: '',
      ...fields,
    },
  });
  assert.equal(endedFailure(attempt, status({ reason: 'crashed', tail: 'EADDRINUSE 47321' })).kind, 'port');
  assert.equal(endedFailure(attempt, status({ reason: 'port-busy', exitCode: null, tail: '' })).kind, 'port');
  const invalid = endedFailure(attempt, status({ reason: 'invalid', exitCode: null, tail: '' }));
  assert.equal(invalid.kind, 'invalid');
  assert.equal(invalid.notice, undefined, 'the panel shows its plain invalid notice');
  const failed = endedFailure(attempt, status({ exitCode: 2, tail: `token ${'b'.repeat(32)} bad` }));
  assert.equal(failed.kind, 'start');
  assert.equal(failed.detail.includes('b'.repeat(32)), false);
});

test('a start that ended during startup shows its output, which is the #4 case', () => {
  const attempt = { port: FIRST_PORT, token: 'c'.repeat(32), startedAt: 0 };
  const ended = {
    status: {
      seq: 2,
      program: 'codium/bin/codium',
      state: 'failed',
      port: FIRST_PORT,
      pid: null,
      restarts: 2,
      exitCode: 1,
      reason: 'crashed',
      tail: 'Failed to connect to Wayland display :0.\nThe platform failed to initialize. Exiting.',
    },
  };
  const failed = endedFailure(attempt, ended);
  assert.match(failed.notice, /VSCodium stopped \(exit code 1\)/);
  assert.match(failed.notice, /Failed to connect to Wayland display :0\./);
  assert.match(failed.notice, /The platform failed to initialize\. Exiting\./);
  assert.equal(
    endedFailure(attempt, { status: { ...ended.status, exitCode: 1, reason: 'crashed', tail: 'EADDRINUSE 47321' } }).notice,
    undefined,
  );
});

test('a busy port is read from the typed reason, and codium first-start stderr still counts', () => {
  const status = (fields) => sidecarStatus('restarting', { reason: 'crashed', ...fields });
  assert.equal(portBusy(status({ tail: 'could not start server on the given host/port: Address already in use (os error 48)' })), true);
  assert.equal(portBusy(status({ tail: 'Error: listen EADDRINUSE: address already in use 127.0.0.1:47321' })), true);
  assert.equal(portBusy(status({ reason: 'port-busy', tail: '' })), true);
  assert.equal(portBusy(status({ tail: 'port 47321 is busy' })), false, 'host wording is not matched');
  assert.equal(portBusy(status({ tail: 'Web UI available at http://127.0.0.1:47321' })), false);
});

test('raw process output and the connection token go to the log, with the token removed', () => {
  const detail = failureDetail(`refused token ${token} at /private/tmp/x\nstderr: boom`, 1, token);
  assert.match(detail, /exit code 1/);
  assert.match(detail, /stderr: boom/);
  assert.equal(detail.includes(token), false);
  assert.equal(scrub(`see ${token}`, token).includes(token), false);
});

test('a stopped editor shows the exit code and the last lines of the host tail', () => {
  const notice = crashNotice(
    `Web UI available at http://127.0.0.1:47321\nFailed to connect to Wayland display :0.\nThe platform failed to initialize. Exiting.\n${token}`,
    1,
    token,
  );
  assert.match(notice, /VSCodium stopped \(exit code 1\)\. Press Try again\./);
  assert.match(notice, /Failed to connect to Wayland display :0\./);
  assert.match(notice, /The platform failed to initialize\. Exiting\./);
  assert.equal(notice.includes(token), false, 'the connection token is scrubbed');
});

test('the panel crash notice drops shell job-control lines', () => {
  const notice = crashNotice(
    `/usr/local/bin/codium: line 38: 12345 Terminated: 15 ELECTRON_RUN_AS_NODE=1 "$ELECTRON" "$CLI" "$@"\nFailed to connect to Wayland display :0.`,
    143,
    token,
  );
  assert.doesNotMatch(notice, /Terminated:\s*15/);
  assert.match(notice, /Failed to connect to Wayland display :0\./);
  const onlyNoise = crashNotice(
    '/bin/codium: line 38: 12345 Terminated: 15',
    143,
    token,
  );
  assert.equal(onlyNoise, 'VSCodium stopped (exit code 143). Press Try again.');
});

test('a crash with no exit code says none, and stays short', () => {
  const notice = crashNotice('line one\nline two\nline three', null, token);
  assert.match(notice, /exit code none/);
  assert.match(notice, /line three/);
  assert.equal(notice.split('\n').length, 4, 'the status line and three lines at most');
  assert.ok(outputTail('', token).length === 0);
  assert.equal(outputTail('a\nb\nc\nd\ne', token).join('|'), 'c|d|e', 'the panel keeps its last three lines');
  const long = outputTail('x'.repeat(500), token, 5, 20);
  assert.equal(long.length, 1);
  assert.equal(long[0].length, 21, 'a long line is cut, with an ellipsis');
  assert.equal(outputTail('a\n\nb\n', token).join('|'), 'a|b', 'blank lines are dropped');
});

function sidecarStatus(state, fields = {}) {
  return {
    seq: 1,
    program: 'codium/bin/codium',
    state,
    port: FIRST_PORT,
    pid: null,
    restarts: 0,
    exitCode: null,
    reason: null,
    tail: '',
    ...fields,
  };
}

function fakeSidecar(statuses) {
  const waits = [];
  let index = 0;
  return {
    waits,
    sidecar: {
      changed: async (afterSeq) => {
        waits.push(afterSeq);
        const next = statuses[index++];
        if (!next) throw new Error('no more statuses');
        return next;
      },
    },
  };
}

function watchWorld(statuses, options = {}) {
  const calls = [];
  const ended = [];
  const fake = fakeSidecar(statuses);
  const run = watchSidecar({
    sidecar: fake.sidecar,
    initial: sidecarStatus('running', { seq: 1, pid: 10 }),
    isCurrent: () => options.isCurrent?.() ?? true,
    isReady: () => options.isReady?.() ?? true,
    onEnded: (value) => ended.push(value),
    onRestarting: (status) => calls.push(['restarting', status.seq]),
    onRunning: (status) => calls.push(['running', status.seq]),
    onFailed: (status) => calls.push(['failed', status.seq]),
    onStopped: (status) => calls.push(['stopped', status.seq]),
  });
  return { run, waits: fake.waits, calls, ended };
}

test('the changed() loop reports restarting, running and failed, and ends the attempt', async () => {
  const world = watchWorld([
    sidecarStatus('restarting', { seq: 2, restarts: 1, exitCode: 1, reason: 'crashed', tail: 'boom' }),
    sidecarStatus('running', { seq: 3, pid: 42, restarts: 1 }),
    sidecarStatus('failed', { seq: 4, restarts: 2, exitCode: 1, reason: 'crashed', tail: 'boom' }),
  ], { isReady: () => false });
  await world.run;
  assert.deepEqual(world.waits, [1, 2, 3]);
  assert.deepEqual(world.calls, [['restarting', 2], ['running', 3], ['failed', 4]]);
  assert.equal(world.ended.length, 1, 'only failed ends a starting attempt');
  assert.equal(world.ended[0].status.state, 'failed');
  assert.equal(world.ended[0].status.tail, 'boom');
});

test('a busy port during a host restart ends the attempt with that status', async () => {
  const busy = sidecarStatus('restarting', {
    seq: 2,
    restarts: 1,
    exitCode: null,
    reason: 'port-busy',
    tail: '',
  });
  const world = watchWorld([busy, sidecarStatus('stopped', { seq: 3 })], { isReady: () => false });
  await world.run;
  assert.deepEqual(world.calls, [['restarting', 2], ['stopped', 3]]);
  assert.equal(world.ended.length, 1);
  assert.equal(world.ended[0].status.seq, 2);
  assert.equal(world.ended[0].status.reason, 'port-busy');
});

test('a codium bind race reported as a crash still ends the attempt', async () => {
  const busy = sidecarStatus('restarting', {
    seq: 2,
    restarts: 1,
    exitCode: 0,
    reason: 'crashed',
    tail: 'Error: listen EADDRINUSE: address already in use 127.0.0.1:47321',
  });
  const world = watchWorld([busy, sidecarStatus('stopped', { seq: 3 })], { isReady: () => false });
  await world.run;
  assert.deepEqual(world.calls, [['restarting', 2], ['stopped', 3]]);
  assert.equal(world.ended.length, 1);
  assert.equal(world.ended[0].status.seq, 2);
});

test('an invalid restart does not end the attempt until the host gives up', async () => {
  const invalid = sidecarStatus('restarting', { seq: 2, restarts: 1, reason: 'invalid', exitCode: null, tail: '' });
  const failed = sidecarStatus('failed', { seq: 3, restarts: 3, reason: 'invalid', exitCode: null, tail: '' });
  const world = watchWorld([invalid, failed], { isReady: () => false });
  await world.run;
  assert.deepEqual(world.calls, [['restarting', 2], ['failed', 3]]);
  assert.equal(world.ended.length, 1);
  assert.equal(world.ended[0].status.reason, 'invalid');
});

test('after ready, any restart ends the pending probe, and running starts the next one', async () => {
  const world = watchWorld([
    sidecarStatus('restarting', { seq: 2, restarts: 1, reason: 'crashed', tail: 'crash' }),
    sidecarStatus('running', { seq: 3, pid: 43, restarts: 1 }),
    sidecarStatus('failed', { seq: 4, restarts: 2, exitCode: 9, reason: 'crashed', tail: 'gone' }),
  ]);
  await world.run;
  assert.deepEqual(world.calls, [['restarting', 2], ['running', 3], ['failed', 4]]);
  assert.deepEqual(world.ended.map((value) => value.status.seq), [2, 4]);
});

test('the changed() loop ends quietly on unload or when a newer attempt is current', async () => {
  const unloaded = watchWorld([], { isCurrent: () => true });
  await unloaded.run;
  assert.deepEqual(unloaded.calls, []);
  assert.deepEqual(unloaded.ended, []);
  assert.deepEqual(unloaded.waits, [1]);

  const stale = watchWorld([
    sidecarStatus('running', { seq: 2, pid: 44, restarts: 1 }),
  ], { isCurrent: () => false });
  await stale.run;
  assert.deepEqual(stale.calls, []);
  assert.deepEqual(stale.waits, [1]);
});
