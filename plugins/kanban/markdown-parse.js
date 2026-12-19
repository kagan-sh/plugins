// @ts-check
// Parse a small, safe subset of Markdown into JSON tokens the page renders with DOM nodes.

/**
 * @typedef {{ type: "text", text: string }
 *   | { type: "code", text: string }
 *   | { type: "strong", children: Inline[] }
 *   | { type: "em", children: Inline[] }
 *   | { type: "link", url: string, children: Inline[] }} Inline
 * @typedef {{ type: "heading", level: number, children: Inline[] }
 *   | { type: "paragraph", children: Inline[] }
 *   | { type: "list", ordered: boolean, items: { checked: boolean | null, children: Inline[] }[] }
 *   | { type: "code", lang: string, text: string }
 *   | { type: "blockquote", children: Block[] }
 *   | { type: "hr" }} Block
 */

/** @param {string} source @returns {Inline[]} */
export function parseInline(source) {
  const text = String(source ?? "");
  /** @type {Inline[]} */
  const out = [];
  let buffer = "";
  const flush = () => {
    if (buffer) { out.push({ type: "text", text: buffer }); buffer = ""; }
  };
  for (let index = 0; index < text.length;) {
    const rest = text.slice(index);
    const ch = text[index];
    if (ch === "`") {
      const end = text.indexOf("`", index + 1);
      if (end > index + 1) {
        flush();
        out.push({ type: "code", text: text.slice(index + 1, end) });
        index = end + 1;
        continue;
      }
    }
    if (rest.startsWith("**") || rest.startsWith("__")) {
      const marker = rest.slice(0, 2);
      const end = text.indexOf(marker, index + 2);
      if (end > index + 2) {
        flush();
        out.push({ type: "strong", children: parseInline(text.slice(index + 2, end)) });
        index = end + 2;
        continue;
      }
    }
    if ((ch === "*" || ch === "_") && !/\s/.test(text[index + 1] ?? "")) {
      const end = text.indexOf(ch, index + 1);
      if (end > index + 1) {
        flush();
        out.push({ type: "em", children: parseInline(text.slice(index + 1, end)) });
        index = end + 1;
        continue;
      }
    }
    if (ch === "[") {
      const close = rest.indexOf("](");
      const end = close > 0 ? rest.indexOf(")", close + 2) : -1;
      if (close > 0 && end > close + 2) {
        flush();
        out.push({ type: "link", url: rest.slice(close + 2, end), children: parseInline(rest.slice(1, close)) });
        index += end + 1;
        continue;
      }
    }
    if (ch === "\\" && index + 1 < text.length) {
      buffer += text[index + 1];
      index += 2;
      continue;
    }
    buffer += ch;
    index += 1;
  }
  flush();
  return out;
}

const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*(\d+)[.)]\s+(.*)$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*```(.*)$/;
const HR = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const TASK = /^\[([ xX])\]\s+(.*)$/;

/** @param {string} source @returns {Block[]} */
export function parseMarkdown(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  /** @type {Block[]} */
  const blocks = [];
  let at = 0;
  while (at < lines.length) {
    const line = lines[at];
    if (!line.trim()) { at += 1; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      const body = [];
      for (at += 1; at < lines.length && !/^\s*```/.test(lines[at]); at += 1) body.push(lines[at]);
      if (at < lines.length) at += 1;
      blocks.push({ type: "code", lang: fence[1].trim(), text: body.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, children: parseInline(heading[2]) });
      at += 1;
      continue;
    }
    if (HR.test(line)) { blocks.push({ type: "hr" }); at += 1; continue; }
    if (/^\s*>/.test(line)) {
      const body = [];
      for (; at < lines.length && /^\s*>/.test(lines[at]); at += 1) body.push(lines[at].replace(/^\s*>\s?/, ""));
      blocks.push({ type: "blockquote", children: parseMarkdown(body.join("\n")) });
      continue;
    }
    const ordered = !BULLET.test(line) && Boolean(ORDERED.test(line));
    if (BULLET.test(line) || ordered) {
      const pattern = ordered ? ORDERED : BULLET;
      const items = [];
      for (; at < lines.length; at += 1) {
        const found = pattern.exec(lines[at]);
        if (!found) break;
        const body = ordered ? found[2] : found[1];
        const task = TASK.exec(body);
        items.push({
          checked: task ? task[1] !== " " : null,
          children: parseInline(task ? task[2] : body),
        });
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }
    const paragraph = [];
    while (at < lines.length && lines[at].trim() && !HEADING.test(lines[at]) && !FENCE.test(lines[at])
      && !HR.test(lines[at]) && !BULLET.test(lines[at]) && !ORDERED.test(lines[at]) && !/^\s*>/.test(lines[at])) {
      paragraph.push(lines[at].trim());
      at += 1;
    }
    if (paragraph.length) blocks.push({ type: "paragraph", children: parseInline(paragraph.join("\n")) });
    else at += 1;
  }
  return blocks;
}
