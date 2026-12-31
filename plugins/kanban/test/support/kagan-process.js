// @ts-check
import { readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync(new URL("../../kagan.json", import.meta.url), "utf8"));
const granted = new Set((manifest.powers?.run ?? []).map((entry) => entry.program));

export const state = { calls: [], result: { exitCode: 1, stdout: "", stderr: "" }, handler: null };
export function reset() {
  state.calls.length = 0;
  state.result = { exitCode: 1, stdout: "", stderr: "" };
  state.handler = null;
}
export async function run(program, args, options) {
  // The host refuses a program the manifest does not grant, so a test fails when a grant is lost.
  if (!granted.has(program)) throw new Error(`program ${program} is not granted for run`);
  state.calls.push({ program, args, options, stdin: options?.stdin });
  if (state.handler) return state.handler(program, args, options);
  return state.result;
}
