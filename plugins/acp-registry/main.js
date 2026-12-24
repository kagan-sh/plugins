// @ts-check
// ACP Registry plugin: wiring only. Catalog logic lives in lib/catalog.js.

import { log, openPanel, openUrl, toast } from 'kagan/host';
import { fail, next, reply } from 'kagan/jobs';
import { post } from 'kagan/panel';
import { list as listPrograms, remove as removeProgram, save as saveProgram } from 'kagan/programs';
import proc from 'process';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { errorText } from './lib/error.js';
import { createCatalog } from './lib/catalog.js';
import { runCli } from './lib/cli.js';

const PANEL = 'registry';

const catalog = createCatalog({
  fetch: (url, init) => fetch(url, init),
  fs: {
    mkdir,
    readFile: (path, encoding) => /** @type {Promise<string>} */ (readFile(path, encoding)),
    writeFile,
  },
  dataDir: () => /** @type {{ dataDir?: string }} */ (proc).dataDir ?? '',
  listPrograms,
  saveProgram,
  removeProgram,
  log,
  toast,
  post,
  openUrl,
});

/** @param {import('kagan/jobs').Job} job */
async function handle(job) {
  if (job.kind === 'command' && job.command === 'open') {
    void catalog.ensureCatalog();
    await openPanel(PANEL);
    return null;
  }
  if (job.kind === 'command' && job.command === 'refresh') {
    void catalog.ensureCatalog({ refresh: true });
    await openPanel(PANEL);
    return null;
  }
  if (job.kind === 'page') return catalog.handlePage(job.message);
  if (job.kind === 'cli') return runCli(job, catalog);
  throw new Error(`Unknown job ${job.kind}`);
}

for (;;) {
  const job = await next();
  handle(job).then(
    (value) => reply(job.id, value === undefined ? null : value),
    (error) => {
      const message = errorText(error);
      log('error', message);
      fail(job.id, message);
    },
  );
}
