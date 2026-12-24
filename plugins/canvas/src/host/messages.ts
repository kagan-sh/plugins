import type { Answered } from "../cards.ts";
import type { Item } from "../blocks.ts";
import type { NoteElement } from "../model.ts";
import { shellWord } from "../text.ts";

// What an agent hears when a person leaves a note, or uses a card or a visual. Text from the canvas is quoted as
// JSON, so none of it can close its quote or add a line that reads like someone else. The words
// never say who pressed: a ui driver can press too.
const q = (value: unknown) => JSON.stringify(value);

export function answered(canvas: string, id: string, card: Answered): string {
  if (card.type === "check") {
    const { results } = card.answer;
    const tried = (works: boolean) => results.filter((result) => result.works === works).map((result) => `${q(card.items[result.item]!.text)}${result.note ? ` (${q(result.note)})` : ""}`);
    const untried = card.items.filter((_, i) => !results.some((result) => result.item === i)).map((item) => q(item.text));
    const parts = [["Broken", tried(false)], ["Works", tried(true)], ["Not tried", untried]] as const;
    return [`[Canvas ${q(canvas)}] Check ${id} (${q(card.goal)}) was answered.`, ...parts.filter(([, items]) => items.length > 0).map(([name, items]) => `${name}: ${items.join(", ")}.`)].join(" ");
  }
  if (card.type === "draft") {
    const how = card.answer.text === card.text ? "approved as written." : `approved with changes. Final text: ${q(card.answer.text)}.`;
    return `[Canvas ${q(canvas)}] Draft ${id} (${q(card.for)}) was ${how}`;
  }
  const option = card.options.find((candidate) => candidate.id === card.answer.pick);
  return [
    `[Canvas ${q(canvas)}] Decision ${id} (${q(card.question)}) was answered.`,
    ...(option === undefined ? [] : [`Picked option ${q(option.id)} (${q(option.label)}).`]),
    ...(card.answer.text === undefined ? [] : [`Written answer: ${q(card.answer.text)}.`]),
  ].join(" ");
}

const named = (item: Item) => `${item.id}${item.title ? ` (${q(item.title)})` : ""}`;

export function noted(canvas: string, note: NoteElement, on: Item | undefined): string {
  return `[Canvas ${q(canvas)}] Note ${note.id}${on === undefined ? "" : ` on ${named(on)}`}: ${q(note.text)}. \`kg canvas show ${shellWord(canvas)} ${note.id}\` draws it and what it is on.`;
}

export function pressed(canvas: string, item: Item, press: { action: string; value?: string; fields: Record<string, string | boolean> }): string {
  return [
    `[Canvas ${q(canvas)}] Button ${q(press.action)} was pressed on ${named(item)}.`,
    ...(press.value === undefined ? [] : [`Value: ${q(press.value)}.`]),
    ...(Object.keys(press.fields).length === 0 ? [] : [`Fields: ${q(press.fields)}.`]),
  ].join(" ");
}
