// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { parseInline, parseMarkdown } from "./markdown-parse.js";

test("markdown blocks cover headings, lists, tasks, code and quotes", () => {
  const blocks = parseMarkdown("# Title\n\nA **bold** and `code` line.\n\n- one\n- [x] two\n\n1. first\n2. second\n\n```js\nlet x = 1;\n```\n\n> quote\n\n---\n");
  assert.equal(blocks[0].type, "heading");
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[1].type, "paragraph");
  assert.deepEqual(blocks[1].children.map((t) => t.type), ["text", "strong", "text", "code", "text"]);
  assert.equal(blocks[2].type, "list");
  assert.equal(blocks[2].items[1].checked, true);
  assert.equal(blocks[2].items[0].checked, null);
  assert.equal(blocks[3].type, "list");
  assert.equal(blocks[3].ordered, true);
  assert.equal(blocks[4].type, "code");
  assert.equal(blocks[4].text, "let x = 1;");
  assert.equal(blocks[5].type, "blockquote");
  assert.equal(blocks[6].type, "hr");
});

test("inline links keep their label and address", () => {
  const tokens = parseInline("See [the docs](https://example.test/docs) now");
  assert.equal(tokens[1].type, "link");
  assert.equal(tokens[1].url, "https://example.test/docs");
  assert.deepEqual(tokens[1].children, [{ type: "text", text: "the docs" }]);
});

test("empty markdown is no blocks", () => {
  assert.deepEqual(parseMarkdown(""), []);
});
