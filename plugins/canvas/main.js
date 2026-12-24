// src/main.ts
import { fail as fail2, next, reply } from "kagan/jobs";
import { post } from "kagan/panel";
import { context, log, onContextChanged, openPanel, pasteIntoThread, setStatus, threadOnScreen, writeClipboardPng } from "kagan/host";
import { send as sendChat } from "kagan/chat";
import { migrate, query, transaction } from "kagan/database";
import { get, project, projects, send as sendThread } from "kagan/threads";
import { mkdir, readFile } from "fs/promises";
import process from "process";

// src/errors.ts
function errorMessage(cause) {
  return cause instanceof Error ? cause.message : String(cause);
}
function plainIssue(error) {
  const issue = error.issues[0];
  const where = issue.path.length === 0 ? "" : ` (${issue.path.map(String).join(" \u203A ")})`;
  return `That change is not valid${where}: ${issue.message}`;
}

// src/blocks.ts
var isItem = (e) => e.type === "card" || e.type === "visual";
var isBlock = (e) => e.type === "box" || e.type === "note" || isItem(e);

// src/schema.ts
var RUN = Symbol("run");
var Invalid = class extends Error {
  issue;
  constructor(issue) {
    super(issue.message);
    this.issue = issue;
  }
};
var trace = [];
function pushPath(key) {
  trace.push(key);
}
function popPath() {
  trace.pop();
}
function fail(key, message) {
  throw new Invalid({ path: key === null ? trace.slice() : [...trace, key], message });
}
function schema(parse) {
  return {
    safeParse(value) {
      trace = [];
      try {
        return { success: true, data: parse(value) };
      } catch (error) {
        trace = [];
        if (error instanceof Invalid) return { success: false, error: { issues: [error.issue] } };
        throw error;
      }
    },
    parse(value) {
      trace = [];
      try {
        return parse(value);
      } catch (error) {
        trace = [];
        if (error instanceof Invalid) throw new Error(error.issue.message);
        throw error;
      }
    },
    [RUN]: parse
  };
}
function node(element, value) {
  return element[RUN](value);
}
function isObj(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function codePoints(value) {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 55296 && unit <= 56319 && i + 1 < value.length) {
      const next2 = value.charCodeAt(i + 1);
      if (next2 >= 56320 && next2 <= 57343) i++;
    }
    count++;
  }
  return count;
}
function has(o, key) {
  return Object.prototype.hasOwnProperty.call(o, key) && o[key] !== void 0;
}
function recordAt(value, key) {
  if (value === void 0) fail(key, "is missing");
  if (!isObj(value)) fail(key, "expected an object");
  return value;
}
function strict(o, allowed) {
  for (const key of Object.keys(o)) {
    if (!allowed.includes(key)) fail(key, `unknown key "${key}"`);
  }
}
function stringAt(value, key, min = 0, max = Number.POSITIVE_INFINITY) {
  if (value === void 0) fail(key, "is missing");
  if (typeof value !== "string") fail(key, "expected a string");
  const tooShort = value.length < min || min > 1 && value.length < min * 2 && codePoints(value) < min;
  if (tooShort) fail(key, min === 1 ? "must not be empty" : `must be at least ${min} characters`);
  if (value.length > max && codePoints(value) > max) fail(key, max === 1 ? "must be at most 1 character" : `must be at most ${max} characters`);
  return value;
}
function numberAt(value, key, options = {}) {
  if (value === void 0) fail(key, "is missing");
  if (typeof value !== "number" || Number.isNaN(value) || options.finite !== false && !Number.isFinite(value)) fail(key, "expected a number");
  if (options.int === true && !Number.isSafeInteger(value)) fail(key, "expected a whole number");
  if (options.positive === true && value <= 0) fail(key, "must be greater than 0");
  if (options.min !== void 0 && value < options.min) fail(key, `must be at least ${options.min}`);
  if (options.max !== void 0 && value > options.max) fail(key, `must be at most ${options.max}`);
  return value;
}
function booleanAt(value, key) {
  if (value === void 0) fail(key, "is missing");
  if (typeof value !== "boolean") fail(key, "expected true or false");
  return value;
}
function literalAt(expected, value, key) {
  if (value === void 0) fail(key, "is missing");
  if (value !== expected) fail(key, `expected ${JSON.stringify(expected)}`);
  return value;
}
function nullableAt(value, parse) {
  return value === null ? null : parse(value);
}
function enumAt(values, value, key, message) {
  if (value === void 0) fail(key, "is missing");
  if (typeof value !== "string" || !values.includes(value))
    fail(key, message ?? `must be one of: ${values.join(", ")}`);
  return value;
}
function regexAt(value, key, pattern, message, min = 0, max = Number.POSITIVE_INFINITY) {
  const text = stringAt(value, key, min, max);
  if (!pattern.test(text)) fail(key, message);
  return text;
}
function arrayAt(value, key, min = 0, max = Number.POSITIVE_INFINITY) {
  if (value === void 0) fail(key, "is missing");
  if (!Array.isArray(value)) fail(key, "expected a list");
  if (value.length < min) fail(key, min === 1 ? "needs at least one item" : `needs at least ${min} items`);
  if (value.length > max) fail(key, max === 1 ? "takes at most one item" : `takes at most ${max} items`);
  return value;
}
function each(items, parse) {
  const out = new Array(items.length);
  for (let i = 0; i < items.length; i++) {
    pushPath(i);
    out[i] = parse(items[i], i);
    popPath();
  }
  return out;
}
function arraySchema(element, min = 0, max = Number.POSITIVE_INFINITY) {
  return schema((value) => {
    const list = arrayAt(value, null, min, max);
    return each(list, (item) => node(element, item));
  });
}

// src/cards.ts
var CARD_TYPES = ["plan", "decision", "check", "draft", "finding"];
var STEP_STATES = ["todo", "doing", "done", "blocked", "skipped"];
var SAID_MAX = 8e3;
var LIST_MAX = 40;
var OPTION_ID = "An option id is lowercase letters, digits and dashes";
var words = (o, key, max) => stringAt(o[key], key, 1, max);
var optionalWords = (o, key, max) => has(o, key) ? words(o, key, max) : void 0;
function parsePlan(v) {
  const o = recordAt(v, null);
  strict(o, ["type", "steps", "assumptions"]);
  literalAt("plan", o.type, "type");
  const raw = arrayAt(o.steps, "steps", 1, LIST_MAX);
  pushPath("steps");
  const steps = each(raw, (item) => {
    const step = recordAt(item, null);
    strict(step, ["text", "state", "note"]);
    const text = words(step, "text", 300);
    const state = has(step, "state") ? enumAt(STEP_STATES, step.state, "state") : void 0;
    const note = optionalWords(step, "note", 300);
    return { text, ...state === void 0 ? {} : { state }, ...note === void 0 ? {} : { note } };
  });
  popPath();
  if (!has(o, "assumptions")) return { type: "plan", steps };
  const rawAssumptions = arrayAt(o.assumptions, "assumptions", 0, LIST_MAX);
  pushPath("assumptions");
  const assumptions = each(rawAssumptions, (item) => stringAt(item, null, 1, 300));
  popPath();
  return { type: "plan", steps, assumptions };
}
function parseFinding(v) {
  const o = recordAt(v, null);
  strict(o, ["type", "claim", "evidence"]);
  literalAt("finding", o.type, "type");
  const claim = words(o, "claim", 600);
  if (!has(o, "evidence")) return { type: "finding", claim };
  const raw = arrayAt(o.evidence, "evidence", 0, LIST_MAX);
  pushPath("evidence");
  const evidence = each(raw, (item) => {
    const entry = recordAt(item, null);
    strict(entry, ["kind", "text"]);
    return { kind: enumAt(["observed", "claim"], entry.kind, "kind"), text: words(entry, "text", 600) };
  });
  popPath();
  return { type: "finding", claim, evidence };
}
var optionId = (value, key) => regexAt(value, key, /^[a-z0-9][a-z0-9-]{0,31}$/, OPTION_ID);
function optionalPoints(o, key) {
  if (!has(o, key)) return void 0;
  const raw = arrayAt(o[key], key, 0, 5);
  pushPath(key);
  const out = each(raw, (item) => stringAt(item, null, 1, 200));
  popPath();
  return out;
}
function parseOption(item) {
  const o = recordAt(item, null);
  strict(o, ["id", "label", "detail", "reversible", "show", "pros", "cons"]);
  const id = optionId(o.id, "id");
  const label = words(o, "label", 120);
  const detail = optionalWords(o, "detail", 400);
  const reversible = has(o, "reversible") ? booleanAt(o.reversible, "reversible") : void 0;
  const show2 = optionalWords(o, "show", 16384);
  const pros = optionalPoints(o, "pros");
  const cons = optionalPoints(o, "cons");
  return {
    id,
    label,
    ...detail === void 0 ? {} : { detail },
    ...reversible === void 0 ? {} : { reversible },
    ...show2 === void 0 ? {} : { show: show2 },
    ...pros === void 0 ? {} : { pros },
    ...cons === void 0 ? {} : { cons }
  };
}
function checkDecision(card) {
  const ids = card.options.map((option) => option.id);
  if (new Set(ids).size !== ids.length) fail("options", "Option ids must differ");
  if (card.recommend === void 0) return;
  if (!ids.includes(card.recommend)) fail("recommend", `"${card.recommend}" is not an option id`);
  if (card.why === void 0) fail("why", "A recommendation needs a reason");
}
function parseDecisionBase(o, extra = []) {
  strict(o, ["type", "question", "options", "recommend", "why", "confidence", "blocking", ...extra]);
  literalAt("decision", o.type, "type");
  const question = words(o, "question", 300);
  const raw = arrayAt(o.options, "options", 2, LIST_MAX);
  pushPath("options");
  const options = each(raw, parseOption);
  popPath();
  const recommend = has(o, "recommend") ? optionId(o.recommend, "recommend") : void 0;
  const why = optionalWords(o, "why", 600);
  const confidence = has(o, "confidence") ? enumAt(["low", "medium", "high"], o.confidence, "confidence") : void 0;
  const blocking = has(o, "blocking") ? booleanAt(o.blocking, "blocking") : void 0;
  const card = {
    type: "decision",
    question,
    options,
    ...recommend === void 0 ? {} : { recommend },
    ...why === void 0 ? {} : { why },
    ...confidence === void 0 ? {} : { confidence },
    ...blocking === void 0 ? {} : { blocking }
  };
  checkDecision(card);
  return card;
}
function parseAnswer(v) {
  const o = recordAt(v, null);
  strict(o, ["pick", "text"]);
  const pick = has(o, "pick") ? optionId(o.pick, "pick") : void 0;
  const text = optionalWords(o, "text", SAID_MAX);
  return { ...pick === void 0 ? {} : { pick }, ...text === void 0 ? {} : { text } };
}
function parseDecisionInput(v) {
  return parseDecisionBase(recordAt(v, null));
}
function parseDecisionCard(v) {
  const o = recordAt(v, null);
  const answer2 = has(o, "answer") ? parseAnswer(o.answer) : void 0;
  const card = parseDecisionBase(o, ["answer"]);
  return answer2 === void 0 ? card : { ...card, answer: answer2 };
}
function parseCheckBase(o, extra = []) {
  strict(o, ["type", "goal", "items", ...extra]);
  literalAt("check", o.type, "type");
  const goal = words(o, "goal", 300);
  const raw = arrayAt(o.items, "items", 1, LIST_MAX);
  pushPath("items");
  const items = each(raw, (item) => {
    const entry = recordAt(item, null);
    strict(entry, ["text", "how"]);
    const text = words(entry, "text", 300);
    const how = optionalWords(entry, "how", 400);
    return { text, ...how === void 0 ? {} : { how } };
  });
  popPath();
  return { type: "check", goal, items };
}
function parseCheckInput(v) {
  return parseCheckBase(recordAt(v, null));
}
function parseResult(item) {
  const o = recordAt(item, null);
  strict(o, ["item", "works", "note"]);
  const at = numberAt(o.item, "item", { int: true, min: 0, max: 39 });
  const works = booleanAt(o.works, "works");
  const note = optionalWords(o, "note", 1e3);
  return { item: at, works, ...note === void 0 ? {} : { note } };
}
function parseResultsAnswer(v) {
  const o = recordAt(v, null);
  strict(o, ["results"]);
  const raw = arrayAt(o.results, "results", 1, LIST_MAX);
  pushPath("results");
  const results = each(raw, parseResult);
  popPath();
  return { results };
}
function parseCheckCard(v) {
  const o = recordAt(v, null);
  const rawAnswer = has(o, "answer") ? o.answer : void 0;
  if (rawAnswer !== void 0) {
    pushPath("answer");
    const answer2 = parseResultsAnswer(rawAnswer);
    popPath();
    return { ...parseCheckBase(o, ["answer"]), answer: answer2 };
  }
  return parseCheckBase(o);
}
function parseDraftBase(o, extra = []) {
  strict(o, ["type", "for", "text", ...extra]);
  literalAt("draft", o.type, "type");
  return { type: "draft", for: words(o, "for", 200), text: words(o, "text", SAID_MAX) };
}
function parseDraftInput(v) {
  return parseDraftBase(recordAt(v, null));
}
function parseApproved(v) {
  const o = recordAt(v, null);
  strict(o, ["text"]);
  return { text: words(o, "text", SAID_MAX) };
}
function parseDraftCard(v) {
  const o = recordAt(v, null);
  const rawAnswer = has(o, "answer") ? o.answer : void 0;
  if (rawAnswer !== void 0) {
    pushPath("answer");
    const answer2 = parseApproved(rawAnswer);
    popPath();
    return { ...parseDraftBase(o, ["answer"]), answer: answer2 };
  }
  return parseDraftBase(o);
}
function parseCardInput(v) {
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
function parseCard(v) {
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
var cardInputSchema = schema(parseCardInput);
var cardSchema = schema(parseCard);
var resultSchema = schema(parseResult);
var isAsking = (card) => card.type === "decision" || card.type === "check" || card.type === "draft";
var isOpen = (card) => isAsking(card) && card.answer === void 0;
var isAnswered = (card) => isAsking(card) && card.answer !== void 0;
var isComparing = (card) => card.type === "decision" && card.options.some((o) => o.show !== void 0 || o.pros !== void 0 || o.cons !== void 0);
function unanswered(card) {
  if (!isAsking(card)) return card;
  const { answer: _answer, ...asked2 } = card;
  return asked2;
}
function asked(card) {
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
var isIndex = (key) => /^(0|[1-9]\d*)$/.test(key);
function setPath(root, path, value) {
  const keys = path.split(".");
  if (keys.some((key) => key === "" || key === "__proto__" || key === "constructor" || key === "prototype")) throw new Error(`set: bad path "${path}"`);
  if (keys[0] === "type" || keys[0] === "answer") throw new Error(`set: "${keys[0]}" cannot be changed`);
  let at = root;
  keys.forEach((key, i) => {
    const last = i === keys.length - 1;
    if (Array.isArray(at) && key !== "-" && !isIndex(key)) throw new Error(`set: "${path}" needs a number or - at "${key}"`);
    const slot = Array.isArray(at) && key === "-" ? String(at.length) : key;
    if (Array.isArray(at) && Number(slot) > at.length) throw new Error(`set: "${path}" is past the end of the list`);
    const holder = at;
    if (last && value === null) {
      if (Array.isArray(at)) at.splice(Number(slot), 1);
      else delete holder[slot];
    } else if (last) holder[slot] = value;
    else {
      const following = keys[i + 1];
      holder[slot] ??= following === "-" || isIndex(following) ? [] : {};
      if (typeof holder[slot] !== "object") throw new Error(`set: "${path}" goes through a value that is not a list or an object`);
      at = holder[slot];
    }
  });
}
function patchCard(card, set) {
  const before = unanswered(card);
  const draft = JSON.parse(JSON.stringify(before));
  for (const [path, value] of Object.entries(set)) setPath(draft, path, value);
  const checked = cardInputSchema.safeParse(draft);
  if (!checked.success) throw new Error(plainIssue(checked.error));
  const next2 = checked.data;
  return isAnswered(card) && asked(next2) === asked(before) ? { ...next2, answer: card.answer } : next2;
}
function answerCard(card, { pick, text: words2, results }) {
  if (!isAsking(card)) throw new Error("This card asks nothing");
  if (card.answer !== void 0) throw new Error("This card is already answered");
  if (card.type === "check") {
    if (results === void 0) throw new Error("Say how at least one item went");
    const missing = results.find((result) => card.items[result.item] === void 0);
    if (missing !== void 0) throw new Error(`No item ${missing.item}`);
    return { ...card, answer: { results } };
  }
  const text = words2?.trim();
  if (card.type === "draft") {
    if (!text) throw new Error("A draft needs words");
    return { ...card, answer: { text } };
  }
  if (pick !== void 0 && !card.options.some((option) => option.id === pick)) throw new Error(`No option "${pick}"`);
  if (pick === void 0 && !text) throw new Error("Pick an option or write an answer");
  return { ...card, answer: { ...pick === void 0 ? {} : { pick }, ...text ? { text } : {} } };
}
function cardSummary(card) {
  const q2 = (value) => JSON.stringify(value);
  switch (card.type) {
    case "plan": {
      const at = card.steps.findIndex((step) => step.state === "doing" || step.state === "blocked");
      const now = at < 0 ? "" : `, step ${at} ${card.steps[at].state} ${q2(card.steps[at].text)}`;
      return `plan ${card.steps.filter((step) => step.state === "done").length}/${card.steps.length} done${now}`;
    }
    case "decision": {
      const { answer: answer2 } = card;
      const state = answer2 === void 0 ? `open, options ${card.options.map((option) => option.id).join(" ")}` : `answered${answer2.pick ? ` ${answer2.pick}` : ""}${answer2.text ? ` in words ${q2(answer2.text)}` : ""}`;
      return `decision ${q2(card.question)} ${state}`;
    }
    case "check": {
      if (card.answer === void 0) return `check ${q2(card.goal)} open, ${card.items.length} to try`;
      const { results } = card.answer;
      const broken = results.filter((result) => !result.works);
      const said = broken.map((result) => ` ${result.item} ${q2(card.items[result.item].text)}${result.note ? ` (${q2(result.note)})` : ""}`).join(",");
      return `check ${q2(card.goal)} answered, ${results.length - broken.length} work, ${broken.length} broken, ${card.items.length - results.length} not tried${said && `; broken:${said}`}`;
    }
    case "draft": {
      const { answer: answer2 } = card;
      const state = answer2 === void 0 ? `open, ${card.text.length} characters` : answer2.text === card.text ? "approved as written" : `approved with changes ${q2(answer2.text)}`;
      return `draft ${q2(card.for)} ${state}`;
    }
    case "finding":
      return `finding ${q2(card.claim)} ${(card.evidence ?? []).filter((entry) => entry.kind === "observed").length} observed`;
  }
}
function guessCardHeight(card, w) {
  const perLine = Math.max(20, w / 7);
  const lines = (text) => text === void 0 ? 0 : Math.ceil(text.length / perLine);
  const sum = (counts) => counts.reduce((total, count) => total + count, 0);
  const body = (() => {
    switch (card.type) {
      case "plan":
        return sum(card.steps.map((step) => lines(step.text) + lines(step.note))) + (card.assumptions === void 0 ? 0 : 1 + sum(card.assumptions.map(lines)));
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

// src/constants.ts
var WORLD_LIMIT = 1e6;
var COLORS = ["default", "red", "green", "yellow", "blue", "magenta", "cyan", "gray"];
var ARROWHEAD_SIZE = 25;
var LABEL_FONT = 18;
var ARROW_FONT = 16;
var LINE_H = 20;
var BOX_PAD = 12;
var TEXT_MAX_W = 640;
var NOTE_W = 220;
var NOTE_H = 120;
var ITEM_W = 420;
var COMPARE_W = 760;
var VISUAL_H = 240;

// src/fonts/metrics.ts
var ASCII = [
  261,
  233,
  405,
  600,
  600,
  933,
  701,
  226,
  326,
  326,
  451,
  600,
  233,
  427,
  233,
  290,
  600,
  600,
  600,
  600,
  600,
  600,
  600,
  600,
  600,
  600,
  233,
  233,
  600,
  600,
  600,
  447,
  947,
  733,
  679,
  675,
  747,
  586,
  551,
  729,
  764,
  262,
  331,
  634,
  548,
  858,
  741,
  771,
  637,
  771,
  673,
  618,
  607,
  731,
  694,
  1104,
  655,
  601,
  593,
  324,
  290,
  324,
  600,
  500,
  361,
  533,
  587,
  465,
  587,
  534,
  340,
  590,
  572,
  237,
  241,
  508,
  301,
  861,
  572,
  560,
  587,
  587,
  365,
  483,
  358,
  565,
  518,
  844,
  530,
  517,
  466,
  361,
  270,
  361,
  600
];
var OTHER = {
  "\u2026": 700,
  "\u2013": 500,
  "\u2014": 1e3,
  "\xB7": 233,
  "\u2022": 524,
  "\xD7": 600,
  "\u2018": 233,
  "\u2019": 233,
  "\u201C": 405,
  "\u201D": 405
};
function advance(char) {
  const code = char.codePointAt(0) ?? 32;
  if (code >= 32 && code <= 126) return ASCII[code - 32];
  return OTHER[char] ?? (code < 8192 ? 600 : 1e3);
}
var ASCENT = 1.011;
var DESCENT = 0.353;
var INK_TOP = 0.712;
var INK_BOTTOM = 0.19;

// src/layout.ts
function textWidth(text, size) {
  return unitsOf(text) / 1e3 * size;
}
function unitsOf(text) {
  let units = 0;
  for (const char of text) units += advance(char);
  return units;
}
function wrapLines(text, maxWidth, size) {
  const fits = (units) => units / 1e3 * size <= maxWidth;
  const space = advance(" ");
  const lines = [];
  for (const paragraph of text.split(/\r?\n/)) {
    if (paragraph === "") {
      lines.push("");
      continue;
    }
    let current = "";
    let units = 0;
    for (const word of paragraph.split(/\s+/)) {
      const wide = unitsOf(word);
      const next2 = current === "" ? wide : units + space + wide;
      if (fits(next2)) {
        current = current === "" ? word : `${current} ${word}`;
        units = next2;
        continue;
      }
      if (current !== "") lines.push(current);
      current = "";
      units = 0;
      for (const char of word) {
        const step = advance(char);
        if (current !== "" && !fits(units + step)) {
          lines.push(current);
          current = "";
          units = 0;
        }
        current += char;
        units += step;
      }
    }
    if (current !== "") lines.push(current);
  }
  return lines.length === 0 ? [""] : lines;
}
function boxLabelLines(label, w) {
  return wrapLines(label, Math.max(LABEL_FONT, w - BOX_PAD * 2), LABEL_FONT);
}
function visibleBoxLines(label, w, h) {
  const lines = boxLabelLines(label, w);
  const maxLines = Math.max(1, Math.floor((h - BOX_PAD * 2) / LINE_H));
  return lines.slice(0, maxLines);
}
function boxHeightForLabel(w, label) {
  if (label === void 0 || label === "") return 0;
  return BOX_PAD * 2 + boxLabelLines(label, w).length * LINE_H;
}
function boxLabelRect(box) {
  if (box.label === void 0 || box.label === "") return null;
  const lines = visibleBoxLines(box.label, box.w, box.h);
  const w = Math.max(...lines.map((line) => textWidth(line, LABEL_FONT)));
  const h = (lines.length - 1) * LINE_H + LABEL_FONT * (INK_TOP + INK_BOTTOM);
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}
function textLines(text) {
  return wrapLines(text, TEXT_MAX_W, LABEL_FONT);
}
function textBounds(x, y, text) {
  const lines = textLines(text);
  const width = Math.max(...lines.map((line) => textWidth(line, LABEL_FONT)), LABEL_FONT / 2);
  return {
    x,
    y: y - LABEL_FONT * ASCENT,
    w: width,
    h: LABEL_FONT * (ASCENT + DESCENT) + (lines.length - 1) * LINE_H
  };
}
function textInk(x, y, text) {
  const { w, h } = textBounds(x, y, text);
  return { x, y: y - LABEL_FONT * INK_TOP, w, h: h - LABEL_FONT * (ASCENT + DESCENT) + LABEL_FONT * (INK_TOP + INK_BOTTOM) };
}

// src/attach.ts
var isBound = (e) => e.type === "arrow" && (e.from !== void 0 || e.to !== void 0);
function pointsBounds(points) {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}
function shapeBounds(e) {
  switch (e.type) {
    case "text":
      return textBounds(e.x, e.y, e.text);
    case "path":
      return pointsBounds(e.points.map(([x, y]) => ({ x, y })));
    default:
      return { x: e.x, y: e.y, w: e.w, h: e.h };
  }
}
function centredIn(e, area) {
  if (isBound(e)) return false;
  const b = e.type === "arrow" ? pointsBounds([{ x: e.x1, y: e.y1 }, { x: e.x2, y: e.y2 }]) : shapeBounds(e);
  const x = b.x + b.w / 2;
  const y = b.y + b.h / 2;
  return x >= area.x && x <= area.x + area.w && y >= area.y && y <= area.y + area.h;
}
function marksOn(item, elements) {
  return elements.slice(elements.indexOf(item) + 1).filter((e) => !isItem(e) && centredIn(e, item));
}
function itemUnder(mark, elements) {
  if (isItem(mark)) return void 0;
  return elements.slice(0, elements.indexOf(mark)).filter((e) => isItem(e) && centredIn(mark, e)).at(-1);
}
function translated(e, dx, dy) {
  if (isBlock(e) || e.type === "text") return { ...e, x: e.x + dx, y: e.y + dy };
  if (e.type === "path") return { ...e, points: e.points.map(([x, y]) => [x + dx, y + dy]) };
  return isBound(e) ? e : { ...e, x1: e.x1 + dx, y1: e.y1 + dy, x2: e.x2 + dx, y2: e.y2 + dy };
}

// src/place.ts
var GAP = 40;
var crowds = (a, b) => a.x < b.x + b.w + GAP && b.x < a.x + a.w + GAP && a.y < b.y + b.h + GAP && b.y < a.y + a.h + GAP;
function beside(anchor, side, size) {
  switch (side) {
    case "right":
      return { ...size, x: anchor.x + anchor.w + GAP, y: anchor.y };
    case "left":
      return { ...size, x: anchor.x - size.w - GAP, y: anchor.y };
    case "below":
      return { ...size, x: anchor.x, y: anchor.y + anchor.h + GAP };
    case "above":
      return { ...size, x: anchor.x, y: anchor.y - size.h - GAP };
  }
}
function clearSpot(elements, size, near) {
  const shapes = elements.flatMap((e) => e.type === "arrow" ? [] : [shapeBounds(e)]);
  if (near === void 0) {
    if (shapes.length === 0) return { x: 0, y: 0 };
    return { x: Math.round(Math.min(...shapes.map((s) => s.x))), y: Math.round(Math.max(...shapes.map((s) => s.y + s.h))) + GAP };
  }
  if (near.element.type === "arrow") throw new Error("near needs a shape, not an arrow");
  const spot = beside(shapeBounds(near.element), near.side, size);
  const taken = elements.filter(isBlock);
  for (let hit = taken.find((b) => crowds(spot, b)); hit !== void 0; hit = taken.find((b) => crowds(spot, b)))
    spot.y = near.side === "above" ? hit.y - spot.h - GAP : hit.y + hit.h + GAP;
  return { x: Math.round(spot.x), y: Math.round(spot.y) };
}
function withHeight(elements, id, h) {
  const target = elements.find((e) => e.id === id && isBlock(e));
  if (target === void 0) return elements;
  const shifts = /* @__PURE__ */ new Map();
  const settled = [{ was: target, bottom: target.y + h }];
  const below = elements.filter((e) => isBlock(e) && e.y >= target.y + target.h).sort((a, b) => a.y - b.y || b.h - a.h);
  for (const block of below) {
    if (shifts.has(block.id)) continue;
    const needs = settled.filter(({ was }) => was.y + was.h <= block.y && was.x < block.x + block.w && block.x < was.x + was.w).map(({ was, bottom }) => bottom + Math.min(GAP, block.y - was.y - was.h));
    const dy = Math.max(block.y, ...needs) - block.y;
    if (dy === 0) continue;
    for (const e of elements) if (e.id === block.id || e.id !== id && centredIn(e, block)) shifts.set(e.id, dy);
    settled.push({ was: block, bottom: block.y + block.h + dy });
  }
  return elements.map((e) => e.id === id ? { ...target, h } : shifts.has(e.id) ? translated(e, 0, shifts.get(e.id)) : e);
}

// src/model.ts
var ID_RE = /^[batpncv]\d+$/;
var REF_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
var HEADS = ["none", "start", "end", "both"];
var SIDES = ["right", "below", "left", "above"];
var PATH_MESSAGE = `needs 2 to 2000 [x, y] pairs between -${WORLD_LIMIT} and ${WORLD_LIMIT}`;
function coordAt(value, key, positive = false) {
  return numberAt(value, key, { finite: true, min: -WORLD_LIMIT, max: WORLD_LIMIT, ...positive ? { positive: true } : {} });
}
function colorAt(o) {
  return has(o, "color") ? enumAt(COLORS, o.color, "color") : void 0;
}
function optString(o, key, max, min = 0) {
  return has(o, key) ? stringAt(o[key], key, min, max) : void 0;
}
function idAt(value, key) {
  return regexAt(value, key, ID_RE, "must be an element id such as b1");
}
function refAt(value, key) {
  return regexAt(value, key, REF_RE, "must be a letter followed by letters, digits, _ or -", 0, 60);
}
function aliasAt(value, key) {
  const text = refAt(value, key);
  if (ID_RE.test(text)) fail(key, "An alias must not look like an id");
  return text;
}
function stepAt(value, key) {
  return numberAt(value, key, { int: true, min: 1, max: 999 });
}
function pointsAt(value, key) {
  if (value === void 0) fail(key, "is missing");
  if (!Array.isArray(value) || value.length < 2 || value.length > 2e3 || !value.every((point) => Array.isArray(point) && point.length === 2 && point.every((n) => typeof n === "number" && Math.abs(n) <= WORLD_LIMIT)))
    fail(key, PATH_MESSAGE);
  return value;
}
function nearAt(v) {
  const o = recordAt(v, null);
  strict(o, ["id", "side"]);
  const id = refAt(o.id, "id");
  const side = has(o, "side") ? enumAt(SIDES, o.side, "side") : void 0;
  return { id, ...side === void 0 ? {} : { side } };
}
function optionalNear(o) {
  if (!has(o, "near")) return void 0;
  pushPath("near");
  const near = nearAt(o.near);
  popPath();
  return near;
}
function optionalSeat(o) {
  return {
    ...has(o, "x") ? { x: coordAt(o.x, "x") } : {},
    ...has(o, "y") ? { y: coordAt(o.y, "y") } : {},
    ...has(o, "w") ? { w: coordAt(o.w, "w", true) } : {},
    ...has(o, "h") ? { h: coordAt(o.h, "h", true) } : {}
  };
}
function parseBoxInput(v, withId) {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "x", "y", "w", "h", "label", "color"] : ["type", "x", "y", "w", "h", "label", "color"]);
  literalAt("box", o.type, "type");
  const x = coordAt(o.x, "x");
  const y = coordAt(o.y, "y");
  const w = coordAt(o.w, "w", true);
  const h = coordAt(o.h, "h", true);
  const label = optString(o, "label", 200);
  const color = colorAt(o);
  const id = withId ? idAt(o.id, "id") : void 0;
  return {
    type: "box",
    ...id === void 0 ? {} : { id },
    x,
    y,
    w,
    h,
    ...label === void 0 ? {} : { label },
    ...color === void 0 ? {} : { color }
  };
}
function parseArrowInput(v, withId) {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "x1", "y1", "x2", "y2", "heads", "from", "to", "label", "color"] : ["type", "x1", "y1", "x2", "y2", "heads", "from", "to", "label", "color"]);
  literalAt("arrow", o.type, "type");
  const x1 = coordAt(o.x1, "x1");
  const y1 = coordAt(o.y1, "y1");
  const x2 = coordAt(o.x2, "x2");
  const y2 = coordAt(o.y2, "y2");
  const heads = has(o, "heads") ? enumAt(HEADS, o.heads, "heads") : void 0;
  const from2 = has(o, "from") ? refAt(o.from, "from") : void 0;
  const to = has(o, "to") ? refAt(o.to, "to") : void 0;
  const label = optString(o, "label", 200);
  const color = colorAt(o);
  const id = withId ? idAt(o.id, "id") : void 0;
  return {
    type: "arrow",
    ...id === void 0 ? {} : { id },
    x1,
    y1,
    x2,
    y2,
    ...heads === void 0 ? {} : { heads },
    ...from2 === void 0 ? {} : { from: from2 },
    ...to === void 0 ? {} : { to },
    ...label === void 0 ? {} : { label },
    ...color === void 0 ? {} : { color }
  };
}
function parseTextInput(v, withId) {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "x", "y", "text", "color"] : ["type", "x", "y", "text", "color"]);
  literalAt("text", o.type, "type");
  const x = coordAt(o.x, "x");
  const y = coordAt(o.y, "y");
  const text = stringAt(o.text, "text", 1, 500);
  const color = colorAt(o);
  const id = withId ? idAt(o.id, "id") : void 0;
  return { type: "text", ...id === void 0 ? {} : { id }, x, y, text, ...color === void 0 ? {} : { color } };
}
function parsePathInput(v, withId) {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "points", "color"] : ["type", "points", "color"]);
  literalAt("path", o.type, "type");
  const points = pointsAt(o.points, "points");
  const color = colorAt(o);
  const id = withId ? idAt(o.id, "id") : void 0;
  return { type: "path", ...id === void 0 ? {} : { id }, points, ...color === void 0 ? {} : { color } };
}
function parseNoteInput(v, withId) {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "text", "by", "color", "x", "y", "w", "h"] : ["type", "text", "color", "x", "y", "w", "h", "near"]);
  literalAt("note", o.type, "type");
  const text = stringAt(o.text, "text", 1, 2e3);
  const color = colorAt(o);
  if (withId) {
    const id = idAt(o.id, "id");
    const by = optString(o, "by", 200);
    const x = coordAt(o.x, "x");
    const y = coordAt(o.y, "y");
    const w = coordAt(o.w, "w", true);
    const h = coordAt(o.h, "h", true);
    return { type: "note", id, text, ...by === void 0 ? {} : { by }, ...color === void 0 ? {} : { color }, x, y, w, h };
  }
  const near = optionalNear(o);
  return { type: "note", text, ...color === void 0 ? {} : { color }, ...optionalSeat(o), ...near === void 0 ? {} : { near } };
}
function parseCardElement(v, withId) {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "title", "step", "card", "fit", "by", "color", "x", "y", "w", "h"] : ["type", "title", "step", "card", "color", "x", "y", "w", "h", "near"]);
  literalAt("card", o.type, "type");
  const title = optString(o, "title", 120);
  const step = has(o, "step") ? stepAt(o.step, "step") : void 0;
  pushPath("card");
  const card = node(withId ? cardSchema : cardInputSchema, o.card);
  popPath();
  const color = colorAt(o);
  if (withId) {
    const id = idAt(o.id, "id");
    const fit = has(o, "fit") ? literalAt(true, o.fit, "fit") : void 0;
    const by = optString(o, "by", 200);
    const x = coordAt(o.x, "x");
    const y = coordAt(o.y, "y");
    const w = coordAt(o.w, "w", true);
    const h = coordAt(o.h, "h", true);
    return {
      type: "card",
      id,
      ...title === void 0 ? {} : { title },
      ...step === void 0 ? {} : { step },
      card,
      ...fit === void 0 ? {} : { fit },
      ...by === void 0 ? {} : { by },
      ...color === void 0 ? {} : { color },
      x,
      y,
      w,
      h
    };
  }
  const near = optionalNear(o);
  return { type: "card", ...title === void 0 ? {} : { title }, ...step === void 0 ? {} : { step }, card, ...color === void 0 ? {} : { color }, ...optionalSeat(o), ...near === void 0 ? {} : { near } };
}
function parseVisualInput(v, withId) {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "title", "step", "html", "css", "fit", "guessed", "by", "color", "x", "y", "w", "h"] : ["type", "title", "step", "html", "css", "color", "x", "y", "w", "h", "near"]);
  literalAt("visual", o.type, "type");
  const title = optString(o, "title", 120);
  const step = has(o, "step") ? stepAt(o.step, "step") : void 0;
  const html = stringAt(o.html, "html", 1, 65536);
  const css = optString(o, "css", 32768);
  const color = colorAt(o);
  if (withId) {
    const id = idAt(o.id, "id");
    const fit = has(o, "fit") ? literalAt(true, o.fit, "fit") : void 0;
    const guessed = has(o, "guessed") ? literalAt(true, o.guessed, "guessed") : void 0;
    const by = optString(o, "by", 200);
    const x = coordAt(o.x, "x");
    const y = coordAt(o.y, "y");
    const w = coordAt(o.w, "w", true);
    const h = coordAt(o.h, "h", true);
    return {
      type: "visual",
      id,
      ...title === void 0 ? {} : { title },
      ...step === void 0 ? {} : { step },
      html,
      ...css === void 0 ? {} : { css },
      ...fit === void 0 ? {} : { fit },
      ...guessed === void 0 ? {} : { guessed },
      ...by === void 0 ? {} : { by },
      ...color === void 0 ? {} : { color },
      x,
      y,
      w,
      h
    };
  }
  const near = optionalNear(o);
  return { type: "visual", ...title === void 0 ? {} : { title }, ...step === void 0 ? {} : { step }, html, ...css === void 0 ? {} : { css }, ...color === void 0 ? {} : { color }, ...optionalSeat(o), ...near === void 0 ? {} : { near } };
}
function parseElementInput(v) {
  const o = recordAt(v, null);
  if (o.type === void 0) fail("type", "is missing");
  switch (o.type) {
    case "box":
      return parseBoxInput(v, false);
    case "arrow":
      return parseArrowInput(v, false);
    case "text":
      return parseTextInput(v, false);
    case "path":
      return parsePathInput(v, false);
    case "note":
      return parseNoteInput(v, false);
    case "card":
      return parseCardElement(v, false);
    case "visual":
      return parseVisualInput(v, false);
    default:
      fail("type", "must be one of: box, arrow, text, path, note, card, visual");
  }
}
function parseElement(v) {
  const o = recordAt(v, null);
  if (o.type === void 0) fail("type", "is missing");
  switch (o.type) {
    case "box":
      return parseBoxInput(v, true);
    case "arrow":
      return parseArrowInput(v, true);
    case "text":
      return parseTextInput(v, true);
    case "path":
      return parsePathInput(v, true);
    case "note":
      return parseNoteInput(v, true);
    case "card":
      return parseCardElement(v, true);
    case "visual":
      return parseVisualInput(v, true);
    default:
      fail("type", "must be one of: box, arrow, text, path, note, card, visual");
  }
}
var elementInputSchema = schema(parseElementInput);
var elementSchema = schema(parseElement);
var PATCH_KEYS = ["x", "y", "w", "h", "x1", "y1", "x2", "y2", "from", "to", "label", "text", "color", "heads", "title", "step", "html", "css", "card", "set"];
function parsePatch(v) {
  const o = recordAt(v, null);
  strict(o, PATCH_KEYS);
  const patch = {};
  if (has(o, "x")) patch.x = coordAt(o.x, "x");
  if (has(o, "y")) patch.y = coordAt(o.y, "y");
  if (has(o, "w")) patch.w = coordAt(o.w, "w", true);
  if (has(o, "h")) patch.h = o.h === null ? null : coordAt(o.h, "h", true);
  if (has(o, "x1")) patch.x1 = coordAt(o.x1, "x1");
  if (has(o, "y1")) patch.y1 = coordAt(o.y1, "y1");
  if (has(o, "x2")) patch.x2 = coordAt(o.x2, "x2");
  if (has(o, "y2")) patch.y2 = coordAt(o.y2, "y2");
  if (has(o, "from")) patch.from = o.from === null ? null : refAt(o.from, "from");
  if (has(o, "to")) patch.to = o.to === null ? null : refAt(o.to, "to");
  if (has(o, "label")) patch.label = stringAt(o.label, "label", 0, 200);
  if (has(o, "text")) patch.text = stringAt(o.text, "text", 1, 2e3);
  if (has(o, "color")) patch.color = enumAt(COLORS, o.color, "color");
  if (has(o, "heads")) patch.heads = enumAt(HEADS, o.heads, "heads");
  if (has(o, "title")) patch.title = stringAt(o.title, "title", 0, 120);
  if (has(o, "step")) patch.step = o.step === null ? null : stepAt(o.step, "step");
  if (has(o, "html")) patch.html = stringAt(o.html, "html", 1, 65536);
  if (has(o, "css")) patch.css = stringAt(o.css, "css", 0, 32768);
  if (has(o, "card")) {
    pushPath("card");
    patch.card = node(cardInputSchema, o.card);
    popPath();
  }
  if (has(o, "set")) patch.set = recordAt(o.set, "set");
  return patch;
}
function parseOp(v) {
  const o = recordAt(v, null);
  if (o.op === void 0) fail("op", "is missing");
  switch (o.op) {
    case "add": {
      strict(o, ["op", "element", "as"]);
      pushPath("element");
      const element = node(elementInputSchema, o.element);
      popPath();
      const alias = has(o, "as") ? aliasAt(o.as, "as") : void 0;
      return { op: "add", element, ...alias === void 0 ? {} : { as: alias } };
    }
    case "update": {
      strict(o, ["op", "id", "patch"]);
      const id = refAt(o.id, "id");
      pushPath("patch");
      const patch = parsePatch(o.patch);
      popPath();
      return { op: "update", id, patch };
    }
    case "move": {
      strict(o, ["op", "id", "dx", "dy"]);
      return { op: "move", id: refAt(o.id, "id"), dx: coordAt(o.dx, "dx"), dy: coordAt(o.dy, "dy") };
    }
    case "delete":
      strict(o, ["op", "id"]);
      return { op: "delete", id: refAt(o.id, "id") };
    case "clear":
      strict(o, ["op"]);
      return { op: "clear" };
    default:
      fail("op", "must be one of: add, update, move, delete, clear");
  }
}
var opSchema = schema(parseOp);
var opsSchema = arraySchema(opSchema, 1, 500);
function parseDoc(v) {
  const o = recordAt(v, null);
  const name = stringAt(o.name, "name");
  const rev = numberAt(o.rev, "rev", { int: true });
  const next2 = numberAt(o.next, "next", { int: true });
  const raw = arrayAt(o.elements, "elements");
  pushPath("elements");
  const elements = each(raw, (item) => node(elementSchema, item));
  popPath();
  return { name, rev, next: next2, elements };
}
var docSchema = schema(parseDoc);
function emptyDoc(name) {
  return { name, rev: 0, next: 1, elements: [] };
}
var PREFIX = { box: "b", arrow: "a", text: "t", path: "p", note: "n", card: "c", visual: "v" };
var PATCHABLE = {
  box: ["x", "y", "w", "h", "label", "color"],
  arrow: ["x1", "y1", "x2", "y2", "label", "color", "heads"],
  text: ["x", "y", "text", "color"],
  path: ["color"],
  note: ["x", "y", "w", "h", "text", "color"],
  card: ["x", "y", "w", "h", "title", "step", "card", "set", "color"],
  visual: ["x", "y", "w", "h", "title", "step", "html", "css", "color"]
};
function parseOps(batch) {
  const result = opsSchema.safeParse(batch);
  if (!result.success) throw new Error(plainIssue(result.error));
  return result.data;
}
function rangeMessage(error, elements) {
  const issue = error.issues[0];
  const index = issue.path[1];
  const id = issue.path[0] === "elements" && typeof index === "number" ? elements[index]?.id : void 0;
  const last = issue.path[issue.path.length - 1];
  if (id !== void 0 && last === "text") return `${id} is a text; its text holds at most 500 characters. Use a note for more.`;
  if (id !== void 0)
    return `That change would move ${id} past the canvas edge. Coordinates stay between -${WORLD_LIMIT} and ${WORLD_LIMIT}.`;
  return `That change is not valid: ${issue.message}`;
}
function seated({ near, ...input }, elements, find, by) {
  if (input.x === void 0 !== (input.y === void 0)) throw new Error('Give both "x" and "y", or neither');
  if (near !== void 0 && input.x !== void 0) throw new Error('Give "near", or "x" and "y", not both');
  const usual = input.type === "note" ? NOTE_W : input.type === "card" && isComparing(input.card) ? COMPARE_W : ITEM_W;
  const w = input.w ?? usual;
  const guess = () => {
    if (input.type === "note") return Math.max(NOTE_H, boxHeightForLabel(w, input.text));
    return input.type === "card" ? guessCardHeight(input.card, w) : VISUAL_H;
  };
  const h = input.h ?? guess();
  const at = input.x !== void 0 && input.y !== void 0 ? { x: input.x, y: input.y } : clearSpot(elements, { w, h }, near && { element: find(near.id), side: near.side ?? "right" });
  const fits = input.type !== "note" && input.h === void 0;
  return { ...input, ...at, w, h, ...fits ? { fit: true } : {}, ...fits && input.type === "visual" ? { guessed: true } : {}, ...by === void 0 ? {} : { by } };
}
function applyValidatedOps(doc, ops, author) {
  let elements = doc.elements.map((element) => ({ ...element }));
  let next2 = doc.next;
  const added = [];
  const aliases = /* @__PURE__ */ new Map();
  const resolve = (reference) => aliases.get(reference) ?? reference;
  const find = (elementId) => {
    const element = elements.find((candidate) => candidate.id === elementId);
    if (element === void 0) throw new Error(`no element ${elementId}`);
    return element;
  };
  const assertBlock = (elementId) => {
    if (elementId == null) return;
    if (!isBlock(find(elementId))) throw new Error(`${elementId} is not a box, note, card or visual`);
  };
  for (const op of ops) {
    switch (op.op) {
      case "add": {
        const element = op.element.type === "arrow" ? {
          ...op.element,
          ...op.element.from === void 0 ? {} : { from: resolve(op.element.from) },
          ...op.element.to === void 0 ? {} : { to: resolve(op.element.to) }
        } : op.element.type === "note" || op.element.type === "card" || op.element.type === "visual" ? seated(op.element, elements, (reference) => find(resolve(reference)), author) : op.element;
        if (element.type === "arrow") {
          assertBlock(element.from);
          assertBlock(element.to);
          if (element.from !== void 0 && element.from === element.to)
            throw new Error("arrow needs two different ends");
        }
        const elementId = `${PREFIX[element.type]}${next2++}`;
        if (op.as !== void 0) {
          if (aliases.has(op.as)) throw new Error(`alias "${op.as}" is used twice`);
          aliases.set(op.as, elementId);
        }
        elements.push({ ...element, id: elementId });
        added.push(elementId);
        break;
      }
      case "update": {
        const element = find(resolve(op.id));
        const { from: rawFrom, to: rawTo, ...rest2 } = op.patch;
        if (element.type !== "arrow" && (rawFrom !== void 0 || rawTo !== void 0))
          throw new Error(`${op.id} is a ${element.type}; only an arrow has "from" and "to"`);
        const from2 = rawFrom == null ? rawFrom : resolve(rawFrom);
        const to = rawTo == null ? rawTo : resolve(rawTo);
        if (element.type === "arrow") {
          assertBlock(from2);
          assertBlock(to);
          if (from2 === null) delete element.from;
          else if (from2 !== void 0) element.from = from2;
          if (to === null) delete element.to;
          else if (to !== void 0) element.to = to;
          if (element.from !== void 0 && element.from === element.to)
            throw new Error("arrow needs two different ends");
        }
        for (const [key, value] of Object.entries(rest2)) {
          if (!PATCHABLE[element.type].includes(key))
            throw new Error(`${op.id} is a ${element.type}; it has no "${key}"`);
          if (key !== "set" && !(key === "h" && value === null)) element[key] = value;
        }
        if (element.type === "card" && rest2.set !== void 0) element.card = patchCard(element.card, rest2.set);
        if (isItem(element)) {
          if (rest2.step === null) delete element.step;
          if (rest2.h === null) element.fit = true;
          else if (rest2.h !== void 0) {
            delete element.fit;
            if (element.type === "visual") delete element.guessed;
          }
        } else if (rest2.h === null) throw new Error(`${op.id} is a ${element.type}; its "h" is a number`);
        if (element.type === "note" && rest2.h === void 0) element.h = Math.max(element.h, boxHeightForLabel(element.w, element.text));
        break;
      }
      case "move": {
        const element = find(resolve(op.id));
        if (isBound(element)) throw new Error(`${op.id} is attached to a box; move the box instead`);
        const moving = /* @__PURE__ */ new Set([element, ...isItem(element) ? marksOn(element, elements) : []]);
        elements = elements.map((e) => moving.has(e) ? translated(e, op.dx, op.dy) : e);
        break;
      }
      case "delete": {
        const target = resolve(op.id);
        find(target);
        elements = elements.filter(
          (element) => element.id !== target && !(element.type === "arrow" && (element.from === target || element.to === target))
        );
        break;
      }
      case "clear":
        elements = [];
        break;
    }
  }
  const result = { ...doc, rev: doc.rev + 1, next: next2, elements };
  const checked = docSchema.safeParse(result);
  if (!checked.success) throw new Error(rangeMessage(checked.error, elements));
  return { doc: result, added };
}
function saveAnswer(doc, elementId, given) {
  const element = doc.elements.find((e) => e.id === elementId);
  if (element?.type !== "card") throw new Error(`${elementId} is not a card`);
  const card = answerCard(element.card, given);
  return { ...doc, rev: doc.rev + 1, elements: doc.elements.map((e) => e === element ? { ...element, card } : e) };
}
function fitHeights(doc, sizes) {
  const elements = sizes.reduce((current, size) => {
    const element = current.find((e) => e.id === size.id);
    if (element === void 0 || !isItem(element) || element.fit !== true) return current;
    if (element.type === "visual" && element.guessed) {
      const { guessed: _guessed, ...drawn } = element;
      return withHeight(current.map((e) => e === element ? drawn : e), size.id, Math.round(size.h));
    }
    return Math.abs(element.h - size.h) < 2 ? current : withHeight(current, size.id, Math.round(size.h));
  }, doc.elements);
  return elements === doc.elements ? doc : { ...doc, rev: doc.rev + 1, elements };
}

// src/notation.ts
var BOX_W = { min: 200, max: 320, pad: 40 };
var BOX_H = 80;
function boxSize({ label, w }) {
  const words2 = typeof label === "string" ? label : "";
  const width = typeof w === "number" ? w : Math.min(BOX_W.max, Math.max(BOX_W.min, Math.ceil(textWidth(words2, LABEL_FONT) / 20) * 20 + BOX_W.pad));
  return { w: width, h: Math.max(BOX_H, boxHeightForLabel(width, words2)) };
}
function nearOf(near) {
  if (typeof near !== "string") return near;
  const [id, side] = near.trim().split(/\s+/);
  return { id, ...side === void 0 ? {} : { side } };
}
function elementOf(kind, { near, ...fields }) {
  const seat = near === void 0 ? {} : { near: nearOf(near) };
  if (CARD_TYPES.includes(kind)) {
    const { title, step, x, y, w, h, color, ...card } = fields;
    const placed = Object.entries({ title, step, x, y, w, h, color }).filter(([, value]) => value !== void 0);
    return { type: "card", ...Object.fromEntries(placed), ...seat, card: { type: kind, ...card } };
  }
  if (kind === "box") return { type: kind, ...boxSize(fields), ...fields };
  if (kind === "arrow" && fields.from !== void 0 && fields.to !== void 0) return { type: kind, x1: 0, y1: 0, x2: 0, y2: 0, ...fields };
  return { type: kind, ...fields, ...seat };
}
function expanded(op) {
  if (typeof op !== "object" || op === null || "op" in op) return [op];
  const fields = op;
  if ("add" in fields) {
    const { add, as, ...rest2 } = fields;
    return [{ op: "add", ...as === void 0 ? {} : { as }, element: elementOf(add, rest2) }];
  }
  if ("update" in fields) {
    const { update, ...patch } = fields;
    return [{ op: "update", id: update, patch }];
  }
  if ("move" in fields) {
    const { move, ...by } = fields;
    return [{ op: "move", id: move, dx: 0, dy: 0, ...by }];
  }
  if ("delete" in fields) return [fields.delete].flat().map((id) => ({ op: "delete", id }));
  if (fields.clear === true) return [{ op: "clear" }];
  return [op];
}
function readOps(batch) {
  return parseOps(Array.isArray(batch) ? batch.flatMap(expanded) : batch);
}

// src/route.ts
var CLEAR = 16;
var LANE = 14;
var FRAME = 48;
var REACH = 200;
var SHARE_TOL = 8;
var NEAR_TOL = 28;
var BEND = 40;
var PORT_OFF = 24;
var CROSS = 30;
var SHARE_BASE = 2e3;
var SHARE_PX = 50;
var BOX_HIT = 1e5;
var TEXT_HIT = 2e4;
var KIND_COST = [0, 0.1, 0.25];
var LABEL_H = ARROW_FONT * 1.5;
var LABEL_PAD = 12;
var LABEL_CLEAR = 4;
var LABEL_END = 8;
var LABEL_HEAD_END = ARROWHEAD_SIZE;
var LABEL_STEP = 16;
var DX = [1, 0, -1, 0];
var DY = [0, 1, 0, -1];
var [RIGHT, DOWN, LEFT, UP] = [0, 1, 2, 3];
var reverse = (d) => (d + 2) % 4;
var intersects = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
var contains = (outer, inner) => inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
var inflate = (r2, by) => ({ x: r2.x - by, y: r2.y - by, w: r2.w + by * 2, h: r2.h + by * 2 });
var around = (a, b) => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
};
var snap = (n) => Math.round(n * 2) / 2;
function runCrosses(run, r2) {
  return run.horizontal ? r2.y < run.at && run.at < r2.y + r2.h && Math.max(run.lo, r2.x) < Math.min(run.hi, r2.x + r2.w) : r2.x < run.at && run.at < r2.x + r2.w && Math.max(run.lo, r2.y) < Math.min(run.hi, r2.y + r2.h);
}
function runsOf(id, points) {
  const runs = [];
  for (let i = 0; i < points.length - 1; i++) {
    const p = points[i];
    const q2 = points[i + 1];
    if (Math.abs(p.y - q2.y) < 0.5 && Math.abs(p.x - q2.x) >= 0.5)
      runs.push({ id, horizontal: true, at: p.y, lo: Math.min(p.x, q2.x), hi: Math.max(p.x, q2.x) });
    else if (Math.abs(p.x - q2.x) < 0.5 && Math.abs(p.y - q2.y) >= 0.5)
      runs.push({ id, horizontal: false, at: p.x, lo: Math.min(p.y, q2.y), hi: Math.max(p.y, q2.y) });
  }
  return runs;
}
function penalty(run, obstacles, used) {
  let cost = 0;
  for (const o of obstacles) if (runCrosses(run, o.rect)) cost += o.cost;
  for (const u of used) {
    if (u.horizontal === run.horizontal) {
      const apart = Math.abs(u.at - run.at);
      if (apart >= NEAR_TOL) continue;
      const overlap = Math.min(u.hi, run.hi) - Math.max(u.lo, run.lo);
      if (overlap <= 1) continue;
      cost += apart < SHARE_TOL ? SHARE_BASE + SHARE_PX * overlap : overlap;
    } else if (u.at >= run.lo && u.at < run.hi && run.at >= u.lo && run.at <= u.hi) cost += CROSS;
  }
  return cost;
}
function portsOf(r2, other) {
  const along = (lo, len, otherLo, otherLen) => {
    const spots = [
      { at: lo + len / 2, cost: 0 },
      { at: lo + len / 4, cost: PORT_OFF },
      { at: lo + len * 3 / 4, cost: PORT_OFF }
    ];
    const from2 = Math.max(lo, otherLo);
    const to = Math.min(lo + len, otherLo + otherLen);
    if (to - from2 > 1) spots.push({ at: (from2 + to) / 2, cost: 0 });
    return spots.map((spot) => ({ at: snap(spot.at), cost: spot.cost }));
  };
  const ports = [];
  for (const { at, cost } of along(r2.x, r2.w, other.x, other.w)) {
    ports.push({ x: at, y: r2.y, dir: UP, cost });
    ports.push({ x: at, y: r2.y + r2.h, dir: DOWN, cost });
  }
  for (const { at, cost } of along(r2.y, r2.h, other.y, other.h)) {
    ports.push({ x: r2.x, y: at, dir: LEFT, cost });
    ports.push({ x: r2.x + r2.w, y: at, dir: RIGHT, cost });
  }
  return ports;
}
var Heap = class {
  f = [];
  s = [];
  get size() {
    return this.f.length;
  }
  /** The smallest priority; the state stays in the heap. */
  peekPriority() {
    return this.f[0];
  }
  push(f, s) {
    const fs = this.f;
    const ss = this.s;
    let i = fs.length;
    fs.push(f);
    ss.push(s);
    while (i > 0) {
      const p = i - 1 >> 1;
      if (fs[p] <= f) break;
      fs[i] = fs[p];
      ss[i] = ss[p];
      i = p;
    }
    fs[i] = f;
    ss[i] = s;
  }
  /** Removes and returns the state with the smallest priority. */
  popState() {
    const fs = this.f;
    const ss = this.s;
    const top = ss[0];
    const lastF = fs.pop();
    const lastS = ss.pop();
    if (fs.length > 0) {
      let i = 0;
      const n = fs.length;
      for (; ; ) {
        const l = i * 2 + 1;
        if (l >= n) break;
        const c = l + 1 < n && fs[l + 1] < fs[l] ? l + 1 : l;
        if (fs[c] >= lastF) break;
        fs[i] = fs[c];
        ss[i] = ss[c];
        i = c;
      }
      fs[i] = lastF;
      ss[i] = lastS;
    }
    return top;
  }
};
function simplify(points) {
  const out = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last !== void 0 && Math.abs(last.x - p.x) + Math.abs(last.y - p.y) < 0.5) continue;
    const prev = out[out.length - 2];
    if (prev !== void 0 && last !== void 0) {
      const straight = prev.x === last.x && last.x === p.x || prev.y === last.y && last.y === p.y;
      if (straight) out.pop();
    }
    out.push(p);
  }
  return out.length >= 2 ? out : [points[0], points[points.length - 1]];
}
function buildGrid(a, b, others, used) {
  const obstacles = [{ id: "", rect: a, cost: BOX_HIT }, { id: "", rect: b, cost: BOX_HIT }, ...others];
  const xKind = /* @__PURE__ */ new Map();
  const yKind = /* @__PURE__ */ new Map();
  const put = (m, v, kind) => {
    const key = snap(v);
    const was = m.get(key);
    if (was === void 0 || kind < was) m.set(key, kind);
  };
  const rects = obstacles.map((o) => o.rect);
  const lanes = (m, edges) => {
    const sorted = [...new Set(edges)].sort((p, q2) => p - q2);
    put(m, sorted[0] - FRAME, 1);
    put(m, sorted[sorted.length - 1] + FRAME, 1);
    for (let i = 0; i < sorted.length - 1; i++) {
      const gap = sorted[i + 1] - sorted[i];
      const mid = (sorted[i] + sorted[i + 1]) / 2;
      if (gap >= CLEAR * 2) put(m, mid, 0);
      if (gap >= (CLEAR + LANE) * 2) {
        put(m, mid - LANE, 1);
        put(m, mid + LANE, 1);
      }
    }
  };
  for (const r2 of rects) {
    put(xKind, r2.x - CLEAR, 2);
    put(xKind, r2.x + r2.w + CLEAR, 2);
    put(yKind, r2.y - CLEAR, 2);
    put(yKind, r2.y + r2.h + CLEAR, 2);
  }
  lanes(
    xKind,
    rects.flatMap((r2) => [r2.x, r2.x + r2.w])
  );
  lanes(
    yKind,
    rects.flatMap((r2) => [r2.y, r2.y + r2.h])
  );
  const starts = portsOf(a, b);
  const ends = portsOf(b, a);
  for (const p of [...starts, ...ends]) {
    if (p.dir === UP || p.dir === DOWN) put(xKind, p.x, 0);
    else put(yKind, p.y, 0);
  }
  const xs = [...xKind.keys()].sort((p, q2) => p - q2);
  const ys = [...yKind.keys()].sort((p, q2) => p - q2);
  const xk = xs.map((x) => xKind.get(x));
  const yk = ys.map((y) => yKind.get(y));
  const nx = xs.length;
  const ny = ys.length;
  const xIndex = new Map(xs.map((x, i) => [x, i]));
  const yIndex = new Map(ys.map((y, i) => [y, i]));
  const approach = (p) => {
    if (p.dir === UP || p.dir === DOWN) {
      const i2 = xIndex.get(p.x);
      let j2 = -1;
      if (p.dir === UP) {
        for (let k = ny - 1; k >= 0; k--)
          if (ys[k] < p.y - 0.25) {
            j2 = k;
            break;
          }
      }
      if (p.dir === DOWN) {
        for (let k = 0; k < ny; k++)
          if (ys[k] > p.y + 0.25) {
            j2 = k;
            break;
          }
      }
      return j2 < 0 ? null : j2 * nx + i2;
    }
    const j = yIndex.get(p.y);
    let i = -1;
    if (p.dir === LEFT) {
      for (let k = nx - 1; k >= 0; k--)
        if (xs[k] < p.x - 0.25) {
          i = k;
          break;
        }
    }
    if (p.dir === RIGHT) {
      for (let k = 0; k < nx; k++)
        if (xs[k] > p.x + 0.25) {
          i = k;
          break;
        }
    }
    return i < 0 ? null : j * nx + i;
  };
  const stubCost = (p, node2) => {
    const x = xs[node2 % nx];
    const y = ys[Math.floor(node2 / nx)];
    const run = p.dir === UP || p.dir === DOWN ? { horizontal: false, at: x, lo: Math.min(y, p.y), hi: Math.max(y, p.y) } : { horizontal: true, at: y, lo: Math.min(x, p.x), hi: Math.max(x, p.x) };
    return run.hi - run.lo + penalty(run, obstacles, used) + p.cost;
  };
  const lane = (horizontal, at) => ({
    obstacles: obstacles.filter(({ rect }) => horizontal ? rect.y < at && at < rect.y + rect.h : rect.x < at && at < rect.x + rect.w),
    used: used.filter((u) => u.horizontal === horizontal ? Math.abs(u.at - at) < NEAR_TOL : at >= u.lo && at <= u.hi)
  });
  const rows = [];
  const columns = [];
  const hCost = new Float64Array((nx - 1) * ny).fill(NaN);
  const vCost = new Float64Array(nx * (ny - 1)).fill(NaN);
  const edgeCost = (i, j, d) => {
    if (d === RIGHT || d === LEFT) {
      const lo2 = d === RIGHT ? i : i - 1;
      const k2 = j * (nx - 1) + lo2;
      if (Number.isNaN(hCost[k2])) {
        const run = { horizontal: true, at: ys[j], lo: xs[lo2], hi: xs[lo2 + 1] };
        const near = rows[j] ??= lane(true, run.at);
        hCost[k2] = (run.hi - run.lo) * (1 + KIND_COST[yk[j]]) + penalty(run, near.obstacles, near.used);
      }
      return hCost[k2];
    }
    const lo = d === DOWN ? j : j - 1;
    const k = lo * nx + i;
    if (Number.isNaN(vCost[k])) {
      const run = { horizontal: false, at: xs[i], lo: ys[lo], hi: ys[lo + 1] };
      const near = columns[i] ??= lane(false, run.at);
      vCost[k] = (run.hi - run.lo) * (1 + KIND_COST[xk[i]]) + penalty(run, near.obstacles, near.used);
    }
    return vCost[k];
  };
  return { grid: { xs, ys, nx, ny, approach, stubCost, edgeCost }, starts, ends };
}
var SEARCH_STEP = 200;
function* routeBetween(a, b, others, used) {
  const { grid, starts, ends } = buildGrid(a, b, others, used);
  const { xs, ys, nx, ny, approach, stubCost, edgeCost } = grid;
  const goals = /* @__PURE__ */ new Map();
  for (const port of ends) {
    const node2 = approach(port);
    if (node2 === null) continue;
    const list = goals.get(node2) ?? [];
    list.push({ port, cost: stubCost(port, node2) });
    goals.set(node2, list);
  }
  const left = new Float64Array(nx * ny).fill(NaN);
  const h = (node2) => {
    if (Number.isNaN(left[node2])) {
      const x = xs[node2 % nx];
      const y = ys[Math.floor(node2 / nx)];
      let best2 = Infinity;
      for (const p of ends) best2 = Math.min(best2, Math.abs(p.x - x) + Math.abs(p.y - y));
      left[node2] = best2;
    }
    return left[node2];
  };
  const g = new Float64Array(nx * ny * 4).fill(Infinity);
  const parent = new Int32Array(nx * ny * 4).fill(-1);
  const startOf = /* @__PURE__ */ new Map();
  const heap = new Heap();
  for (const port of starts) {
    const node2 = approach(port);
    if (node2 === null) continue;
    const s = node2 * 4 + port.dir;
    const cost = stubCost(port, node2);
    if (cost < g[s]) {
      g[s] = cost;
      startOf.set(s, port);
      heap.push(cost + h(node2), s);
    }
  }
  let best = Infinity;
  let bestState = -1;
  let bestPort = null;
  let lastYield = Date.now();
  for (let looked = 1; heap.size > 0 && heap.peekPriority() < best; looked++) {
    if (looked % SEARCH_STEP === 0 || Date.now() - lastYield > 2) {
      yield;
      lastYield = Date.now();
    }
    const s = heap.popState();
    const node2 = s >> 2;
    const d = s & 3;
    const here = g[s];
    for (const goal of goals.get(node2) ?? []) {
      const inward = reverse(goal.port.dir);
      if (d === goal.port.dir) continue;
      const total = here + goal.cost + (d === inward ? 0 : BEND);
      if (total < best) {
        best = total;
        bestState = s;
        bestPort = goal.port;
      }
    }
    const i = node2 % nx;
    const j = (node2 - i) / nx;
    for (const nd of [d, (d + 1) % 4, (d + 3) % 4]) {
      const ni = i + DX[nd];
      const nj = j + DY[nd];
      if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) continue;
      const next2 = (nj * nx + ni) * 4 + nd;
      const cost = here + edgeCost(i, j, nd) + (nd === d ? 0 : BEND);
      if (cost < g[next2]) {
        g[next2] = cost;
        parent[next2] = s;
        heap.push(cost + h(next2 >> 2), next2);
      }
    }
  }
  if (bestPort === null) {
    const from2 = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
    const to = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    return [clipToBox(a, from2, to), clipToBox(b, to, from2)];
  }
  return routeFrom(grid, parent, bestState, startOf, bestPort);
}
function routeFrom(grid, parent, bestState, startOf, bestPort) {
  const { xs, ys, nx } = grid;
  const nodes = [];
  let s = bestState;
  let first = s;
  while (s >= 0) {
    const node2 = s >> 2;
    nodes.push({ x: xs[node2 % nx], y: ys[Math.floor(node2 / nx)] });
    first = s;
    s = parent[s];
  }
  nodes.reverse();
  const start = startOf.get(first);
  return simplify([{ x: start.x, y: start.y }, ...nodes, { x: bestPort.x, y: bestPort.y }]);
}
function clipToBox(rect, from2, toward) {
  const dx = toward.x - from2.x;
  const dy = toward.y - from2.y;
  if (dx === 0 && dy === 0) return from2;
  const sx = dx === 0 ? Infinity : rect.w / 2 / Math.abs(dx);
  const sy = dy === 0 ? Infinity : rect.h / 2 / Math.abs(dy);
  const s = Math.min(sx, sy);
  return { x: from2.x + dx * s, y: from2.y + dy * s };
}
function segmentEnters(p, q2, r2) {
  let t0 = 0;
  let t1 = 1;
  const dx = q2.x - p.x;
  const dy = q2.y - p.y;
  const edges = [
    [-dx, p.x - r2.x],
    [dx, r2.x + r2.w - p.x],
    [-dy, p.y - r2.y],
    [dy, r2.y + r2.h - p.y]
  ];
  for (const [step, room] of edges) {
    if (step === 0) {
      if (room <= 0) return false;
      continue;
    }
    const t = room / step;
    if (step < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 >= t1) return false;
  }
  return (t1 - t0) * Math.hypot(dx, dy) > 0.5;
}
function pathEnters(points, r2) {
  for (let i = 0; i < points.length - 1; i++) if (segmentEnters(points[i], points[i + 1], r2)) return true;
  return false;
}
function* placeLabel(arrow, path, runs, arrowIds, blockers, placed) {
  const w = textWidth(arrow.label, ARROW_FONT) + LABEL_PAD;
  const heads = arrow.heads ?? "end";
  const headAtStart = heads === "start" || heads === "both";
  const headAtEnd = heads === "end" || heads === "both";
  const segments = path.slice(0, -1).map((p, i) => ({ p, q: path[i + 1], i }));
  segments.sort((s, t) => Math.hypot(t.q.x - t.p.x, t.q.y - t.p.y) - Math.hypot(s.q.x - s.p.x, s.q.y - s.p.y));
  let clean = null;
  let covering = null;
  for (const { p, q: q2, i } of segments) {
    yield;
    const length = Math.hypot(q2.x - p.x, q2.y - p.y);
    const horizontal = Math.abs(q2.x - p.x) >= Math.abs(q2.y - p.y);
    const startRoom = i === 0 && headAtStart ? LABEL_HEAD_END : LABEL_END;
    const endRoom = i === path.length - 2 && headAtEnd ? LABEL_HEAD_END : LABEL_END;
    const span = horizontal ? w : LABEL_H;
    const slack = length - span - startRoom - endRoom;
    if (slack < 0) continue;
    const centre = startRoom + span / 2 + slack / 2;
    const offsets = [0];
    for (let k = LABEL_STEP; k <= slack / 2; k += LABEL_STEP) offsets.push(-k, k);
    for (const offset of offsets) {
      yield;
      const t = (centre + offset) / length;
      const at = { x: p.x + (q2.x - p.x) * t, y: p.y + (q2.y - p.y) * t };
      const rect = { x: at.x - w / 2, y: at.y - LABEL_H / 2, w, h: LABEL_H };
      if (blockers.some((b) => intersects(rect, b)) || placed.some((b) => intersects(rect, inflate(b, LABEL_CLEAR)))) continue;
      const over = arrowIds.find((id) => id !== arrow.id && runs.get(id).some((run) => runCrosses(run, rect)));
      if (over === void 0) {
        clean = rect;
        break;
      }
      covering ??= { rect, over };
    }
    if (clean !== null) break;
  }
  const need = Math.ceil(w + LABEL_END + (headAtEnd || headAtStart ? LABEL_HEAD_END : LABEL_END));
  return { rect: clean ?? covering?.rect ?? null, over: covering?.over ?? null, need };
}
function mayOverlap(a, b) {
  if (a.type === "note" || b.type === "note") return a.type !== b.type;
  if (isItem(a) && isItem(b)) return false;
  return contains(a, b) || contains(b, a);
}
var cache = /* @__PURE__ */ new WeakMap();
function layoutOf(elements) {
  return finish(layoutSteps(elements));
}
function finish(steps) {
  for (; ; ) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}
function* layoutSteps(elements) {
  const hit = cache.get(elements);
  if (hit !== void 0) return hit;
  const boxes = elements.filter(isBlock);
  const boxById = new Map(boxes.map((box) => [box.id, box]));
  const texts = elements.flatMap(
    (e) => e.type === "text" ? [{ id: e.id, rect: textBounds(e.x, e.y, e.text), ink: textInk(e.x, e.y, e.text) }] : []
  );
  const arrows = elements.filter((e) => e.type === "arrow");
  const obstacles = [
    ...boxes.map((box) => ({ id: box.id, rect: box, cost: BOX_HIT })),
    ...texts.map((text) => ({ id: text.id, rect: inflate(text.rect, LABEL_CLEAR), cost: TEXT_HIT }))
  ];
  const routes = /* @__PURE__ */ new Map();
  const outOfTheWay = (ends) => (o) => ends.some((end) => end === o.rect || contains(o.rect, end) && o.rect !== end || contains(end, o.rect));
  const routeOne = function* (arrow, used2) {
    const a = arrow.from === void 0 ? void 0 : boxById.get(arrow.from);
    const b = arrow.to === void 0 ? void 0 : boxById.get(arrow.to);
    if (a === void 0 || b === void 0) {
      const start = a ? { x: a.x + a.w / 2, y: a.y + a.h / 2 } : { x: arrow.x1, y: arrow.y1 };
      const end = b ? { x: b.x + b.w / 2, y: b.y + b.h / 2 } : { x: arrow.x2, y: arrow.y2 };
      return [a ? clipToBox(a, start, end) : start, b ? clipToBox(b, end, start) : end];
    }
    const skip = outOfTheWay([a, b]);
    const relevant = obstacles.filter((o) => o.rect !== a && o.rect !== b && !skip(o));
    const near = inflate(around(a, b), REACH);
    const local = relevant.filter((o) => intersects(o.rect, near));
    const path = yield* routeBetween(a, b, local, used2);
    const missed = relevant.some((o) => !local.includes(o) && o.cost === BOX_HIT && pathEnters(path, o.rect));
    return missed ? yield* routeBetween(a, b, relevant, used2) : path;
  };
  const bound = (arrow) => arrow.from !== void 0 && arrow.to !== void 0 && boxById.has(arrow.from) && boxById.has(arrow.to);
  const runs = /* @__PURE__ */ new Map();
  const others = (id) => [...runs].flatMap(([other, list]) => other === id ? [] : list);
  for (const arrow of [...arrows.filter((a) => !bound(a)), ...arrows.filter(bound), ...arrows.filter(bound)]) {
    const path = yield* routeOne(arrow, others(arrow.id));
    routes.set(arrow.id, path);
    runs.set(arrow.id, runsOf(arrow.id, path));
    yield;
  }
  const used = [...runs.values()].flat();
  const notes = [];
  const note = (ids, text) => notes.push({ ids, text });
  for (const box of boxes) {
    if (box.type === "box" && box.label !== void 0 && box.label !== "" && boxHeightForLabel(box.w, box.label) > box.h + 0.5)
      note([box.id], `${box.id} label clipped`);
    if (box.type === "note" && boxHeightForLabel(box.w, box.text) > box.h + 0.5) note([box.id], `${box.id} text clipped`);
  }
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      if (intersects(a, b) && !mayOverlap(a, b)) note([a.id, b.id], `${a.id} overlaps ${b.id}`);
      if ((j & 63) === 63) yield;
    }
    yield;
  }
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i];
      const b = texts[j];
      if (intersects(a.ink, b.ink)) note([a.id, b.id], `${a.id} overlaps ${b.id}`);
      if ((j & 63) === 63) yield;
    }
    yield;
  }
  for (const text of texts) {
    for (let j = 0; j < boxes.length; j++) {
      const box = boxes[j];
      if (box.type === "box" && intersects(text.ink, box)) {
        if (!contains(box, text.ink)) {
          note([text.id, box.id], `${text.id} overlaps ${box.id}`);
        } else {
          const label = boxLabelRect(box);
          if (label !== null && intersects(text.ink, label)) note([text.id, box.id], `${text.id} covers ${box.id}'s label`);
        }
      }
      if ((j & 63) === 63) yield;
    }
    yield;
  }
  for (const arrow of arrows) {
    const path = routes.get(arrow.id);
    const ends = [arrow.from, arrow.to].flatMap((id) => {
      const box = id === void 0 ? void 0 : boxById.get(id);
      return box === void 0 ? [] : [box];
    });
    const tips = [path[0], path[path.length - 1]];
    for (let j = 0; j < boxes.length; j++) {
      const box = boxes[j];
      if (!ends.includes(box) && !ends.some((end) => contains(box, end))) {
        if (!tips.some((tip) => tip.x > box.x && tip.x < box.x + box.w && tip.y > box.y && tip.y < box.y + box.h)) {
          if (pathEnters(path, inflate(box, -2))) note([arrow.id, box.id], `${arrow.id} runs through ${box.id}`);
        }
      }
      if ((j & 63) === 63) yield;
    }
    for (let j = 0; j < texts.length; j++) {
      const text = texts[j];
      if (pathEnters(path, text.ink)) note([arrow.id, text.id], `${arrow.id} runs through ${text.id}`);
      if ((j & 63) === 63) yield;
    }
    yield;
  }
  for (let i = 0; i < arrows.length; i++) {
    for (let j = i + 1; j < arrows.length; j++) {
      const a = arrows[i].id;
      const b = arrows[j].id;
      const shared = runs.get(a).some(
        (p) => runs.get(b).some(
          (q2) => p.horizontal === q2.horizontal && Math.abs(p.at - q2.at) < SHARE_TOL && Math.min(p.hi, q2.hi) - Math.max(p.lo, q2.lo) > 4
        )
      );
      if (shared) note([a, b], `${a} and ${b} share a line`);
      yield;
    }
    yield;
  }
  const labels = /* @__PURE__ */ new Map();
  const placed = [];
  const blockers = [...boxes.map((box) => inflate(box, LABEL_CLEAR)), ...texts.map((text) => inflate(text.ink, LABEL_CLEAR))];
  const arrowIds = arrows.map((arrow) => arrow.id);
  for (const arrow of arrows) {
    if (arrow.label !== void 0 && arrow.label !== "") {
      const choice = yield* placeLabel(arrow, routes.get(arrow.id), runs, arrowIds, blockers, placed);
      if (choice.rect === null) {
        note([arrow.id], `${arrow.id} label ${JSON.stringify(arrow.label)} hidden: needs ${choice.need}px of clear line`);
      } else {
        if (choice.over !== null) note([arrow.id, choice.over], `${arrow.id} label covers ${choice.over}`);
        labels.set(arrow.id, choice.rect);
        placed.push(choice.rect);
      }
    }
    yield;
  }
  const members = new WeakSet(elements);
  const layout = {
    routes,
    labels,
    notes,
    route: (arrow) => finish(routeOne(arrow, used)),
    owns: (element) => members.has(element)
  };
  cache.set(elements, layout);
  return layout;
}

// src/diagram.ts
function arrowPoints(arrow, elements) {
  const layout = layoutOf(elements);
  return layout.owns(arrow) ? layout.routes.get(arrow.id) : layout.route(arrow);
}
function arrowLabelRect(arrow, elements) {
  const layout = layoutOf(elements);
  return layout.owns(arrow) ? layout.labels.get(arrow.id) ?? null : null;
}
function arrowEnds(arrow, elements) {
  const points = arrowPoints(arrow, elements);
  const start = points[0];
  const end = points[points.length - 1];
  return { x1: start.x, y1: start.y, x2: end.x, y2: end.y };
}
function elementBounds(e, elements) {
  return e.type === "arrow" ? pointsBounds(arrowPoints(e, elements)) : shapeBounds(e);
}
function contentBounds(doc, shown = doc.elements) {
  const rects = shown.flatMap((element) => {
    const label = element.type === "arrow" ? arrowLabelRect(element, doc.elements) : null;
    return [elementBounds(element, doc.elements), ...label === null ? [] : [label]];
  });
  if (rects.length === 0) return null;
  return pointsBounds(rects.flatMap((b) => [{ x: b.x, y: b.y }, { x: b.x + b.w, y: b.y + b.h }]));
}
var r = (n) => Math.round(n);
var place = (b) => `${r(b.x)},${r(b.y)} ${r(b.w)}x${r(b.h)}`;
var titled = ({ step, title }) => `${step === void 0 ? "" : ` step ${step}`}${title ? ` ${JSON.stringify(title)}` : ""}`;
function exportText(doc) {
  if (doc.elements.length === 0) return `(empty canvas "${doc.name}")`;
  const lines = doc.elements.map((element) => {
    const under = itemUnder(element, doc.elements);
    const on = under === void 0 ? "" : ` on ${under.id}`;
    const tint = element.color && element.color !== "default" ? ` ${element.color}` : "";
    switch (element.type) {
      case "box":
        return `${element.id} box ${r(element.x)},${r(element.y)} ${r(element.w)}x${r(element.h)}${tint}${on}${element.label ? ` ${JSON.stringify(element.label)}` : ""}`;
      case "arrow": {
        const ends = arrowEnds(element, doc.elements);
        const link = element.from || element.to ? ` ${element.from ?? "?"}->${element.to ?? "?"}` : "";
        const kind = element.heads === "none" ? "line" : "arrow";
        const heads = element.heads === void 0 || element.heads === "end" || element.heads === "none" ? "" : ` heads ${element.heads}`;
        return `${element.id} ${kind} ${r(ends.x1)},${r(ends.y1)} -> ${r(ends.x2)},${r(ends.y2)}${link}${heads}${tint}${element.label ? ` ${JSON.stringify(element.label)}` : ""}`;
      }
      case "text":
        return `${element.id} text ${r(element.x)},${r(element.y)}${tint}${on} ${JSON.stringify(element.text)}`;
      case "path": {
        const xs = element.points.map((p) => p[0]);
        const ys = element.points.map((p) => p[1]);
        return `${element.id} freehand ${element.points.length} points, bounds ${r(Math.min(...xs))},${r(Math.min(...ys))} to ${r(Math.max(...xs))},${r(Math.max(...ys))}${tint}${on}`;
      }
      case "note":
        return `${element.id} note ${place(element)}${tint} from ${element.by === void 0 ? "the person" : "an agent"}${on} ${JSON.stringify(element.text)}`;
      case "card":
        return `${element.id} card ${place(element)}${tint}${titled(element)} ${cardSummary(element.card)}`;
      case "visual":
        return `${element.id} visual ${place(element)}${element.guessed ? "?" : ""}${tint}${titled(element)} html ${element.html.length} characters`;
    }
  });
  return lines.join("\n");
}
function layoutNotes(doc) {
  return layoutOf(doc.elements).notes;
}
function layoutReport(notes) {
  return notes.length === 0 ? "" : `layout: ${notes.map((note) => note.text).join("; ")}`;
}

// src/host/images.ts
var IMAGE_FOLDER = "images";
var IMAGE_MAX_BYTES = 4 * 1024 * 1024;
var IMAGE_PART_BYTES = 384 * 1024;
var TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
var ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64(bytes2) {
  const parts = [];
  for (let i = 0; i < bytes2.length; i += 3) {
    const left = bytes2.length - i;
    const bits = bytes2[i] << 16 | (bytes2[i + 1] ?? 0) << 8 | (bytes2[i + 2] ?? 0);
    parts.push(
      ALPHABET[bits >> 18] + ALPHABET[bits >> 12 & 63] + (left > 1 ? ALPHABET[bits >> 6 & 63] : "=") + (left > 2 ? ALPHABET[bits & 63] : "=")
    );
  }
  return parts.join("");
}
async function imagePart(read, file, part) {
  const type = TYPES[/^[A-Za-z0-9][\w.-]*\.(\w+)$/.exec(file)?.[1]?.toLowerCase() ?? ""];
  if (type === void 0) throw new Error(`"${file}" is not a picture name. Use a plain name that ends in png, jpg, gif or webp.`);
  const bytes2 = await read(`${IMAGE_FOLDER}/${file}`);
  if (bytes2.length > IMAGE_MAX_BYTES) throw new Error(`${file} is over 4 MiB`);
  const from2 = part * IMAGE_PART_BYTES;
  return { type, parts: Math.max(1, Math.ceil(bytes2.length / IMAGE_PART_BYTES)), data: base64(bytes2.subarray(from2, from2 + IMAGE_PART_BYTES)) };
}

// src/text.ts
function summary(doc) {
  const bounds = contentBounds(doc);
  const count = doc.elements.length;
  if (bounds === null) return `canvas "${doc.name}" is empty; draw near 0,0`;
  return `canvas "${doc.name}": ${count} element${count === 1 ? "" : "s"} using ${Math.round(bounds.x)},${Math.round(bounds.y)} to ${Math.round(bounds.x + bounds.w)},${Math.round(bounds.y + bounds.h)}`;
}
var shellWord = (word) => /^[\w.][\w.-]*$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
var isGuessed = (element) => element.type === "visual" && element.guessed === true;
var guessNote = (elements) => elements.some(isGuessed) ? "A height with ? is a guess until the panel draws it. Then what is under it moves down by itself: leave no extra room." : "";
function dump(doc) {
  return [summary(doc), exportText(doc), guessNote(doc.elements), layoutReport(layoutNotes(doc))].filter((part) => part !== "").join("\n\n");
}
function changes(before, after, added) {
  const old = new Set(exportText(before).split("\n"));
  const changed = after.elements.length === 0 ? [] : exportText(after).split("\n").filter((line) => !old.has(line));
  const kept = new Set(after.elements.map((element) => element.id));
  const deleted = before.elements.filter((element) => !kept.has(element.id)).map((element) => element.id);
  const touched = new Set(changed.map((line) => line.split(" ")[0]));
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
    changed.filter((line) => !added.includes(line.split(" ")[0])).join("\n"),
    layoutReport(relevant),
    elsewhere === 0 ? "" : `${elsewhere} older layout note${elsewhere === 1 ? "" : "s"} elsewhere`
  ].filter((part) => part !== "").join("\n");
}
function normalizeName(name) {
  return name.normalize("NFKC").replace(/[​-‍﻿]/g, "").trim().toLowerCase().replace(/\s+/g, "-").slice(0, 80);
}

// src/host/messages.ts
var q = (value) => JSON.stringify(value);
function answered(canvas, id, card) {
  if (card.type === "check") {
    const { results } = card.answer;
    const tried = (works) => results.filter((result) => result.works === works).map((result) => `${q(card.items[result.item].text)}${result.note ? ` (${q(result.note)})` : ""}`);
    const untried = card.items.filter((_, i) => !results.some((result) => result.item === i)).map((item) => q(item.text));
    const parts = [["Broken", tried(false)], ["Works", tried(true)], ["Not tried", untried]];
    return [`[Canvas ${q(canvas)}] Check ${id} (${q(card.goal)}) was answered.`, ...parts.filter(([, items]) => items.length > 0).map(([name, items]) => `${name}: ${items.join(", ")}.`)].join(" ");
  }
  if (card.type === "draft") {
    const how = card.answer.text === card.text ? "approved as written." : `approved with changes. Final text: ${q(card.answer.text)}.`;
    return `[Canvas ${q(canvas)}] Draft ${id} (${q(card.for)}) was ${how}`;
  }
  const option = card.options.find((candidate) => candidate.id === card.answer.pick);
  return [
    `[Canvas ${q(canvas)}] Decision ${id} (${q(card.question)}) was answered.`,
    ...option === void 0 ? [] : [`Picked option ${q(option.id)} (${q(option.label)}).`],
    ...card.answer.text === void 0 ? [] : [`Written answer: ${q(card.answer.text)}.`]
  ].join(" ");
}
var named = (item) => `${item.id}${item.title ? ` (${q(item.title)})` : ""}`;
function noted(canvas, note, on) {
  return `[Canvas ${q(canvas)}] Note ${note.id}${on === void 0 ? "" : ` on ${named(on)}`}: ${q(note.text)}. \`kg canvas show ${shellWord(canvas)} ${note.id}\` draws it and what it is on.`;
}
function pressed(canvas, item, press) {
  return [
    `[Canvas ${q(canvas)}] Button ${q(press.action)} was pressed on ${named(item)}.`,
    ...press.value === void 0 ? [] : [`Value: ${q(press.value)}.`],
    ...Object.keys(press.fields).length === 0 ? [] : [`Fields: ${q(press.fields)}.`]
  ].join(" ");
}

// src/host/pace.ts
var STRETCH_MS = 5;
var REST = 3;
var from = 0;
var active = 0;
var resting;
var OutOfTime = class extends Error {
};
function rest(ms) {
  const wait = new Promise((done) => {
    setTimeout(() => {
      resting = void 0;
      from = Date.now();
      done();
    }, ms);
  });
  resting = wait;
  return wait;
}
async function inStretches(steps, until = Infinity) {
  if (active === 0) from = Date.now();
  active++;
  try {
    for (; ; ) {
      if (resting !== void 0) {
        await resting;
        continue;
      }
      if (Date.now() >= until) throw new OutOfTime();
      const step = steps.next();
      if (step.done) return step.value;
      if (resting !== void 0) continue;
      if (Date.now() >= until) throw new OutOfTime();
      const spent = Date.now() - from;
      if (spent < STRETCH_MS) continue;
      await rest(spent * REST);
    }
  } finally {
    active--;
  }
}

// src/picture.ts
var MAX_COLS = 120;
var MAX_ROWS = 100;
var LETTER = 8;
var HTML_READ = 2e4;
var [UP2, RIGHT2, DOWN2, LEFT2] = [1, 2, 4, 8];
var LINES = " \u2502\u2500\u2514\u2502\u2502\u250C\u251C\u2500\u2518\u2500\u2534\u2510\u2524\u252C\u253C";
var ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', nbsp: " " };
function htmlWords(html) {
  return html.slice(0, HTML_READ).replace(/<!--[\s\S]*?-->|<style[\s\S]*?<\/style>/gi, "").replace(/<x-image\b[^>]*?\balt="([^"]*)"[^>]*>/gi, "\n[picture: $1]\n").replace(/<\/?(?:p|div|section|header|footer|h[1-6]|li|ul|ol|tr|table|text|button|label|br|pre|x-[a-z]+)\b[^>]*>/gi, "\n").replace(/<\/t[dh]>/gi, "  ").replace(/<[^>]*(?:>|$)/g, "").replace(/&(amp|lt|gt|quot|nbsp);/g, (_, name) => ENTITIES[name]).split("\n").map((line) => line.trim()).filter((line) => line !== "").join("\n");
}
function cardWords(card) {
  switch (card.type) {
    case "plan":
      return [...card.steps.map((step) => `[${step.state ?? "todo"}] ${step.text}${step.note ? ` (${step.note})` : ""}`), ...(card.assumptions ?? []).map((text) => `assumes: ${text}`)];
    case "decision":
      return [card.question, ...card.options.map((o) => `(${card.answer?.pick === o.id ? "x" : " "}) ${o.label}${o.detail ? `: ${o.detail}` : ""}`), ...card.answer?.text ? [`answer: ${card.answer.text}`] : []];
    case "check":
      return [
        card.goal,
        ...card.items.map((item, i) => {
          const result = card.answer?.results.find((candidate) => candidate.item === i);
          return `[${result === void 0 ? " " : result.works ? "works" : "broken"}] ${item.text}${result?.note ? ` (${result.note})` : ""}`;
        })
      ];
    case "draft":
      return [`for ${card.for}:`, card.answer?.text ?? card.text];
    case "finding":
      return [card.claim, ...(card.evidence ?? []).map((entry) => `${entry.kind}: ${entry.text}`)];
  }
}
function wordsOf(e) {
  switch (e.type) {
    case "box":
      return `${e.id} ${e.label ?? ""}`;
    case "text":
    case "note":
      return `${e.id} ${e.text}`;
    case "card":
      return [`${e.id} ${e.title ?? e.card.type}`, ...cardWords(e.card)].join("\n");
    case "visual":
      return `${e.id} ${e.title ?? "visual"}
${htmlWords(e.html)}`;
  }
}
function wrapped(text, cols, rows) {
  return text.slice(0, cols * (rows + 1)).split("\n", rows + 1).join("\n").replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, "").split("\n").flatMap((paragraph) => {
    const lines = [""];
    for (const word of paragraph.trim().split(/\s+/)) {
      const line = lines.at(-1);
      if (line !== "" && line.length + 1 + word.length <= cols) lines[lines.length - 1] = `${line} ${word}`;
      else {
        if (line !== "") lines.push("");
        for (let at = 0; at < word.length; at += cols) {
          if (at > 0) lines.push("");
          lines[lines.length - 1] = word.slice(at, at + cols);
        }
      }
    }
    return lines;
  });
}
var Grid = class {
  /** Letters as code points, 0 for none, and the arms of the lines through each cell. */
  letters;
  arms;
  area;
  unit;
  cols;
  rows;
  constructor(area) {
    this.area = area;
    this.unit = Math.max(LETTER, area.w / (MAX_COLS - 1), area.h / 2 / (MAX_ROWS - 1));
    this.cols = Math.round(area.w / this.unit) + 1;
    this.rows = Math.round(area.h / 2 / this.unit) + 1;
    this.letters = new Uint32Array(this.cols * this.rows);
    this.arms = new Uint8Array(this.cols * this.rows);
  }
  at(point) {
    return { c: Math.round((point.x - this.area.x) / this.unit), r: Math.round((point.y - this.area.y) / 2 / this.unit) };
  }
  holds(c, r2) {
    return c >= 0 && c < this.cols && r2 >= 0 && r2 < this.rows;
  }
  put(c, r2, char) {
    if (this.holds(c, r2)) this.letters[r2 * this.cols + c] = char.codePointAt(0);
  }
  arm(c, r2, arm) {
    if (this.holds(c, r2)) this.arms[r2 * this.cols + c] |= arm;
  }
  /** A line between two cells. One that is not level or upright is drawn in dots. */
  line(a, b) {
    if (a.r === b.r) {
      for (let c = Math.max(-1, Math.min(a.c, b.c)); c < Math.min(this.cols, Math.max(a.c, b.c)); c++) {
        this.arm(c, a.r, RIGHT2);
        this.arm(c + 1, a.r, LEFT2);
      }
    } else if (a.c === b.c) {
      for (let r2 = Math.max(-1, Math.min(a.r, b.r)); r2 < Math.min(this.rows, Math.max(a.r, b.r)); r2++) {
        this.arm(a.c, r2, DOWN2);
        this.arm(a.c, r2 + 1, UP2);
      }
    } else {
      const steps = Math.min(MAX_COLS + MAX_ROWS, Math.max(Math.abs(b.c - a.c), Math.abs(b.r - a.r)));
      for (let i = 0; i <= steps; i++) this.put(Math.round(a.c + (b.c - a.c) * i / steps), Math.round(a.r + (b.r - a.r) * i / steps), "\xB7");
    }
  }
  /** A frame with words in it. A filled one hides what is under it, as on the canvas. */
  frame(rect, words2, filled) {
    const a = this.at(rect);
    const b = this.at({ x: rect.x + rect.w, y: rect.y + rect.h });
    b.c = Math.max(b.c, a.c + 1);
    b.r = Math.max(b.r, a.r + 1);
    if (filled)
      for (let r2 = Math.max(0, a.r); r2 <= Math.min(this.rows - 1, b.r); r2++) {
        const [from2, to] = [r2 * this.cols + Math.max(0, a.c), r2 * this.cols + Math.min(this.cols - 1, b.c) + 1];
        this.letters.fill(0, from2, to);
        this.arms.fill(0, from2, to);
      }
    this.line(a, { c: b.c, r: a.r });
    this.line({ c: a.c, r: b.r }, b);
    this.line(a, { c: a.c, r: b.r });
    this.line({ c: b.c, r: a.r }, b);
    const inside = b.r - a.r - 1;
    this.words({ c: a.c + 1, r: inside > 0 ? a.r + 1 : a.r }, words2, b.c - a.c - 1, Math.max(1, inside));
  }
  words(at, text, cols, rows) {
    if (cols < 1) return;
    const lines = wrapped(text, cols, rows);
    const shown = lines.slice(0, rows);
    if (lines.length > rows) shown[rows - 1] = `${shown[rows - 1].slice(0, cols - 1)}\u2026`;
    shown.forEach((line, i) => [...line].forEach((char, j) => this.put(at.c + j, at.r + i, char)));
  }
  toString() {
    const lines = [];
    for (let start = 0; start < this.letters.length; start += this.cols) {
      const row = this.letters.subarray(start, start + this.cols);
      this.arms.subarray(start, start + this.cols).forEach((arms, c) => {
        if (row[c] === 0) row[c] = LINES.charCodeAt(arms);
      });
      lines.push(String.fromCodePoint(...row).trimEnd());
    }
    return lines.join("\n");
  }
};
function drawArrow(grid, arrow, elements) {
  const cells = arrowPoints(arrow, elements).map((point) => grid.at(point));
  cells.slice(1).forEach((cell, i) => grid.line(cells[i], cell));
  const head = (tip, from2) => {
    if (from2 === void 0) return;
    const dx = Math.sign(tip.c - from2.c);
    const dy = Math.sign(tip.r - from2.r);
    const along = Math.abs(tip.c - from2.c) >= Math.abs(tip.r - from2.r);
    grid.put(tip.c - (along ? dx : 0), tip.r - (along ? 0 : dy), along ? dx < 0 ? "\u25C4" : "\u25BA" : dy < 0 ? "\u25B2" : "\u25BC");
  };
  const heads = arrow.heads ?? "end";
  const differs = (tip) => (cell) => cell.c !== tip.c || cell.r !== tip.r;
  if (heads === "end" || heads === "both") head(cells.at(-1), cells.filter(differs(cells.at(-1))).at(-1));
  if (heads === "start" || heads === "both") head(cells[0], cells.find(differs(cells[0])));
  const label = arrowLabelRect(arrow, elements);
  if (label !== null && arrow.label) grid.words(grid.at({ x: label.x, y: label.y + label.h / 2 }), arrow.label, arrow.label.length, 1);
}
var touches = (a, b) => a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
function* picture(doc, ids = []) {
  yield* layoutSteps(doc.elements);
  const named2 = doc.elements.filter((e) => ids.includes(e.id));
  const area = contentBounds(doc, ids.length === 0 ? doc.elements : [...named2, ...named2.flatMap((e) => itemUnder(e, doc.elements) ?? [])]);
  if (area === null) return exportText(doc);
  const drawn = doc.elements.filter((e) => touches(elementBounds(e, doc.elements), area));
  const grid = new Grid(area);
  for (const e of [...drawn.filter(isItem), ...drawn.filter((each2) => !isItem(each2))]) {
    if (e.type === "arrow") drawArrow(grid, e, doc.elements);
    else if (e.type === "path") e.points.forEach(([x, y]) => {
      const { c, r: r2 } = grid.at({ x, y });
      grid.put(c, r2, "\xB7");
    });
    else if (e.type === "text") grid.words(grid.at(elementBounds(e, doc.elements)), wordsOf(e), grid.cols, grid.rows);
    else grid.frame(e, wordsOf(e), e.type !== "box");
    yield;
  }
  const kept = new Set(drawn.map((e) => e.id));
  const legend = exportText(doc).split("\n").filter((line) => kept.has(line.split(" ")[0]));
  yield;
  return `${grid}

${legend.join("\n")}`;
}

// src/host/actions.ts
async function threadCanvas({ store: store2, defaultName: defaultName2 }, threadId) {
  const own = threadId === void 0 ? void 0 : await store2.canvasOf(threadId);
  return normalizeName(own ?? await defaultName2(threadId));
}
async function listed(deps2, threadId) {
  const names = await deps2.store.listNames();
  if (names.length === 0) return "No canvases yet.";
  const mine = threadId === void 0 ? void 0 : await threadCanvas(deps2, threadId);
  return names.map((name) => name === mine ? `${name} (beside this thread)` : name).join("\n");
}
var LAYOUT_LIMIT_MS = 6e4;
async function editCanvas(deps2, input, threadId) {
  if (typeof input.name !== "string" || input.name.trim() === "") throw new Error("canvas_edit needs a name");
  const ops = readOps(input.ops);
  const name = normalizeName(input.name);
  const result = await deps2.store.change(name, (doc) => applyValidatedOps(doc, ops, threadId), input.create === true);
  const added = result.added.length === 0 ? "" : `. Added: ${result.added.join(" ")}`;
  await deps2.announce(result.doc);
  if (result.created && threadId !== void 0) {
    let kept = false;
    try {
      if (await deps2.store.canvasOf(threadId) === void 0) {
        await deps2.store.keep(threadId, name);
        kept = true;
      }
    } catch (cause) {
      return `Saved "${result.doc.name}", but it could not be kept with this thread: ${errorMessage(cause)}${added}`;
    }
    if (kept) await deps2.moved(threadId, name);
  }
  try {
    const deadline = Date.now() + LAYOUT_LIMIT_MS;
    for (const { elements } of [result.before, result.doc]) await inStretches(layoutSteps(elements), deadline);
    return changes(result.before, result.doc, result.added);
  } catch (cause) {
    if (cause instanceof OutOfTime) return `Saved "${result.doc.name}", but the layout check was skipped: the drawing took too long${added}`;
    return `Saved "${result.doc.name}", but the layout failed: ${errorMessage(cause)}${added}`;
  }
}
async function look(deps2, canvas, ids, threadId) {
  const doc = await deps2.store.read(normalizeName(canvas));
  const missing = ids.find((id) => !doc.elements.some((element) => element.id === id));
  if (missing !== void 0) throw new Error(`no element ${missing}`);
  await inStretches(layoutSteps(doc.elements));
  const box = contentBounds(doc, ids.length === 0 ? doc.elements : doc.elements.filter((element) => ids.includes(element.id)));
  if (box === null) throw new Error("the canvas is empty");
  const what = ids.length === 0 ? "the whole canvas" : ids.join(" ");
  if (!await deps2.look({ name: doc.name, box }, threadId)) return "The view did not move: this thread is not on screen.";
  return `The view shows ${what}.`;
}
async function runTool(deps2, name, input, threadId) {
  const { store: store2 } = deps2;
  if (name === "canvas_read") {
    if (typeof input.name !== "string") return listed(deps2, threadId);
    const doc = await store2.read(normalizeName(input.name));
    if (typeof input.id !== "string") {
      await inStretches(layoutSteps(doc.elements));
      return dump(doc);
    }
    const element = doc.elements.find((candidate) => candidate.id === input.id);
    if (element === void 0) throw new Error(`no element ${input.id}`);
    return JSON.stringify(element);
  }
  if (name === "canvas_edit") return editCanvas(deps2, input, threadId);
  if (name === "canvas_look") {
    if (typeof input.name !== "string") throw new Error("canvas_look needs a name");
    return look(deps2, input.name, Array.isArray(input.ids) ? input.ids.map(String) : [], threadId);
  }
  throw new Error(`Unknown tool ${name}`);
}
async function show(deps2, [canvas, ...ids], threadId) {
  const doc = await deps2.store.read(canvas === void 0 ? await threadCanvas(deps2, threadId) : normalizeName(canvas));
  const missing = ids.find((id) => !doc.elements.some((element) => element.id === id));
  if (missing !== void 0) throw new Error(`no element ${missing}`);
  const drawn = await inStretches(picture(doc, ids));
  return `${summary(doc)}

${drawn}`;
}
async function runCli(deps2, command, argv, threadId) {
  const usage = "Usage: kg canvas list\n       kg canvas show [name] [id...]\n       kg canvas look <name> [id...]\n       kg canvas images";
  try {
    if (command === "list" && argv.length === 0) return { exitCode: 0, stdout: await listed(deps2, threadId) };
    if (command === "show" && (argv.length > 0 || threadId !== void 0)) return { exitCode: 0, stdout: await show(deps2, argv, threadId) };
    if (command === "look" && argv[0] !== void 0) return { exitCode: 0, stdout: await look(deps2, argv[0], argv.slice(1), threadId) };
    if (command === "images" && argv.length === 0) return { exitCode: 0, stdout: await deps2.imageFolder() };
    return { exitCode: 1, stderr: usage };
  } catch (error) {
    return { exitCode: 1, stderr: errorMessage(error) };
  }
}
async function runPage(deps2, request, context2) {
  const { store: store2 } = deps2;
  const hear = async (author, text) => {
    const threadId = author ?? context2.threadId;
    return threadId === void 0 ? "missed" : deps2.tell(threadId, text);
  };
  switch (request.call) {
    case "open": {
      const { threadId } = request;
      const name = request.name === void 0 ? await threadCanvas(deps2, threadId ?? context2.threadId) : normalizeName(request.name);
      const doc = await store2.open(name);
      if (request.name !== void 0 && threadId !== void 0) {
        await store2.keep(threadId, name);
        await deps2.moved(void 0, name);
      }
      return { name, doc };
    }
    case "list":
      return { names: await store2.listNames() };
    case "context":
      return { threadId: context2.threadId ?? null, projectId: context2.projectId ?? null, look: deps2.waitingLook() };
    case "apply": {
      const result = await store2.change(normalizeName(request.name), (doc) => applyValidatedOps(doc, request.ops));
      await deps2.announce(result.doc);
      return { doc: result.doc, added: result.added };
    }
    case "undo":
    case "redo": {
      const doc = await store2.step(normalizeName(request.name), request.call);
      await deps2.announce(doc);
      return { doc };
    }
    case "delete": {
      const name = normalizeName(request.name);
      const names = await store2.remove(name);
      await deps2.moved(void 0, name);
      return { names };
    }
    case "note": {
      const doc = await store2.read(normalizeName(request.name));
      const note = doc.elements.find((e) => e.id === request.element);
      if (note?.type !== "note") throw new Error(`${request.element} is not a note`);
      return { heard: await hear(void 0, noted(doc.name, note, itemUnder(note, doc.elements))) };
    }
    case "pngChunk": {
      const base642 = deps2.png.accept(request.upload, request.index, request.last, request.data);
      if (base642 !== null) deps2.writePng(base642);
      return {};
    }
    case "measure": {
      const doc = await store2.settle(normalizeName(request.name), (current) => fitHeights(current, request.sizes));
      await deps2.announce(doc);
      return { doc };
    }
    case "answer": {
      const { pick, text, results } = request;
      const { doc } = await store2.change(normalizeName(request.name), (current) => ({ doc: saveAnswer(current, request.element, { pick, text, results }) }));
      await deps2.announce(doc);
      const element = doc.elements.find((e) => e.id === request.element);
      if (element?.type !== "card" || !isAnswered(element.card)) throw new Error("The answer was not saved");
      const words2 = answered(doc.name, element.id, element.card);
      return { doc, heard: await hear(element.by, words2) };
    }
    case "press": {
      const doc = await store2.read(normalizeName(request.name));
      const item = doc.elements.find((e) => e.id === request.element);
      if (item === void 0 || !isItem(item)) throw new Error(`${request.element} has no buttons`);
      return { heard: await hear(item.by, pressed(doc.name, item, request)) };
    }
    case "image":
      return imagePart(deps2.readFile, request.file, request.part);
  }
}

// src/protocol.ts
var PANEL_ID = "canvas";
var PNG_CHUNK_CHARS = 512 * 1024;
var PNG_MAX_BYTES = 8 * 1024 * 1024;
var MAX_COUNT = Number.MAX_SAFE_INTEGER;
var countValue = (value, key) => numberAt(value, key, { int: true, min: 0, max: MAX_COUNT });
var canvasNameValue = (value, key) => stringAt(value, key, 1, 200);
var threadIdValue = (value, key) => stringAt(value, key, 1, 200);
var elementIdValue = (value, key) => stringAt(value, key, 1, 60);
var HEARD_VALUES = ["sent", "pasted", "missed"];
function parseBounds(v) {
  const o = recordAt(v, null);
  strict(o, ["x", "y", "w", "h"]);
  return {
    x: numberAt(o.x, "x", { finite: true }),
    y: numberAt(o.y, "y", { finite: true }),
    w: numberAt(o.w, "w", { finite: true }),
    h: numberAt(o.h, "h", { finite: true })
  };
}
function parseLook(v) {
  const o = recordAt(v, null);
  strict(o, ["name", "box"]);
  const name = canvasNameValue(o.name, "name");
  pushPath("box");
  const box = parseBounds(o.box);
  popPath();
  return { name, box };
}
var lookSchema = schema(parseLook);
function parseFields(v) {
  const o = recordAt(v, null);
  const keys = Object.keys(o);
  if (keys.length > 40) fail(null, "Too many fields");
  const out = {};
  for (const key of keys) {
    pushPath(key);
    stringAt(key, null, 0, 60);
    const item = o[key];
    if (typeof item === "boolean") out[key] = item;
    else out[key] = stringAt(item, null, 0, 2e3);
    popPath();
  }
  return out;
}
function parseSizes(v) {
  const raw = arrayAt(v, null, 1, 500);
  return each(raw, (item) => {
    const o = recordAt(item, null);
    strict(o, ["id", "h"]);
    return { id: elementIdValue(o.id, "id"), h: numberAt(o.h, "h", { positive: true, max: 2e4 }) };
  });
}
function parseResults(v) {
  const raw = arrayAt(v, null, 1, 40);
  return each(raw, (item) => node(resultSchema, item));
}
function parsePageRequest(v) {
  const o = recordAt(v, null);
  const call = o.call;
  if (call === void 0) fail("call", "is missing");
  if (typeof call !== "string") fail("call", "must be a string");
  const id = countValue(o.id, "id");
  switch (call) {
    case "open": {
      strict(o, ["id", "call", "threadId", "name"]);
      return {
        id,
        call,
        ...has(o, "threadId") ? { threadId: threadIdValue(o.threadId, "threadId") } : {},
        ...has(o, "name") ? { name: canvasNameValue(o.name, "name") } : {}
      };
    }
    case "list":
      strict(o, ["id", "call"]);
      return { id, call };
    case "context":
      strict(o, ["id", "call"]);
      return { id, call };
    case "apply": {
      strict(o, ["id", "call", "name", "ops"]);
      const name = canvasNameValue(o.name, "name");
      const raw = arrayAt(o.ops, "ops", 1, 500);
      pushPath("ops");
      const ops = each(raw, (item) => node(opSchema, item));
      popPath();
      return { id, call, name, ops };
    }
    case "undo":
    case "redo":
    case "delete":
      strict(o, ["id", "call", "name"]);
      return { id, call, name: canvasNameValue(o.name, "name") };
    case "pngChunk": {
      strict(o, ["id", "call", "upload", "index", "last", "data"]);
      return {
        id,
        call,
        upload: stringAt(o.upload, "upload", 1, 64),
        index: countValue(o.index, "index"),
        last: booleanAt(o.last, "last"),
        data: stringAt(o.data, "data", 1, PNG_CHUNK_CHARS)
      };
    }
    case "measure": {
      strict(o, ["id", "call", "name", "sizes"]);
      const name = canvasNameValue(o.name, "name");
      pushPath("sizes");
      const sizes = parseSizes(o.sizes);
      popPath();
      return { id, call, name, sizes };
    }
    case "note":
      strict(o, ["id", "call", "name", "element"]);
      return { id, call, name: canvasNameValue(o.name, "name"), element: elementIdValue(o.element, "element") };
    case "answer": {
      strict(o, ["id", "call", "name", "element", "pick", "text", "results"]);
      const result = {
        id,
        call,
        name: canvasNameValue(o.name, "name"),
        element: elementIdValue(o.element, "element")
      };
      if (has(o, "pick")) result.pick = stringAt(o.pick, "pick", 0, 32);
      if (has(o, "text")) result.text = stringAt(o.text, "text", 0, SAID_MAX);
      if (has(o, "results")) {
        pushPath("results");
        result.results = parseResults(o.results);
        popPath();
      }
      return result;
    }
    case "press": {
      strict(o, ["id", "call", "name", "element", "action", "value", "fields"]);
      pushPath("fields");
      const fields = parseFields(o.fields);
      popPath();
      return {
        id,
        call,
        name: canvasNameValue(o.name, "name"),
        element: elementIdValue(o.element, "element"),
        action: stringAt(o.action, "action", 1, 200),
        ...has(o, "value") ? { value: stringAt(o.value, "value", 0, 2e3) } : {},
        fields
      };
    }
    case "image":
      strict(o, ["id", "call", "file", "part"]);
      return { id, call, file: stringAt(o.file, "file", 1, 100), part: countValue(o.part, "part") };
    default:
      fail("call", "must be one of: open, list, context, apply, undo, redo, delete, pngChunk, measure, note, answer, press, image");
  }
}
var pageRequestSchema = schema(parsePageRequest);
function parsePluginMessage(v) {
  const o = recordAt(v, null);
  if (has(o, "reply")) {
    const reply2 = countValue(o.reply, "reply");
    const ok = booleanAt(o.ok, "ok");
    if (ok) {
      strict(o, ["reply", "ok", "value"]);
      return { reply: reply2, ok: true, ...has(o, "value") ? { value: o.value } : {} };
    }
    strict(o, ["reply", "ok", "error"]);
    return { reply: reply2, ok: false, error: stringAt(o.error, "error", 0, 2e3) };
  }
  if (has(o, "push")) {
    switch (o.push) {
      case "changed":
        strict(o, ["push", "name", "rev"]);
        return { push: "changed", name: canvasNameValue(o.name, "name"), rev: countValue(o.rev, "rev") };
      case "moved":
        strict(o, ["push", "threadId", "name"]);
        return { push: "moved", threadId: threadIdValue(o.threadId, "threadId"), name: canvasNameValue(o.name, "name") };
      case "look": {
        strict(o, ["push", "name", "box"]);
        const name = canvasNameValue(o.name, "name");
        pushPath("box");
        const box = parseBounds(o.box);
        popPath();
        return { push: "look", name, box };
      }
      case "context": {
        strict(o, ["push", "threadId", "projectId"]);
        pushPath("threadId");
        const threadId = nullableAt(o.threadId, (value) => stringAt(value, null));
        popPath();
        pushPath("projectId");
        const projectId = nullableAt(o.projectId, (value) => stringAt(value, null));
        popPath();
        return { push: "context", threadId, projectId };
      }
      default:
        fail("push", "must be one of: changed, moved, look, context");
    }
  }
  fail(null, "expected a reply or a push");
}
var pluginMessageSchema = schema(parsePluginMessage);
function strictDoc(v) {
  return node(docSchema, v);
}
function parseStringList(v) {
  const raw = arrayAt(v, null);
  return each(raw, (item) => stringAt(item, null));
}
function parseNullableString(v) {
  const o = v;
  return o === null ? null : stringAt(o, null);
}
var valueSchemas = {
  open: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["name", "doc"]);
    const name = stringAt(o.name, "name");
    pushPath("doc");
    const parsed = strictDoc(o.doc);
    popPath();
    return { name, doc: parsed };
  }),
  list: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["names"]);
    pushPath("names");
    const names = parseStringList(o.names);
    popPath();
    return { names };
  }),
  context: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["threadId", "projectId", "look"]);
    pushPath("threadId");
    const threadId = parseNullableString(o.threadId);
    popPath();
    pushPath("projectId");
    const projectId = parseNullableString(o.projectId);
    popPath();
    let look2 = null;
    if (o.look !== null) {
      pushPath("look");
      look2 = node(lookSchema, o.look);
      popPath();
    }
    return { threadId, projectId, look: look2 };
  }),
  apply: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["doc", "added"]);
    pushPath("doc");
    const parsed = strictDoc(o.doc);
    popPath();
    pushPath("added");
    const added = parseStringList(o.added);
    popPath();
    return { doc: parsed, added };
  }),
  undo: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["doc"]);
    pushPath("doc");
    const parsed = strictDoc(o.doc);
    popPath();
    return { doc: parsed };
  }),
  redo: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["doc"]);
    pushPath("doc");
    const parsed = strictDoc(o.doc);
    popPath();
    return { doc: parsed };
  }),
  delete: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["names"]);
    pushPath("names");
    const names = parseStringList(o.names);
    popPath();
    return { names };
  }),
  pngChunk: schema((v) => {
    const o = recordAt(v, null);
    strict(o, []);
    return {};
  }),
  measure: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["doc"]);
    pushPath("doc");
    const parsed = strictDoc(o.doc);
    popPath();
    return { doc: parsed };
  }),
  note: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["heard"]);
    return { heard: enumAt(HEARD_VALUES, o.heard, "heard") };
  }),
  answer: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["doc", "heard"]);
    pushPath("doc");
    const parsed = strictDoc(o.doc);
    popPath();
    return { doc: parsed, heard: enumAt(HEARD_VALUES, o.heard, "heard") };
  }),
  press: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["heard"]);
    return { heard: enumAt(HEARD_VALUES, o.heard, "heard") };
  }),
  image: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["type", "parts", "data"]);
    return { type: stringAt(o.type, "type"), parts: countValue(o.parts, "parts"), data: stringAt(o.data, "data") };
  })
};

// src/host/bridge.ts
function parseRequest(message) {
  const id = typeof message === "object" && message !== null && "id" in message && typeof message.id === "number" && Number.isInteger(message.id) && message.id >= 0 ? message.id : null;
  const result = pageRequestSchema.safeParse(message);
  if (result.success) return { ok: true, request: result.data };
  const issue = result.error.issues[0];
  const where = issue.path.length === 0 ? "" : ` (${issue.path.map(String).join(" \u203A ")})`;
  return { ok: false, id, error: `The page sent a request kagan does not understand${where}: ${issue.message}` };
}

// src/host/names.ts
var slug = (label) => label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "canvas";
async function defaultName(threadId, ports) {
  if (threadId === void 0) return "canvas";
  const thread = await ports.thread(threadId);
  try {
    return slug((await ports.project(thread.projectId)).name);
  } catch (cause) {
    const known = await ports.projects();
    if (known.some((project2) => project2.id === thread.projectId)) throw cause;
    return slug(thread.projectId.replace(/^proj_/, ""));
  }
}

// src/host/sql.ts
var CREATE_DIAGRAMS = `CREATE TABLE IF NOT EXISTS diagrams (
      name TEXT PRIMARY KEY,
      doc TEXT NOT NULL,
      history TEXT NOT NULL,
      future TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`;
var CREATE_STEPS = `CREATE TABLE steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      stack TEXT NOT NULL,
      elements TEXT NOT NULL
    )`;
var INDEX_STEPS = "CREATE INDEX steps_by_canvas ON steps (name, stack, id)";
var moveStack = (stack) => `INSERT INTO steps (name, stack, elements)
      SELECT diagrams.name, '${stack}', step.value
      FROM diagrams, json_each(CASE WHEN json_valid(${stack}) THEN ${stack} ELSE '[]' END) AS step
      WHERE step.type = 'array' ORDER BY diagrams.name, step.id`;
var EMPTY_STACKS = "UPDATE diagrams SET history = '[]', future = '[]'";
var CREATE_THREAD_CANVASES = "CREATE TABLE thread_canvases (thread TEXT PRIMARY KEY, canvas TEXT NOT NULL)";
var MIGRATIONS = [CREATE_DIAGRAMS, CREATE_STEPS, INDEX_STEPS, moveStack("history"), moveStack("future"), EMPTY_STACKS, CREATE_THREAD_CANVASES];
var addStep = (name, stack, elements) => ({
  sql: "INSERT INTO steps (name, stack, elements) VALUES (?, ?, ?)",
  params: [name, stack, elements]
});
function stepStatements(name, change) {
  if ("take" in change) return [{ sql: "DELETE FROM steps WHERE id = ?", params: [change.take.id] }, addStep(name, change.to, change.push)];
  return [
    { sql: "DELETE FROM steps WHERE name = ? AND stack = 'future'", params: [name] },
    addStep(name, "history", change.push),
    {
      sql: `DELETE FROM steps WHERE name = ? AND stack = 'history' AND id NOT IN
        (SELECT id FROM steps WHERE name = ? AND stack = 'history' ORDER BY id DESC LIMIT ?)`,
      params: [name, name, change.depth]
    }
  ];
}
function createSqlRows(db) {
  return {
    migrate: () => db.migrate(MIGRATIONS),
    async get(name) {
      const rows = await db.query("SELECT doc FROM diagrams WHERE name = ?", [name]);
      return rows[0] === void 0 ? void 0 : String(rows[0].doc);
    },
    async names() {
      const rows = await db.query("SELECT name FROM diagrams ORDER BY updated_at DESC", []);
      return rows.map((item) => String(item.name));
    },
    save(name, doc, updatedAt, steps) {
      return db.transaction([
        {
          sql: `INSERT INTO diagrams (name, doc, history, future, updated_at) VALUES (?, ?, '[]', '[]', ?)
        ON CONFLICT(name) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`,
          params: [name, doc, updatedAt]
        },
        ...steps === void 0 ? [] : stepStatements(name, steps)
      ]);
    },
    saveDoc(name, doc) {
      return db.transaction([{ sql: "UPDATE diagrams SET doc = ? WHERE name = ?", params: [doc, name] }]);
    },
    async last(name, stack) {
      const rows = await db.query("SELECT id, elements FROM steps WHERE name = ? AND stack = ? ORDER BY id DESC LIMIT 1", [name, stack]);
      return rows[0] === void 0 ? void 0 : { id: Number(rows[0].id), elements: String(rows[0].elements) };
    },
    remove(names) {
      const holding = { diagrams: "name", steps: "name", thread_canvases: "canvas" };
      return db.transaction(names.flatMap((name) => Object.entries(holding).map(([table, column]) => ({ sql: `DELETE FROM ${table} WHERE ${column} = ?`, params: [name] }))));
    },
    async canvasOf(threadId) {
      const rows = await db.query("SELECT canvas FROM thread_canvases WHERE thread = ?", [threadId]);
      return rows[0] === void 0 ? void 0 : String(rows[0].canvas);
    },
    keep(threadId, name) {
      return db.transaction([{ sql: "INSERT INTO thread_canvases (thread, canvas) VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET canvas = excluded.canvas", params: [threadId, name] }]);
    }
  };
}

// src/host/rows.ts
function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    return void 0;
  }
}
var isDoc = (value) => {
  const doc = value;
  return typeof doc?.name === "string" && Number.isInteger(doc.rev) && Number.isInteger(doc.next) && Array.isArray(doc.elements);
};
function docOf(text, name) {
  const doc = json(text);
  if (!isDoc(doc)) throw new Error(`canvas "${name}" could not be read: the saved data is damaged`);
  return doc;
}
var elementsSchema = arraySchema(elementSchema);
function elementsOf(step) {
  const result = elementsSchema.safeParse(json(step.elements));
  return result.success ? result.data : void 0;
}

// src/host/store.ts
var UNDO_DEPTH = 25;
var DOC_MAX_BYTES = 1e6;
var bytes = (text) => new TextEncoder().encode(text).length;
function createStore(rows) {
  let migrated = null;
  let chain = Promise.resolve();
  function serial(run) {
    const next2 = chain.then(run);
    chain = next2.catch(() => void 0);
    return next2;
  }
  function ready() {
    migrated ??= rows.migrate().catch((error) => {
      migrated = null;
      throw error;
    });
    return migrated;
  }
  const save = (doc, steps) => rows.save(doc.name, JSON.stringify(doc), Date.now(), steps);
  async function requireText(name, hint = "") {
    const text = await rows.get(name);
    if (text !== void 0) return text;
    const known = await rows.names();
    throw new Error(
      `No canvas named "${name}". ${known.length === 0 ? "There are no canvases yet." : `Known canvases: ${known.join(", ")}.`}${hint}`
    );
  }
  function listNames() {
    return serial(async () => {
      await ready();
      return rows.names();
    });
  }
  function open(name) {
    return serial(async () => {
      await ready();
      const text = await rows.get(name);
      if (text !== void 0) return docOf(text, name);
      const doc = emptyDoc(name);
      await save(doc);
      return doc;
    });
  }
  function change(name, edit, create = false) {
    return serial(async () => {
      await ready();
      const found = await rows.get(name);
      const created = create && found === void 0;
      const was = created ? JSON.stringify(emptyDoc(name)) : found ?? await requireText(name, ' To make it, add "create": true.');
      const before = docOf(was, name);
      const result = edit(before);
      const text = JSON.stringify(result.doc);
      const size = bytes(text);
      if (size > DOC_MAX_BYTES && size > bytes(was))
        throw new Error(`Canvas "${name}" is full: it holds at most ${DOC_MAX_BYTES / 1e3} kB. Delete something, or start another canvas.`);
      await rows.save(name, text, Date.now(), { push: JSON.stringify(before.elements), depth: UNDO_DEPTH });
      return { ...result, before, created };
    });
  }
  function settle(name, edit) {
    return serial(async () => {
      await ready();
      const before = docOf(await requireText(name), name);
      const doc = edit(before);
      if (doc !== before) await rows.saveDoc(name, JSON.stringify(doc));
      return doc;
    });
  }
  function step(name, direction) {
    return serial(async () => {
      await ready();
      const current = docOf(await requireText(name), name);
      const [from2, to] = direction === "undo" ? ["history", "future"] : ["future", "history"];
      const take = await rows.last(name, from2);
      const elements = take && elementsOf(take);
      if (take === void 0 || elements === void 0) throw new Error(`Nothing to ${direction} on "${current.name}"`);
      const doc = { ...current, rev: current.rev + 1, elements };
      await save(doc, { take, push: JSON.stringify(current.elements), to });
      return doc;
    });
  }
  function remove(name) {
    return serial(async () => {
      await ready();
      await rows.remove([.../* @__PURE__ */ new Set([name, normalizeName(name)])]);
      return rows.names();
    });
  }
  function read(name) {
    return serial(async () => {
      await ready();
      return docOf(await requireText(name), name);
    });
  }
  function find(name) {
    return serial(async () => {
      await ready();
      const text = await rows.get(name);
      return text === void 0 ? void 0 : docOf(text, name);
    });
  }
  function canvasOf(threadId) {
    return serial(async () => {
      await ready();
      return rows.canvasOf(threadId);
    });
  }
  function keep(threadId, name) {
    return serial(async () => {
      await ready();
      await rows.keep(threadId, name);
    });
  }
  return { listNames, open, change, settle, step, remove, read, find, canvasOf, keep };
}

// src/host/upload.ts
var MAX_CHARS = Math.ceil(PNG_MAX_BYTES * 4 / 3) + 4;
var UPLOAD_TTL_MS = 6e4;
var MAX_PENDING_UPLOADS = 4;
var PngUploads = class {
  pending = /* @__PURE__ */ new Map();
  now;
  constructor(now = Date.now) {
    this.now = now;
  }
  sweep() {
    const cutoff = this.now() - UPLOAD_TTL_MS;
    for (const [upload, current] of this.pending) if (current.updatedAt < cutoff) this.pending.delete(upload);
  }
  /** A new upload needs a slot. A continuation keeps the one it already has. */
  makeRoom() {
    while (this.pending.size >= MAX_PENDING_UPLOADS) {
      const oldest = [...this.pending].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0];
      if (oldest === void 0) break;
      this.pending.delete(oldest[0]);
    }
  }
  accept(upload, index, last, data) {
    this.sweep();
    const found = this.pending.get(upload);
    if (found === void 0) this.makeRoom();
    const current = found ?? { parts: [], chars: 0, next: 0, updatedAt: this.now() };
    if (index !== current.next) {
      this.pending.delete(upload);
      throw new Error(`A picture piece arrived out of order: expected piece ${current.next}, got ${index}.`);
    }
    current.parts.push(data);
    current.chars += data.length;
    current.next += 1;
    current.updatedAt = this.now();
    if (current.chars > MAX_CHARS) {
      this.pending.delete(upload);
      throw new Error("The picture is larger than 8 MiB.");
    }
    if (!last) {
      this.pending.set(upload, current);
      return null;
    }
    this.pending.delete(upload);
    const base642 = current.parts.join("");
    const padding = base642.endsWith("==") ? 2 : base642.endsWith("=") ? 1 : 0;
    if (base642.length / 4 * 3 - padding > PNG_MAX_BYTES) throw new Error("The picture is larger than 8 MiB.");
    return base642;
  }
};

// src/host/waiting.ts
function waitingLine(doc) {
  const open = (doc?.elements ?? []).filter((e) => e.type === "card" && isOpen(e.card)).length;
  if (doc === void 0 || open === 0) return null;
  return { text: open === 1 ? "1 card needs you" : `${open} cards need you`, tooltip: `On the canvas "${doc.name}"` };
}

// src/main.ts
var png = new PngUploads();
var store = createStore(createSqlRows({ migrate, query, transaction }));
var waitingLook = null;
var beside2;
var deps = {
  store,
  png,
  async announce(doc) {
    if (doc.name === beside2) showWaiting(doc);
    await tell({ push: "changed", name: doc.name, rev: doc.rev });
  },
  async moved(threadId, name) {
    if (threadId !== void 0) await tell({ push: "moved", threadId, name });
    await lookBeside();
  },
  look: showLook,
  waitingLook() {
    const look2 = waitingLook;
    waitingLook = null;
    return look2;
  },
  tell: tellAgent,
  readFile: (path) => readFile(path),
  imageFolder: async () => {
    await mkdir(IMAGE_FOLDER, { recursive: true });
    return `${process.dataDir}/${IMAGE_FOLDER}`;
  },
  defaultName: (threadId) => defaultName(threadId, { thread: get, project, projects }),
  writePng: writeClipboardPng
};
var UNLOADED = "the plugin was unloaded";
void jobLoop();
void watchContext();
function loopError(loop, error) {
  const message = errorMessage(error);
  if (message !== UNLOADED) log("error", `${loop} stopped: ${message}`);
}
async function jobLoop() {
  for (; ; ) {
    let job;
    try {
      job = await next();
    } catch (error) {
      loopError("job loop", error);
      return;
    }
    handle(job).then(
      (value) => reply(job.id, value),
      (error) => fail2(job.id, errorMessage(error))
    );
  }
}
function showWaiting(doc) {
  const line = waitingLine(doc);
  setStatus(line?.text ?? null, line === null ? void 0 : { tone: "needs", tooltip: line.tooltip });
}
async function lookBeside() {
  const { threadId } = context();
  try {
    const name = threadId === void 0 ? void 0 : await threadCanvas(deps, threadId);
    const doc = name === void 0 ? void 0 : await store.find(name);
    if (context().threadId !== threadId) return;
    beside2 = name;
    showWaiting(doc);
  } catch (error) {
    log("warn", `activity strip: ${errorMessage(error)}`);
  }
}
async function watchContext() {
  let seen;
  let toldThread;
  let toldProject;
  for (; ; ) {
    const current = context();
    if (current.threadId !== seen) void lookBeside();
    seen = current.threadId;
    const threadId = current.threadId ?? null;
    const projectId = current.projectId ?? null;
    if (threadId !== toldThread || projectId !== toldProject) {
      toldThread = threadId;
      toldProject = projectId;
      await tell({ push: "context", threadId, projectId });
    }
    try {
      await onContextChanged();
    } catch (error) {
      loopError("context loop", error);
      return;
    }
  }
}
async function tell(message) {
  await post(PANEL_ID, message).catch(() => void 0);
}
async function showLook(look2, threadId) {
  if (threadId !== void 0 && !threadOnScreen(threadId)) return false;
  waitingLook = await post(PANEL_ID, { push: "look", ...look2 }).then(
    () => null,
    () => look2
  );
  await openPanel(PANEL_ID);
  return true;
}
async function tellAgent(threadId, text) {
  try {
    await sendChat(threadId, text);
    return "sent";
  } catch (refused) {
    log("debug", `chat ${threadId}: ${errorMessage(refused)}`);
  }
  try {
    const { agent } = await get(threadId);
    if (agent !== null) {
      await sendThread(threadId, text);
      return "sent";
    }
    await pasteIntoThread(threadId, text);
    return "pasted";
  } catch (refused) {
    log("debug", `thread ${threadId}: ${errorMessage(refused)}`);
    return "missed";
  }
}
async function handle(job) {
  if (job.kind === "tool") return tool(job);
  if (job.kind === "cli") return cli(job);
  if (job.kind === "command") {
    if (job.command === "open" || job.command === "show") await openPanel(PANEL_ID);
    return null;
  }
  if (job.kind === "page") {
    const parsed = parseRequest(job.message);
    if (!parsed.ok) {
      if (parsed.id !== null) await tell({ reply: parsed.id, ok: false, error: parsed.error });
      else log("warn", parsed.error);
      return null;
    }
    void answer(parsed.request);
    return null;
  }
  throw new Error(`Unknown job ${job.kind}`);
}
async function tool(job) {
  const input = job.input !== null && typeof job.input === "object" ? job.input : {};
  try {
    return { text: await runTool(deps, String(job.name), input, typeof job.threadId === "string" ? job.threadId : void 0) };
  } catch (error) {
    return { text: errorMessage(error), isError: true };
  }
}
async function cli(job) {
  const argv = Array.isArray(job.argv) ? job.argv.map(String) : [];
  return runCli(deps, String(job.command), argv, typeof job.threadId === "string" ? job.threadId : void 0);
}
async function answer(request) {
  try {
    const value = await runPage(deps, request, context());
    await tell({ reply: request.id, ok: true, value: value ?? {} });
  } catch (error) {
    await tell({ reply: request.id, ok: false, error: errorMessage(error) });
  }
}
