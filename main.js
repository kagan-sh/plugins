// @ts-check
import { View } from "gpui-kit";
import { log, openPanel } from "kagan/host";
import { fail, next, reply } from "kagan/jobs";
import { cli } from "./cli.js";
export { TimelinePanel } from "./panel.js";

export default class Plugin extends View {
  init(/** @type {unknown} */ _props, /** @type {import("gpui-kit").AsyncContext} */ cx) {
    cx.spawn(async () => {
      for (;;) {
        const job = await next();
        handle(job).then(value => reply(job.id, value), error => fail(job.id, String(error)));
      }
    });
  }

  render() {
    return "";
  }
}

/** @param {import("kagan/jobs").Job} job */
async function handle(job) {
  if (job.kind === "cli") return cli(/** @type {any} */ (job));
  if (job.kind === "command" && job.command === "open") {
    // The panel follows the thread on screen, so it needs no props. Opening is not awaited:
    // the job replies at once and a slow frame never holds the job loop.
    openPanel("timeline").catch(error => log("warn", `Timeline did not open: ${error}`));
    return null;
  }
  throw new Error(`Unknown job ${job.kind}`);
}
