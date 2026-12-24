import { arrayAt, booleanAt, each, enumAt, fail, has, literalAt, numberAt, popPath, pushPath, recordAt, regexAt, schema, strict, stringAt, type Obj } from "./schema.ts";
import { plainIssue } from "./errors.ts";

// Typed cards: small JSON an agent writes instead of HTML, drawn the same way every time.
// A plan shows steps, a decision asks the person to pick, a check asks them to try things, a
// draft is words for them to fix and approve, and a finding states a claim with its evidence.

export const CARD_TYPES = ["plan", "decision", "check", "draft", "finding"] as const;
export const STEP_STATES = ["todo", "doing", "done", "blocked", "skipped"] as const;

export type StepState = (typeof STEP_STATES)[number];
export type Confidence = "low" | "medium" | "high";
export type PlanStep = { text: string; state?: StepState; note?: string };
export type PlanCard = { type: "plan"; steps: PlanStep[]; assumptions?: string[] };
export type Evidence = { kind: "observed" | "claim"; text: string };
export type Finding = { type: "finding"; claim: string; evidence?: Evidence[] };
export type Option = { id: string; label: string; detail?: string; reversible?: boolean; show?: string; pros?: string[]; cons?: string[] };
export type Answer = { pick?: string; text?: string };
export type Decision = { type: "decision"; question: string; options: Option[]; recommend?: string; why?: string; confidence?: Confidence; blocking?: boolean; answer?: Answer };
export type CheckItem = { text: string; how?: string };
export type Result = { item: number; works: boolean; note?: string };
export type Check = { type: "check"; goal: string; items: CheckItem[]; answer?: { results: Result[] } };
export type Draft = { type: "draft"; for: string; text: string; answer?: { text: string } };
export type Card = PlanCard | Decision | Check | Draft | Finding;
/** What an agent may write: everything but the person's answer. */
export type CardInput = PlanCard | Omit<Decision, "answer"> | Omit<Check, "answer"> | Omit<Draft, "answer"> | Finding;
/** A card the person answers. */
type Asking = Decision | Check | Draft;
export type Answered = (Decision & { answer: Answer }) | (Check & { answer: { results: Result[] } }) | (Draft & { answer: { text: string } });
/** What the person sends from a card: a pick, words, or how each item went. */
export type Given = Answer & { results?: Result[] };

/** The most a person can write back on a card. */
export const SAID_MAX = 8000;
const LIST_MAX = 40;
const OPTION_ID = "An option id is lowercase letters, digits and dashes";

const words = (o: Obj, key: string, max: number): string => stringAt(o[key], key, 1, max);
const optionalWords = (o: Obj, key: string, max: number): string | undefined => (has(o, key) ? words(o, key, max) : undefined);

function parsePlan(v: unknown): PlanCard {
  const o = recordAt(v, null);
  strict(o, ["type", "steps", "assumptions"]);
  literalAt("plan", o.type, "type");
  const raw = arrayAt(o.steps, "steps", 1, LIST_MAX);
  pushPath("steps");
  const steps = each(raw, (item): PlanStep => {
    const step = recordAt(item, null);
    strict(step, ["text", "state", "note"]);
    const text = words(step, "text", 300);
    const state = has(step, "state") ? enumAt(STEP_STATES, step.state, "state") : undefined;
    const note = optionalWords(step, "note", 300);
    return { text, ...(state === undefined ? {} : { state }), ...(note === undefined ? {} : { note }) };
  });
  popPath();
  if (!has(o, "assumptions")) return { type: "plan", steps };
  const rawAssumptions = arrayAt(o.assumptions, "assumptions", 0, LIST_MAX);
  pushPath("assumptions");
  const assumptions = each(rawAssumptions, (item) => stringAt(item, null, 1, 300));
  popPath();
  return { type: "plan", steps, assumptions };
}

function parseFinding(v: unknown): Finding {
  const o = recordAt(v, null);
  strict(o, ["type", "claim", "evidence"]);
  literalAt("finding", o.type, "type");
  const claim = words(o, "claim", 600);
  if (!has(o, "evidence")) return { type: "finding", claim };
  const raw = arrayAt(o.evidence, "evidence", 0, LIST_MAX);
  pushPath("evidence");
  const evidence = each(raw, (item): Evidence => {
    const entry = recordAt(item, null);
    strict(entry, ["kind", "text"]);
    return { kind: enumAt(["observed", "claim"] as const, entry.kind, "kind"), text: words(entry, "text", 600) };
  });
  popPath();
  return { type: "finding", claim, evidence };
}

const optionId = (value: unknown, key: string): string => regexAt(value, key, /^[a-z0-9][a-z0-9-]{0,31}$/, OPTION_ID);

function optionalPoints(o: Obj, key: string): string[] | undefined {
  if (!has(o, key)) return undefined;
  const raw = arrayAt(o[key], key, 0, 5);
  pushPath(key);
  const out = each(raw, (item) => stringAt(item, null, 1, 200));
  popPath();
  return out;
}

function parseOption(item: unknown): Option {
  const o = recordAt(item, null);
  strict(o, ["id", "label", "detail", "reversible", "show", "pros", "cons"]);
  const id = optionId(o.id, "id");
  const label = words(o, "label", 120);
  const detail = optionalWords(o, "detail", 400);
  const reversible = has(o, "reversible") ? booleanAt(o.reversible, "reversible") : undefined;
  const show = optionalWords(o, "show", 16_384);
  const pros = optionalPoints(o, "pros");
  const cons = optionalPoints(o, "cons");
  return {
    id,
    label,
    ...(detail === undefined ? {} : { detail }),
    ...(reversible === undefined ? {} : { reversible }),
    ...(show === undefined ? {} : { show }),
    ...(pros === undefined ? {} : { pros }),
    ...(cons === undefined ? {} : { cons }),
  };
}

function checkDecision(card: { options: Option[]; recommend?: string; why?: string }): void {
  const ids = card.options.map((option) => option.id);
  if (new Set(ids).size !== ids.length) fail("options", "Option ids must differ");
  if (card.recommend === undefined) return;
  if (!ids.includes(card.recommend)) fail("recommend", `"${card.recommend}" is not an option id`);
  if (card.why === undefined) fail("why", "A recommendation needs a reason");
}

function parseDecisionBase(o: Obj, extra: readonly string[] = []): Omit<Decision, "answer"> {
  strict(o, ["type", "question", "options", "recommend", "why", "confidence", "blocking", ...extra]);
  literalAt("decision", o.type, "type");
  const question = words(o, "question", 300);
  const raw = arrayAt(o.options, "options", 2, LIST_MAX);
  pushPath("options");
  const options = each(raw, parseOption);
  popPath();
  const recommend = has(o, "recommend") ? optionId(o.recommend, "recommend") : undefined;
  const why = optionalWords(o, "why", 600);
  const confidence = has(o, "confidence") ? enumAt(["low", "medium", "high"] as const, o.confidence, "confidence") : undefined;
  const blocking = has(o, "blocking") ? booleanAt(o.blocking, "blocking") : undefined;
  const card = {
    type: "decision" as const,
    question,
    options,
    ...(recommend === undefined ? {} : { recommend }),
    ...(why === undefined ? {} : { why }),
    ...(confidence === undefined ? {} : { confidence }),
    ...(blocking === undefined ? {} : { blocking }),
  };
  checkDecision(card);
  return card;
}

function parseAnswer(v: unknown): Answer {
  const o = recordAt(v, null);
  strict(o, ["pick", "text"]);
  const pick = has(o, "pick") ? optionId(o.pick, "pick") : undefined;
  const text = optionalWords(o, "text", SAID_MAX);
  return { ...(pick === undefined ? {} : { pick }), ...(text === undefined ? {} : { text }) };
}

function parseDecisionInput(v: unknown): Omit<Decision, "answer"> {
  return parseDecisionBase(recordAt(v, null));
}

function parseDecisionCard(v: unknown): Decision {
  const o = recordAt(v, null);
  const answer = has(o, "answer") ? parseAnswer(o.answer) : undefined;
  const card = parseDecisionBase(o, ["answer"]);
  return answer === undefined ? card : { ...card, answer };
}

function parseCheckBase(o: Obj, extra: readonly string[] = []): Omit<Check, "answer"> {
  strict(o, ["type", "goal", "items", ...extra]);
  literalAt("check", o.type, "type");
  const goal = words(o, "goal", 300);
  const raw = arrayAt(o.items, "items", 1, LIST_MAX);
  pushPath("items");
  const items = each(raw, (item): CheckItem => {
    const entry = recordAt(item, null);
    strict(entry, ["text", "how"]);
    const text = words(entry, "text", 300);
    const how = optionalWords(entry, "how", 400);
    return { text, ...(how === undefined ? {} : { how }) };
  });
  popPath();
  return { type: "check", goal, items };
}

function parseCheckInput(v: unknown): Omit<Check, "answer"> {
  return parseCheckBase(recordAt(v, null));
}

function parseResult(item: unknown): Result {
  const o = recordAt(item, null);
  strict(o, ["item", "works", "note"]);
  const at = numberAt(o.item, "item", { int: true, min: 0, max: 39 });
  const works = booleanAt(o.works, "works");
  const note = optionalWords(o, "note", 1000);
  return { item: at, works, ...(note === undefined ? {} : { note }) };
}

function parseResultsAnswer(v: unknown): { results: Result[] } {
  const o = recordAt(v, null);
  strict(o, ["results"]);
  const raw = arrayAt(o.results, "results", 1, LIST_MAX);
  pushPath("results");
  const results = each(raw, parseResult);
  popPath();
  return { results };
}

function parseCheckCard(v: unknown): Check {
  const o = recordAt(v, null);
  const rawAnswer = has(o, "answer") ? o.answer : undefined;
  if (rawAnswer !== undefined) {
    pushPath("answer");
    const answer = parseResultsAnswer(rawAnswer);
    popPath();
    return { ...parseCheckBase(o, ["answer"]), answer };
  }
  return parseCheckBase(o);
}

function parseDraftBase(o: Obj, extra: readonly string[] = []): Omit<Draft, "answer"> {
  strict(o, ["type", "for", "text", ...extra]);
  literalAt("draft", o.type, "type");
  return { type: "draft", for: words(o, "for", 200), text: words(o, "text", SAID_MAX) };
}

function parseDraftInput(v: unknown): Omit<Draft, "answer"> {
  return parseDraftBase(recordAt(v, null));
}

function parseApproved(v: unknown): { text: string } {
  const o = recordAt(v, null);
  strict(o, ["text"]);
  return { text: words(o, "text", SAID_MAX) };
}

function parseDraftCard(v: unknown): Draft {
  const o = recordAt(v, null);
  const rawAnswer = has(o, "answer") ? o.answer : undefined;
  if (rawAnswer !== undefined) {
    pushPath("answer");
    const answer = parseApproved(rawAnswer);
    popPath();
    return { ...parseDraftBase(o, ["answer"]), answer };
  }
  return parseDraftBase(o);
}

function parseCardInput(v: unknown): CardInput {
  const o = recordAt(v, null);
  switch (o.type) {
    case "plan":
      return parsePlan(v);
    case "decision":
      return parseDecisionInput(v);
    case "check":
      return parseCheckInput(v);
    case "draft":
      return parseDraftInput(v);
    case "finding":
      return parseFinding(v);
    default:
      fail("type", `must be one of: ${CARD_TYPES.join(", ")}`);
  }
}

function parseCard(v: unknown): Card {
  const o = recordAt(v, null);
  switch (o.type) {
    case "plan":
      return parsePlan(v);
    case "decision":
      return parseDecisionCard(v);
    case "check":
      return parseCheckCard(v);
    case "draft":
      return parseDraftCard(v);
    case "finding":
      return parseFinding(v);
    default:
      fail("type", `must be one of: ${CARD_TYPES.join(", ")}`);
  }
}

export const cardInputSchema = schema(parseCardInput);
export const cardSchema = schema(parseCard);
export const resultSchema = schema(parseResult);

const isAsking = (card: Card): card is Asking => card.type === "decision" || card.type === "check" || card.type === "draft";
export const isOpen = (card: Card): card is Asking => isAsking(card) && card.answer === undefined;
export const isAnswered = (card: Card): card is Answered => isAsking(card) && card.answer !== undefined;
/** Options with something to look at stand side by side. */
export const isComparing = (card: CardInput): boolean => card.type === "decision" && card.options.some((o) => o.show !== undefined || o.pros !== undefined || o.cons !== undefined);

/** The card as an agent writes it. */
export function unanswered(card: Card): CardInput {
  if (!isAsking(card)) return card;
  const { answer: _answer, ...asked } = card;
  return asked;
}
/** What the person was asked. When it changes, an old answer no longer fits. */
function asked(card: CardInput): string {
  switch (card.type) {
    case "decision":
      return JSON.stringify([card.question, card.options]);
    case "check":
      return JSON.stringify([card.goal, card.items]);
    case "draft":
      return JSON.stringify([card.for, card.text]);
    default:
      return "";
  }
}

const isIndex = (key: string) => /^(0|[1-9]\d*)$/.test(key);
type Json = Record<string, unknown> | unknown[];

/** Sets one dotted path. A number picks a list entry, `-` adds one at the end, and null removes what is there. */
function setPath(root: Json, path: string, value: unknown): void {
  const keys = path.split(".");
  if (keys.some((key) => key === "" || key === "__proto__" || key === "constructor" || key === "prototype")) throw new Error(`set: bad path "${path}"`);
  if (keys[0] === "type" || keys[0] === "answer") throw new Error(`set: "${keys[0]}" cannot be changed`);
  let at = root;
  keys.forEach((key, i) => {
    const last = i === keys.length - 1;
    if (Array.isArray(at) && key !== "-" && !isIndex(key)) throw new Error(`set: "${path}" needs a number or - at "${key}"`);
    const slot = Array.isArray(at) && key === "-" ? String(at.length) : key;
    if (Array.isArray(at) && Number(slot) > at.length) throw new Error(`set: "${path}" is past the end of the list`);
    const holder = at as Record<string, unknown>;
    if (last && value === null) {
      if (Array.isArray(at)) at.splice(Number(slot), 1);
      else delete holder[slot];
    } else if (last) holder[slot] = value;
    else {
      const following = keys[i + 1]!;
      holder[slot] ??= following === "-" || isIndex(following) ? [] : {};
      if (typeof holder[slot] !== "object") throw new Error(`set: "${path}" goes through a value that is not a list or an object`);
      at = holder[slot] as Json;
    }
  });
}

/** A copy of the card with each path set. `steps.2.state: "done"` costs an agent a few tokens; the whole card costs many. */
export function patchCard(card: Card, set: Record<string, unknown>): Card {
  const before = unanswered(card);
  const draft = JSON.parse(JSON.stringify(before)) as Json;
  for (const [path, value] of Object.entries(set)) setPath(draft, path, value);
  const checked = cardInputSchema.safeParse(draft);
  if (!checked.success) throw new Error(plainIssue(checked.error));
  const next = checked.data;
  return isAnswered(card) && asked(next) === asked(before) ? ({ ...next, answer: card.answer } as Card) : next;
}

/** Puts the person's answer on the card: an option, their own words, or both; how each item went; or the final words of a draft. */
export function answerCard(card: Card, { pick, text: words, results }: Given): Answered {
  if (!isAsking(card)) throw new Error("This card asks nothing");
  if (card.answer !== undefined) throw new Error("This card is already answered");
  if (card.type === "check") {
    if (results === undefined) throw new Error("Say how at least one item went");
    const missing = results.find((result) => card.items[result.item] === undefined);
    if (missing !== undefined) throw new Error(`No item ${missing.item}`);
    return { ...card, answer: { results } };
  }
  const text = words?.trim();
  if (card.type === "draft") {
    if (!text) throw new Error("A draft needs words");
    return { ...card, answer: { text } };
  }
  if (pick !== undefined && !card.options.some((option) => option.id === pick)) throw new Error(`No option "${pick}"`);
  if (pick === undefined && !text) throw new Error("Pick an option or write an answer");
  return { ...card, answer: { ...(pick === undefined ? {} : { pick }), ...(text ? { text } : {}) } };
}

/** A card's state on one line, as an agent reads it. */
export function cardSummary(card: Card): string {
  const q = (value: string) => JSON.stringify(value);
  switch (card.type) {
    case "plan": {
      const at = card.steps.findIndex((step) => step.state === "doing" || step.state === "blocked");
      const now = at < 0 ? "" : `, step ${at} ${card.steps[at]!.state} ${q(card.steps[at]!.text)}`;
      return `plan ${card.steps.filter((step) => step.state === "done").length}/${card.steps.length} done${now}`;
    }
    case "decision": {
      const { answer } = card;
      const state = answer === undefined ? `open, options ${card.options.map((option) => option.id).join(" ")}` : `answered${answer.pick ? ` ${answer.pick}` : ""}${answer.text ? ` in words ${q(answer.text)}` : ""}`;
      return `decision ${q(card.question)} ${state}`;
    }
    case "check": {
      if (card.answer === undefined) return `check ${q(card.goal)} open, ${card.items.length} to try`;
      const { results } = card.answer;
      const broken = results.filter((result) => !result.works);
      const said = broken.map((result) => ` ${result.item} ${q(card.items[result.item]!.text)}${result.note ? ` (${q(result.note)})` : ""}`).join(",");
      return `check ${q(card.goal)} answered, ${results.length - broken.length} work, ${broken.length} broken, ${card.items.length - results.length} not tried${said && `; broken:${said}`}`;
    }
    case "draft": {
      const { answer } = card;
      const state = answer === undefined ? `open, ${card.text.length} characters` : answer.text === card.text ? "approved as written" : `approved with changes ${q(answer.text)}`;
      return `draft ${q(card.for)} ${state}`;
    }
    case "finding":
      return `finding ${q(card.claim)} ${(card.evidence ?? []).filter((entry) => entry.kind === "observed").length} observed`;
  }
}

/** A first guess at a card's height, until the panel draws it and measures it. */
export function guessCardHeight(card: Card, w: number): number {
  const perLine = Math.max(20, w / 7);
  const lines = (text: string | undefined) => (text === undefined ? 0 : Math.ceil(text.length / perLine));
  const sum = (counts: number[]) => counts.reduce((total, count) => total + count, 0);
  const body = (() => {
    switch (card.type) {
      case "plan":
        return sum(card.steps.map((step) => lines(step.text) + lines(step.note))) + (card.assumptions === undefined ? 0 : 1 + sum(card.assumptions.map(lines)));
      case "decision":
        return 7 + lines(card.question) + lines(card.why) + sum(card.options.map((option) => 1.5 + lines(option.detail)));
      case "check":
        return 4 + lines(card.goal) + sum(card.items.map((item) => 1.5 + lines(item.text) + lines(item.how)));
      case "draft":
        return 4 + lines(card.for) + sum(card.text.split("\n").map((line) => Math.max(1, lines(line))));
      case "finding":
        return lines(card.claim) + sum((card.evidence ?? []).map((entry) => lines(entry.text)));
    }
  })();
  return Math.round(60 + body * 21);
}
