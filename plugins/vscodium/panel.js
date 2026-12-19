// @ts-check
// Wires the panel state machine (controller.js) to kagan's host, panel and editor-server helpers.

import { context, log, onContextChanged } from 'kagan/host';
import { load, post } from 'kagan/panel';
import { createPanel } from './controller.js';
import { ensureServer, detailOf, kindOf, listenServer, noticeOf, pending, serverActive, startStatus } from './runtime.js';
import { threadFolder } from './workspace.js';

const panel = createPanel({
  context,
  log,
  onContextChanged,
  load,
  post,
  ensureServer,
  startStatus,
  kindOf,
  detailOf,
  noticeOf,
  pending,
  serverActive,
  threadFolder,
});

listenServer((event) => {
  panel.serverEvent(event).catch(() => {});
});

export const { onPage, sync, watchContext } = panel;
