/** Well under the 50 ms after which kagan stops a plugin, because a step can stall for 30 ms in the live app. */
const STRETCH_MS = 5;
/** Rest per unit of work. kagan also stops a plugin that computes for over 30% of 5 seconds. */
const REST = 3;

/** When the shared stretch began. Concurrent calls work and rest together, so any number stays near 25% busy. */
let from = 0;
/** Calls running layout steps now. A call that joins them shares their clock. */
let active = 0;
let resting: Promise<void> | undefined;

/** Thrown when work passes its time limit. */
export class OutOfTime extends Error {}

function rest(ms: number): Promise<void> {
  const wait = new Promise<void>((done) => {
    setTimeout(() => {
      resting = undefined;
      from = Date.now();
      done();
    }, ms);
  });
  resting = wait;
  return wait;
}

/** Runs the steps to the end and gives their result, with a rest after each short stretch. Only a timer starts a new stretch; a promise does not. Throws OutOfTime once Date.now() reaches `until`. */
export async function inStretches<T>(steps: Iterator<void, T>, until = Infinity): Promise<T> {
  // A quiet spell before the first call is not work.
  if (active === 0) from = Date.now();
  active++;
  try {
    for (;;) {
      if (resting !== undefined) {
        await resting;
        continue;
      }
      if (Date.now() >= until) throw new OutOfTime();
      const step = steps.next();
      if (step.done) return step.value;
      // A reentrant call may have started a rest during this step.
      if (resting !== undefined) continue;
      if (Date.now() >= until) throw new OutOfTime();
      const spent = Date.now() - from;
      if (spent < STRETCH_MS) continue;
      await rest(spent * REST);
    }
  } finally {
    active--;
  }
}
