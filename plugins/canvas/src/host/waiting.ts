import { isOpen } from "../cards.ts";
import type { Doc } from "../model.ts";

/** The line in kagan's activity strip while cards on this canvas wait for the person, or null. */
export function waitingLine(doc: Doc | undefined): { text: string; tooltip: string } | null {
  const open = (doc?.elements ?? []).filter((e) => e.type === "card" && isOpen(e.card)).length;
  if (doc === undefined || open === 0) return null;
  return { text: open === 1 ? "1 card needs you" : `${open} cards need you`, tooltip: `On the canvas "${doc.name}"` };
}
