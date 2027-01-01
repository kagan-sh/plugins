// @ts-check
let sequence = 0;

/**
 * Builds a wire-shaped EventJob for tests. Only real wire event types are accepted.
 * `panel.closed` carries no thread or project id, matching its host payload.
 * @template {import("kagan/jobs").EventJob["type"]} T
 * @param {T} type
 * @param {string} [threadId]
 * @param {unknown} [data]
 * @returns {import("kagan/jobs").EventJob}
 */
export function eventJob(type, threadId = "thr_test", data = null) {
  const panel = type === "panel.closed";
  return /** @type {import("kagan/jobs").EventJob} */ ({
    id: `job_${++sequence}`,
    kind: "event",
    type,
    threadId: panel ? null : threadId,
    projectId: panel ? null : "prj_test",
    data,
  });
}
