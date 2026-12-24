import { arraySchema } from "../schema.ts";
import { elementSchema, type Doc, type Element } from "../model.ts";

export type Stack = "history" | "future";
/** One saved step: the elements a canvas had, as JSON. */
export type Step = { id: number; elements: string };

/** What a save does to the undo stacks, in the same transaction as the document. */
export type StepChange =
  /** An edit: keep what was there before it, drop the redo steps, and hold at most `depth` steps. */
  | { push: string; depth: number }
  /** An undo or a redo: take `step` off its stack and put what was there before on the other one. */
  | { take: Step; push: string; to: Stack };

/** Where the store keeps canvases: the plugin's own database file. */
export type CanvasRows = {
  migrate(): Promise<unknown>;
  /** The saved document's JSON. */
  get(name: string): Promise<string | undefined>;
  names(): Promise<string[]>;
  save(name: string, doc: string, updatedAt: number, steps?: StepChange): Promise<void>;
  /** Replaces the document without touching when it was last edited. */
  saveDoc(name: string, doc: string): Promise<void>;
  /** The step an undo or a redo goes to. */
  last(name: string, stack: Stack): Promise<Step | undefined>;
  remove(names: string[]): Promise<void>;
  /** The canvas a thread keeps, when it has one of its own. */
  canvasOf(threadId: string): Promise<string | undefined>;
  /** Gives a thread its canvas, in place of the one it had. */
  keep(threadId: string, name: string): Promise<void>;
};

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const isDoc = (value: unknown): value is Doc => {
  const doc = value as Partial<Doc> | null | undefined;
  return typeof doc?.name === "string" && Number.isInteger(doc.rev) && Number.isInteger(doc.next) && Array.isArray(doc.elements);
};

/**
 * The saved document. A corrupt row fails with a sentence a person can act on. The elements were
 * checked before they were saved. Checking all of them again on every read costs too much: kagan
 * stops a plugin that computes for 50 ms.
 */
export function docOf(text: string, name: string): Doc {
  const doc = json(text);
  if (!isDoc(doc)) throw new Error(`canvas "${name}" could not be read: the saved data is damaged`);
  return doc;
}

const elementsSchema = arraySchema(elementSchema);

/** The elements of a step, or undefined for a step from a format before 1.0.0. */
export function elementsOf(step: Step): Element[] | undefined {
  const result = elementsSchema.safeParse(json(step.elements));
  return result.success ? result.data : undefined;
}
