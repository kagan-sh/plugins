// @ts-check
import { log, openPanel } from "kagan/host";
import { fail, next, reply } from "kagan/jobs";
import { cli } from "./cli.js";
import { message, PANEL, watch } from "./panel.js";

watch().catch(error => {
  log("debug", `Timeline stopped watching: ${error instanceof Error ? error.message : String(error)}`);
});

for (;;) {
  const job = await next();
  handle(job).then(
    (value) => reply(job.id, value === undefined ? null : value),
    (error) => fail(job.id, error instanceof Error ? error.message : String(error)),
  );
}

/** @param {import("kagan/jobs").Job} job */
async function handle(job) {
  if (job.kind === "cli") return cli(/** @type {any} */ (job));
  if (job.kind === "command" && job.command === "open") {
    openPanel(PANEL).catch(error => log("warn", `Timeline did not open: ${error}`));
    return null;
  }
  if (job.kind === "page" && job.panelId === PANEL) return message(job.message);
  throw new Error(`Unknown job ${job.kind}`);
}
