// Starting, checking and describing the local `codium serve-web` process.
// Pure helpers with no kagan imports, so `node --test` can run them.

import { isAbsolute, normalPath } from './paths.js';

export const POLL_DELAYS = [100, 200, 400, 800, 1000];

/**
 * @param {number} sleeps
 * @returns {number}
 */
export function pollDelay(sleeps) {
  return POLL_DELAYS[Math.min(sleeps, POLL_DELAYS.length - 1)];
}

/** First port to try. */
export const FIRST_PORT = 47321;

/**
 * How many ports to try. Each one is listed in kagan.json as a local fetch power,
 * and the host allows at most eight local entries.
 */
export const PORT_SPAN = 3;

export const START_DEADLINE_MS = 4 * 60 * 1000;

/**
 * @param {number} startedAt
 * @param {number} now
 * @param {number} [limitMs]
 * @returns {boolean}
 */
export function startExpired(startedAt, now, limitMs = START_DEADLINE_MS) {
  return now - startedAt >= limitMs;
}

/** A failed start. `kind` picks the panel text. `detail` goes to the log only. `notice` is the
 * output-backed line the panel shows instead of `panelText(kind)`, when the start ended. */
export class StartFailure extends Error {
  /** @param {FailureKind} kind @param {string} detail @param {string} [notice] */
  constructor(kind, detail, notice) {
    super(kind);
    this.name = 'StartFailure';
    this.kind = kind;
    this.detail = detail;
    this.notice = notice;
  }
}

/** The panel message a failure picks. @typedef {'start'|'bundle'|'denied'|'port'|'invalid'|'timeout'|'stopped'|'folder'} FailureKind */

/**
 * @typedef {{ seq: number, program: string, state: 'starting'|'running'|'restarting'|'stopped'|'failed', port: number, pid: number | null, restarts: number, exitCode: number | null, reason: 'crashed'|'port-busy'|'invalid'|null, tail: string }} SidecarStatus
 * @typedef {{ port: number, token: string, startedAt: number }} StartAttempt
 * @typedef {{ status: SidecarStatus }} Ended
 * @typedef {{
 *   now: () => number,
 *   sleep: (ms: number) => Promise<void>,
 *   listening: (port: number) => Promise<boolean>,
 *   ended: (attempt: StartAttempt) => Ended | null,
 * }} StartClock
 */

/**
 * @param {StartAttempt} attempt
 * @param {StartClock} clock
 * @param {number} deadlineMs
 * @returns {Promise<{ outcome: 'ready' } | { outcome: 'timeout' } | { outcome: 'ended', ended: Ended }>}
 */
export async function awaitStart(attempt, clock, deadlineMs) {
  const startedAt = clock.now();
  let sleeps = 0;
  for (;;) {
    const ended = clock.ended(attempt);
    if (ended) return { outcome: 'ended', ended };
    if (await clock.listening(attempt.port)) return { outcome: 'ready' };
    if (startExpired(startedAt, clock.now(), deadlineMs)) return { outcome: 'timeout' };
    await clock.sleep(pollDelay(sleeps));
    sleeps += 1;
  }
}

/**
 * @param {StartAttempt} attempt
 * @param {Ended} ended
 * @returns {StartFailure}
 */
export function endedFailure(attempt, ended) {
  const { status } = ended;
  const kind = stopKind(status);
  if (kind === 'port') return new StartFailure('port', 'another listener answers on the port');
  if (kind === 'invalid') return new StartFailure('invalid', 'the bundled VSCodium program could not start');
  // A start that ended is the #4 case: its own last lines are the only clue, so the panel shows them.
  return new StartFailure(
    'start',
    failureDetail(status.tail || '', status.exitCode, attempt.token),
    crashNotice(status.tail || '', status.exitCode, attempt.token),
  );
}

/**
 * Brings up exactly one server. Each port is tried once, and a sidecar that will not answer or
 * lost its port is stopped before the next port starts.
 * @param {{ ports: number[], launch: (port: number) => StartAttempt | Promise<StartAttempt>, stop: () => Promise<void>, clock: StartClock, deadlineMs: number }} env
 * @returns {Promise<{ server: StartAttempt }>} `server` answers
 */
export async function bringUp(env) {
  const { clock, deadlineMs } = env;
  /** @type {StartFailure} */
  let last = new StartFailure('start', 'no port answered');
  for (const port of env.ports) {
    if (await clock.listening(port)) {
      last = new StartFailure('port', 'another listener answers on the port');
      continue;
    }
    let attempt;
    try {
      attempt = await env.launch(port);
    } catch (error) {
      if (error instanceof StartFailure && error.kind === 'port') {
        last = error;
        continue;
      }
      throw error;
    }
    const ran = await awaitStart(attempt, clock, deadlineMs);
    if (ran.outcome === 'ready') return { server: attempt };
    if (ran.outcome === 'timeout') {
      await env.stop();
      last = new StartFailure('timeout', 'no answer from the server before the deadline');
      continue;
    }
    const failure = endedFailure(attempt, ran.ended);
    if (failure.kind !== 'port') throw failure;
    await env.stop();
    last = failure;
  }
  throw last;
}

/**
 * Follows the host's sidecar status changes until the program stops, fails, or the plugin unloads.
 * `failed` and a busy-port `restarting` end the attempt that was starting; every `restarting`
 * is reported so the panel can say the program is starting again.
 * @param {{
 *   sidecar: { changed: (afterSeq: number) => Promise<SidecarStatus> },
 *   initial: SidecarStatus,
 *   isCurrent: () => boolean,
 *   isReady: () => boolean,
 *   onEnded: (ended: Ended) => void,
 *   onRestarting: (status: SidecarStatus) => void,
 *   onRunning: (status: SidecarStatus) => void,
 *   onFailed: (status: SidecarStatus) => void,
 *   onStopped: (status: SidecarStatus) => void,
 * }} env
 * @returns {Promise<void>}
 */
export async function watchSidecar(env) {
  let seq = env.initial.seq;
  for (;;) {
    let status;
    try {
      status = await env.sidecar.changed(seq);
    } catch {
      // The plugin unloaded, so the host has no more status changes to send.
      return;
    }
    if (!env.isCurrent()) return;
    seq = status.seq;
    if (status.state === 'failed') {
      env.onEnded({ status });
      env.onFailed(status);
      return;
    }
    if (status.state === 'stopped') {
      env.onStopped(status);
      return;
    }
    if (status.state === 'restarting') {
      if (portBusy(status) || env.isReady()) env.onEnded({ status });
      env.onRestarting(status);
      continue;
    }
    if (status.state === 'running') env.onRunning(status);
  }
}

/**
 * Pass the raw error here. A message that has already been made plain no longer says "not granted".
 * @param {unknown} error
 * @returns {boolean}
 */
export function isNotGranted(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /not granted/i.test(message);
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 * @throws when there are fewer than 16 bytes to make a token from
 */
export function connectionToken(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 16) {
    throw new Error('The connection token needs at least 16 random bytes.');
  }
  let token = '';
  for (const byte of bytes) token += byte.toString(16).padStart(2, '0');
  return token;
}

/**
 * Arguments for one long-lived `codium serve-web`. The folder is in the page address, not here.
 * The connection token is in the plugin's private data folder, never on argv.
 * @param {{ port: number, tokenFile: string, dataDir?: string | null, cliDir?: string | null }} options
 * @returns {string[]}
 * @throws when the port, token file or a data folder is unusable
 */
export function serveWebArgs(options) {
  const { port, tokenFile, dataDir, cliDir } = options;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('The port must be a whole number from 1 to 65535.');
  }
  if (typeof tokenFile !== 'string' || !isAbsolute(tokenFile)) {
    throw new Error('The connection token file must be an absolute path.');
  }
  const args = [
    'serve-web',
    '--host', '127.0.0.1',
    '--port', String(port),
    '--connection-token-file', tokenFile,
    '--accept-server-license-terms',
    '--disable-telemetry',
    '--log', 'off',
  ];
  /**
   * @param {string} flag
   * @param {unknown} value
   * @param {string} label
   */
  const addDir = (flag, value, label) => {
    if (value === undefined || value === null || value === '') return;
    if (typeof value !== 'string' || !isAbsolute(value)) {
      throw new Error(`The ${label} folder must be an absolute path.`);
    }
    args.push(flag, value);
  };
  addDir('--server-data-dir', dataDir, 'server data');
  addDir('--cli-data-dir', cliDir, 'CLI data');
  return args;
}

/**
 * @param {unknown} saved
 * @returns {number[]}
 */
export function portOrder(saved) {
  /** @type {number[]} */
  const ports = [];
  for (let offset = 0; offset < PORT_SPAN; offset += 1) ports.push(FIRST_PORT + offset);
  if (ports.includes(/** @type {number} */ (saved))) {
    return [/** @type {number} */ (saved), ...ports.filter((port) => port !== saved)];
  }
  return ports;
}

/**
 * @param {unknown} dataDir
 * @returns {{ dataDir: string, cliDir: string, tokenFile: string }}
 * @throws when the plugin data folder is missing
 */
export function serverFolders(dataDir) {
  if (typeof dataDir !== 'string' || !isAbsolute(dataDir)) {
    throw new Error('The plugin data folder is missing.');
  }
  const base = dataDir.replace(/[\\/]+$/, '');
  return {
    dataDir: normalPath(`${base}/server`),
    cliDir: normalPath(`${base}/cli`),
    tokenFile: normalPath(`${base}/token`),
  };
}

/**
 * `/version` answers before the connection token is checked.
 * @param {number} port
 * @returns {string}
 */
export function versionUrl(port) {
  return `http://127.0.0.1:${port}/version`;
}

/**
 * @param {number} status
 * @returns {boolean}
 */
export function versionReady(status) {
  return status === 200;
}

/**
 * The host reports its own failed bind test as `reason: "port-busy"`. codium can still lose a bind
 * race on its first spawn and prints EADDRINUSE in stderr while exiting 0, so that crashed tail is
 * checked too; host wording never reaches the tail.
 * @param {SidecarStatus} status
 * @returns {boolean}
 */
export function portBusy(status) {
  return status.reason === 'port-busy'
    || (status.reason === 'crashed' && /eaddrinuse|address already in use|os error 48/i.test(status.tail || ''));
}

/**
 * Why the sidecar stopped: a busy port, a program the host could not spawn, or a crash.
 * @param {SidecarStatus} status
 * @returns {'port'|'invalid'|'crashed'}
 */
export function stopKind(status) {
  if (portBusy(status)) return 'port';
  if (status.reason === 'invalid') return 'invalid';
  return 'crashed';
}

/**
 * @param {string} text
 * @param {string} token
 * @returns {string}
 */
export function scrub(text, token) {
  if (!token) return text;
  return text.split(token).join('…');
}

/**
 * What the log keeps about a start that ended: the exit code and the output, with the token removed.
 * @param {string} output
 * @param {number | null | undefined} exitCode
 * @param {string} token
 * @returns {string}
 */
export function failureDetail(output, exitCode, token) {
  return `exit code ${exitCode ?? 'none'}\n${scrub(output || '', token)}`;
}

/**
 * The last lines of the child's combined output: enough to name a crash without pasting a whole
 * log into a panel. Each line is cut short, the token removed, and shell job-control noise dropped.
 * @param {string} tail
 * @param {string} token
 * @param {number} [lines]
 * @param {number} [width]
 * @returns {string[]}
 */
export function outputTail(tail, token, lines = 3, width = 120) {
  return scrub(String(tail || ''), token)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '' && !/\bTerminated:\s*\d+\b/.test(line))
    .slice(-lines)
    .map((line) => (line.length > width ? `${line.slice(0, width)}…` : line));
}

/**
 * What the panel shows and the log keeps when the server exits: the exit code and the last lines of
 * its output. "VSCodium stopped" alone says nothing a person can act on; "exit code 1" and Electron's
 * own last line do.
 * @param {string} tail
 * @param {number | null | undefined} exitCode
 * @param {string} token
 * @returns {string}
 */
export function crashNotice(tail, exitCode, token) {
  const code = exitCode === null || exitCode === undefined ? 'none' : String(exitCode);
  return [`VSCodium stopped (exit code ${code}). Press Try again.`, ...outputTail(tail, token)].join('\n');
}
