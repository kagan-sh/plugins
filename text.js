// The plain words the panel shows, and the one refusal an agent reads. Raw process output and file
// paths stay in the log, except where plainError repeats a refusal so the agent can act on it.

import proc from 'process';
import { isNotGranted } from './server.js';

export const STARTING = 'Starting VSCodium. The first start can take a few minutes.';

export const NO_THREAD = 'Open a thread first. There is no workspace to open.';

export const DOWNLOADING = 'Downloading the bundled VSCodium editor. The first run can take a few minutes.';

export const EXTRACTING = 'Unpacking the bundled VSCodium editor.';

/** The Linux tarball's desktop binary opens a window and keeps running, so the start never ends and
 * the panel never names it. This line says what to do instead. */
export const DESKTOP_WINDOW_LINE = "If a VSCodium window opens instead, PATH points at the desktop binary: close it and add the install's bin folder.";

/**
 * The wait that ended without an answer. On Linux the desktop binary in the tarball can open a window
 * and keep running, so only this message can tell the person what happened.
 * @param {string} [platform]
 * @returns {string}
 */
export function startupTimeout(platform = proc.platform) {
  const base = 'VSCodium took too long to start. Press Try again.';
  return platform === 'linux' ? `${base}\n${DESKTOP_WINDOW_LINE}` : base;
}

export const STARTUP_TIMEOUT = startupTimeout();

/** @typedef {import('./server.js').FailureKind} FailureKind */

/** @type {Record<FailureKind, string>} */
const PANEL_TEXT = {
  start: 'VSCodium did not start. Press Try again.',
  missing: 'VSCodium was not found on this computer. Install VSCodium, then put its CLI launcher bin/codium on PATH (bin/codium.cmd on Windows; on Linux add the install\'s bin folder). On macOS, run Shell Command: Install \'codium\' command in PATH. Then press Try again.',
  launcher: 'The "codium" on PATH is not the CLI launcher. Put the VSCodium install\'s bin/codium on PATH (bin/codium.cmd on Windows), then press Try again. On macOS, run Shell Command: Install \'codium\' command in PATH.',
  denied: "VSCodium cannot use a permission it needs yet. Approve this plugin's permissions, then press Try again.",
  bundle: 'The bundled VSCodium editor did not install. Press Try again.',
  port: 'Another program is using a port VSCodium needs. Close it, then press Try again.',
  timeout: STARTUP_TIMEOUT,
  stopped: 'VSCodium stopped. Press Try again.',
  folder: "VSCodium could not open this thread's folder. Press Try again.",
};

/**
 * @param {FailureKind} kind
 * @returns {string}
 */
export function panelText(kind) {
  return PANEL_TEXT[kind];
}

/**
 * The status block, one row per line: a crash tail stays lines instead of one run-on paragraph.
 * @param {string} text
 * @returns {string[]}
 */
export function statusLines(text) {
  return (text || STARTING).split('\n');
}

/**
 * The message a person can act on: a denied power names the permission, anything else says what happened.
 * @param {unknown} error
 * @returns {string}
 */
export function plainError(error) {
  if (isNotGranted(error)) {
    return "VSCodium cannot use a permission it needs yet. Approve this plugin's permissions, then try again.";
  }
  return error instanceof Error ? error.message : String(error);
}
