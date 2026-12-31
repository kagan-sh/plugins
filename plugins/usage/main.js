// @ts-check

import { log, openPanel, setStatus } from 'kagan/host';
import { fail, next, reply } from 'kagan/jobs';
import { post } from 'kagan/panel';
import { run as runProcess } from 'kagan/process';
import { readFile, writeFile } from 'fs/promises';
import os from 'os';
import proc from 'process';
import { errorMessage } from './lib/format.js';
import { createTracker } from './lib/tracker.js';

const PANEL = 'usage';

const tracker = createTracker({
  runProcess,
  readFile: (path, encoding) => /** @type {Promise<string>} */ (readFile(path, encoding)),
  writeFile,
  fetch: (url, init) => fetch(url, init),
  homedir: () => os.homedir(),
  dataDir: () => /** @type {{ dataDir?: string }} */ (proc).dataDir ?? '',
  storage: localStorage,
  setStatus,
  post,
  log,
  panelId: PANEL,
});

void tracker.refresh();

/** @param {import('kagan/jobs').Job} job */
async function handle(job) {
  if (job.kind === 'command' && job.command === 'open') {
    void tracker.refresh();
    await openPanel(PANEL);
    return null;
  }
  if (job.kind === 'command' && job.command === 'refresh') {
    await tracker.refresh({ force: true });
    return null;
  }
  if (job.kind === 'schedule' && job.name === 'refresh') {
    await tracker.refresh();
    return null;
  }
  if (job.kind === 'page') {
    return tracker.handlePage(job.message);
  }
  throw new Error(`Unknown job ${job.kind}`);
}

for (;;) {
  const job = await next();
  handle(job).then(
    (value) => reply(job.id, value === undefined ? null : value),
    (error) => {
      const message = errorMessage(error);
      log('error', message);
      fail(job.id, message);
    },
  );
}
