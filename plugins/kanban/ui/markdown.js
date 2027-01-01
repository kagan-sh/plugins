// @ts-check
// Render Markdown tokens as DOM nodes, using textContent for every piece of page text.
import { parseMarkdown } from "../markdown-parse.js";

/** @param {any[]} tokens @param {(url: string) => void} [onLink] */
function inlineNodes(tokens, onLink) {
  /** @type {(HTMLElement | Text)[]} */
  const nodes = [];
  for (const token of tokens) {
    if (token.type === "text") {
      nodes.push(document.createTextNode(token.text));
      continue;
    }
    if (token.type === "code") {
      const code = document.createElement("code");
      code.textContent = token.text;
      nodes.push(code);
      continue;
    }
    if (token.type === "strong" || token.type === "em") {
      const node = document.createElement(token.type === "strong" ? "strong" : "em");
      node.append(...inlineNodes(token.children, onLink));
      nodes.push(node);
      continue;
    }
    const link = document.createElement("a");
    link.href = "#";
    link.className = "md-link";
    if (/^https?:\/\//i.test(token.url)) {
      link.dataset.mdUrl = token.url;
      link.title = token.url;
      link.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (onLink) onLink(token.url);
      });
    }
    link.append(...inlineNodes(token.children, onLink));
    nodes.push(link);
  }
  return nodes;
}

/** @param {any[]} blocks @param {(url: string) => void} [onLink] */
function blockNodes(blocks, onLink) {
  return blocks.flatMap((block) => {
    if (block.type === "heading") {
      const heading = document.createElement(`h${Math.min(6, Math.max(1, block.level))}`);
      heading.append(...inlineNodes(block.children, onLink));
      return [heading];
    }
    if (block.type === "paragraph") {
      const paragraph = document.createElement("p");
      paragraph.append(...inlineNodes(block.children, onLink));
      return [paragraph];
    }
    if (block.type === "list") {
      const list = document.createElement(block.ordered ? "ol" : "ul");
      for (const item of block.items) {
        const row = document.createElement("li");
        if (item.checked !== null) {
          row.className = "md-task";
          const box = document.createElement("input");
          box.type = "checkbox";
          box.disabled = true;
          box.checked = item.checked;
          box.setAttribute("aria-label", item.checked ? "Done" : "Not done");
          row.append(box);
          const text = document.createElement("span");
          text.className = "md-task-text";
          text.append(...inlineNodes(item.children, onLink));
          row.append(text);
        } else {
          row.append(...inlineNodes(item.children, onLink));
        }
        list.append(row);
      }
      return [list];
    }
    if (block.type === "code") {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = block.text;
      if (block.lang) code.dataset.lang = block.lang;
      pre.append(code);
      return [pre];
    }
    if (block.type === "blockquote") {
      const quote = document.createElement("blockquote");
      quote.append(...blockNodes(block.children, onLink));
      return [quote];
    }
    return block.type === "hr" ? [document.createElement("hr")] : [];
  });
}

/** @param {string} text @param {(url: string) => void} [onLink] */
export function markdownView(text, onLink) {
  const article = document.createElement("div");
  article.className = "kagan-markdown";
  const source = String(text ?? "");
  if (source.trim()) article.append(...blockNodes(parseMarkdown(source), onLink));
  return article;
}
