// @ts-check
// Forwards pending host-queued messages from a rolling-over thread to its successor before archive.
import { log as hostLog } from "kagan/host";
import * as effects from "./effects.js";

const WAKE_PREFIXES = [
  /^Kanban supervisor wake for project\b/,
  /^Kanban arbiter exception for project\b/,
  /^The person is handing this ticket's work to a new thread\./,
  /^The ticket's token budget is exhausted\./,
];

function lower(value) {
  return value == null ? "" : String(value).trim().toLowerCase();
}

function messageText(message) {
  if (typeof message === "string") return message;
  if (!message || typeof message !== "object") return "";
  for (const key of ["text", "body", "prompt", "content", "messageText"]) {
    if (typeof message[key] === "string") return message[key];
  }
  return "";
}

function originInfo(origin) {
  if (typeof origin === "string") return { kind: origin, userGesture: null, pluginId: null };
  if (!origin || typeof origin !== "object") return null;
  return {
    kind: origin.kind ?? origin.type ?? origin.role ?? origin.source ?? origin.sender ?? "",
    userGesture: origin.userGesture ?? origin.user_gesture ?? null,
    pluginId: origin.pluginId ?? origin.plugin_id ?? null,
  };
}

function explicitKinds(message) {
  if (!message || typeof message !== "object") return [];
  const values = [];
  for (const key of ["kind", "type", "source", "sender", "role", "channel", "wakeKind"]) {
    const value = lower(message[key]);
    if (value) values.push(value);
  }
  if (message.wake === true) values.push("wake");
  if (message.wake === false) values.push("user");
  const origin = originInfo(message.origin);
  if (origin) {
    const kind = lower(origin.kind);
    if (kind === "plugin") {
      values.push(origin.userGesture === true ? "user" : "plugin");
    } else if (kind) {
      values.push(kind);
    }
  }
  return values;
}

/** Classifies a queued message as a person's message, a system wake, or a child-thread wake. */
export function classifyQueuedMessage(message) {
  const kinds = explicitKinds(message);
  for (const kind of kinds) {
    if (kind === "user" || kind === "human" || kind === "person" || kind === "prompt") return "user";
    if (kind === "child-wake" || kind === "childwake" || kind === "child" || kind === "child-thread") return "child-wake";
    if (kind === "system-wake" || kind === "systemwake" || kind === "wake" || kind === "system"
      || kind === "plugin" || kind === "host" || kind === "timer" || kind === "schedule" || kind === "scheduler") {
      return "system-wake";
    }
  }
  const text = messageText(message).trimStart();
  if (/^(child|child-thread)\b.*\bwake\b/i.test(text) || /^child wake\b/i.test(text)) return "child-wake";
  if (/\bchild\b/i.test(text) && /^(thread|child)\b.*\b(finished|completed|failed|exited|idle|waiting)\b/i.test(text)) {
    return "child-wake";
  }
  if (/^(system|system-wake)\b/i.test(text)) return "system-wake";
  for (const pattern of WAKE_PREFIXES) {
    if (pattern.test(text)) return "system-wake";
  }
  return "user";
}

function normalizeId(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return raw;
}

function normalizeQueuedMessage(raw, index) {
  if (typeof raw === "string") {
    return { id: index + 1, text: raw, attachments: [], origin: null, kind: "user", wake: false };
  }
  const source = raw && typeof raw === "object" ? raw : {};
  const id = normalizeId(
    source.id ?? source.message ?? source.number ?? source.queuedId ?? source.queued_id,
    index + 1,
  );
  const text = messageText(source);
  const kind = classifyQueuedMessage(source);
  return {
    id,
    text,
    attachments: Array.isArray(source.attachments) ? [...source.attachments] : [],
    origin: source.origin ?? null,
    kind,
    wake: kind !== "user",
  };
}

/** Normalizes the host queue reply, accepting either a bare array or a wrapper object. */
export function normalizeQueuedMessages(raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === "object") {
    for (const key of ["messages", "queue", "queued", "items"]) {
      if (Array.isArray(raw[key])) {
        list = raw[key];
        break;
      }
    }
  }
  return list.map(normalizeQueuedMessage);
}

async function deliver(threads, threadId, text) {
  if (typeof threads.sendIfIdle === "function") {
    const outcome = await threads.sendIfIdle(threadId, text, { queueIfBusy: true });
    if (outcome && outcome.sent === false && outcome.queued !== true) {
      throw new Error(outcome.reason ? String(outcome.reason) : `${threadId} could not accept a forwarded queued message`);
    }
    return { via: "sendIfIdle", sent: outcome?.sent !== false, queued: outcome?.queued === true };
  }
  if (typeof threads.send !== "function") throw new Error("The host has no thread send API");
  await threads.send(threadId, text);
  return { via: "send", sent: true, queued: false };
}

function emptySummary(supported, extra = {}) {
  return {
    supported,
    total: 0,
    forwarded: 0,
    skipped: 0,
    unqueued: 0,
    kinds: { user: 0, systemWake: 0, childWake: 0 },
    messages: [],
    ...extra,
  };
}

/**
 * Reads queued messages on `sourceId`, forwards them in order to `successorId`, and unqueues
 * each source row only after its forward is recorded as done in effect_ledger.
 * @param {{
 *   threads: any,
 *   sourceId: string,
 *   successorId: string,
 *   projectId: string,
 *   windowId: string,
 *   ticketId?: string | null,
 *   modeEpoch?: number | null,
 *   scope?: string | null,
 *   effectKind?: string,
 *   logWarn?: (message: string) => void,
 * }} options
 */
export async function forwardQueuedMessages(options) {
  const {
    threads, sourceId, successorId, projectId, windowId,
    ticketId = null, modeEpoch = null, scope = null, effectKind = "queue-forward",
  } = options;
  const warn = options.logWarn ?? ((message) => hostLog("warn", message));
  if (!threads || typeof threads.queue !== "function") return emptySummary(false);
  let raw;
  try {
    raw = await threads.queue(sourceId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`Couldn't read queued messages from ${sourceId}: ${message}`);
    return emptySummary(true, { readError: message });
  }
  const queued = normalizeQueuedMessages(raw);
  const summary = emptySummary(true, { total: queued.length });
  for (let index = 0; index < queued.length; index += 1) {
    const message = queued[index];
    if (message.kind === "user") summary.kinds.user += 1;
    else if (message.kind === "child-wake") summary.kinds.childWake += 1;
    else summary.kinds.systemWake += 1;
    if (!String(message.text ?? "").trim()) {
      summary.messages.push({
        id: message.id, kind: message.kind, wake: message.wake,
        skipped: true, unqueued: false, reason: "empty-text",
      });
      continue;
    }
    const step = `forward-queue:${String(sourceId)}:${String(message.id ?? index)}`;
    const input = {
      ticketId,
      projectId,
      windowId,
      step,
      kind: effectKind,
      modeEpoch,
      ...(scope ? { effectId: effects.effectId(scope, windowId, step) } : {}),
    };
    const effect = await effects.runEffect(input, async () => {
      const delivery = await deliver(threads, successorId, message.text);
      return {
        threadId: String(successorId),
        sourceThreadId: String(sourceId),
        messageId: message.id,
        messageKind: message.kind,
        wake: message.wake,
        delivery,
        textLength: message.text.length,
      };
    });
    if (effect.skipped) summary.skipped += 1;
    else summary.forwarded += 1;
    let unqueued = false;
    if (typeof threads.unqueue === "function" && message.id !== undefined && message.id !== null) {
      try {
        await threads.unqueue(sourceId, message.id);
        unqueued = true;
        summary.unqueued += 1;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        warn(`Couldn't unqueue forwarded message ${String(message.id)} from ${sourceId}: ${reason}`);
      }
    }
    summary.messages.push({
      id: message.id,
      kind: message.kind,
      wake: message.wake,
      skipped: Boolean(effect.skipped),
      unqueued,
      effectId: effect.effectId,
    });
  }
  return summary;
}
