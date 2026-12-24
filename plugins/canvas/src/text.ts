import { isBlock } from "./blocks.ts";
import { contentBounds, elementBounds, exportText, layoutNotes, layoutReport } from "./diagram.ts";
import type { Doc, Element } from "./model.ts";

/** Where the drawing sits, so an agent can place new work beside it. */
export function summary(doc: Doc): string {
  const bounds = contentBounds(doc);
  const count = doc.elements.length;
  if (bounds === null) return `canvas "${doc.name}" is empty; draw near 0,0`;
  return `canvas "${doc.name}": ${count} element${count === 1 ? "" : "s"} using ${Math.round(bounds.x)},${Math.round(bounds.y)} to ${Math.round(bounds.x + bounds.w)},${Math.round(bounds.y + bounds.h)}`;
}

export const shellWord = (word: string) => (/^[\w.][\w.-]*$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`);

const isGuessed = (element: Element) => element.type === "visual" && element.guessed === true;
const guessNote = (elements: Element[]) => (elements.some(isGuessed) ? "A height with ? is a guess until the panel draws it. Then what is under it moves down by itself: leave no extra room." : "");

export function dump(doc: Doc): string {
  return [summary(doc), exportText(doc), guessNote(doc.elements), layoutReport(layoutNotes(doc))].filter((part) => part !== "").join("\n\n");
}

/**
 * What an edit did, so a small edit on a big canvas gets a small reply. What it added comes back as an
 * id and a place, because the agent just wrote the rest. Layout notes
 * are the ones this edit caused or that touch what it changed; older ones elsewhere are counted.
 */
export function changes(before: Doc, after: Doc, added: string[]): string {
  const old = new Set(exportText(before).split("\n"));
  const changed = after.elements.length === 0 ? [] : exportText(after).split("\n").filter((line) => !old.has(line));
  const kept = new Set(after.elements.map((element) => element.id));
  const deleted = before.elements.filter((element) => !kept.has(element.id)).map((element) => element.id);
  const touched = new Set(changed.map((line) => line.split(" ")[0]!));
  const earlier = new Set(layoutNotes(before).map((note) => note.text));
  const notes = layoutNotes(after);
  const relevant = notes.filter((note) => !earlier.has(note.text) || note.ids.some((id) => touched.has(id)));
  const elsewhere = notes.length - relevant.length;
  const fresh = after.elements.filter((element) => added.includes(element.id));
  const placed = fresh.map((element) => {
      if (!isBlock(element)) return element.id;
      const { x, y, w, h } = elementBounds(element, after.elements);
      return `${element.id} ${Math.round(x)},${Math.round(y)} ${Math.round(w)}x${Math.round(h)}${isGuessed(element) ? "?" : ""}`;
    });
  return [
    summary(after),
    added.length === 0 ? "" : `added: ${placed.join("; ")}`,
    guessNote(fresh),
    deleted.length === 0 ? "" : `deleted: ${deleted.join(" ")}`,
    changed.filter((line) => !added.includes(line.split(" ")[0]!)).join("\n"),
    layoutReport(relevant),
    elsewhere === 0 ? "" : `${elsewhere} older layout note${elsewhere === 1 ? "" : "s"} elsewhere`,
  ]
    .filter((part) => part !== "")
    .join("\n");
}

/**
 * One canvas per name, however the name was typed. Same rule 0.1.6 used, so rows it wrote are
 * found by the same name.
 */
export function normalizeName(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/[​-‍﻿]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .slice(0, 80);
}
