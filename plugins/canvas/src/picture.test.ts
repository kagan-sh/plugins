import { test } from "node:test";
import assert from "node:assert/strict";

import { applyOps, emptyDoc, fitHeights, type Doc } from "./model.ts";
import { readOps } from "./notation.ts";
import { htmlWords, picture } from "./picture.ts";
import { finish } from "./route.ts";
import { changes, dump } from "./text.ts";

const board = (...ops: unknown[]) => applyOps(emptyDoc("board"), readOps(ops)).doc;
const shown = (doc: Doc, ids?: string[]) => finish(picture(doc, ids));
/** The drawing alone, without its legend. */
const drawn = (text: string) => text.split("\n\n")[0]!;

test("boxes and the arrow between them look like a diagram", () => {
  const doc = board({ add: "box", as: "web", x: 0, y: 0, label: "web" }, { add: "box", as: "db", x: 340, y: 0, label: "db" }, { add: "arrow", from: "web", to: "db" });
  assert.equal(
    drawn(shown(doc)),
    [
      "┌────────────────────────┐                 ┌────────────────────────┐",
      "│b1 web                  │                 │b2 db                   │",
      "│                        │                 │                        │",
      "│                        ├────────────────►┤                        │",
      "│                        │                 │                        │",
      "└────────────────────────┘                 └────────────────────────┘",
    ].join("\n"),
  );
  assert.match(shown(doc), /\n\nb1 box 0,0 200x80 "web"\n/);
});

test("a wide canvas shrinks to fit, and naming an element shows its words", () => {
  const doc = board(
    { add: "draft", title: "Reply", for: "Dana", text: "Docs are ready." },
    { add: "visual", x: 6000, y: 0, title: "Load", html: "<style>b{}</style><h2>Jobs &amp; time</h2><p>42 <b>done</b></p>" },
  );
  const whole = drawn(shown(doc)).split("\n");
  assert.ok(Math.max(...whole.map((line) => line.length)) <= 120);
  assert.match(whole.join("\n"), /c1/);
  assert.doesNotMatch(whole.join("\n"), /ready/);
  const card = shown(doc, ["c1"]);
  assert.match(card, /│c1 Reply/);
  assert.match(card, /│Docs are ready\./);
  assert.doesNotMatch(card, /v2 visual/);
  assert.match(shown(doc, ["v2"]), /│Jobs & time +│\n│42 done/);
});

test("a note is drawn with the card it is on, over the card's words", () => {
  const doc = board({ add: "finding", claim: "It is slow", x: 0, y: 0, h: 300 }, { add: "note", x: 100, y: 100, text: "why?" });
  const text = shown(doc, ["n2"]);
  assert.match(text, /│c1 finding/);
  assert.match(text, /│n2 why\?/);
  assert.match(text, /^c1 card/m);
});

test("the words of HTML keep their order and lose their tags, also when it is cut", () => {
  assert.equal(htmlWords('<ul><li>a &lt; b</li><li>c</li></ul><x-image file="a.png" alt="the page"></x-image><svg><text>axis</text></svg>'), "a < b\nc\n[picture: the page]\naxis");
  assert.equal(htmlWords("one <b"), "one");
});

test("an empty canvas says so", () => assert.match(shown(emptyDoc("board")), /empty canvas/));

test("a visual's height is marked as a guess until the panel draws it", () => {
  const { doc, added } = applyOps(emptyDoc("board"), readOps([{ add: "visual", html: "<p>x</p>", step: 2 }]));
  assert.match(changes(emptyDoc("board"), doc, added), /added: v1 0,0 420x240\?\nA height with \?/);
  const measured = fitHeights(doc, [{ id: "v1", h: 240 }]);
  assert.match(dump(measured), /v1 visual 0,0 420x240 step 2 html/);
  assert.equal(fitHeights(measured, [{ id: "v1", h: 240 }]), measured);
  const out = applyOps(measured, readOps([{ update: "v1", step: null }])).doc;
  assert.doesNotMatch(dump(out), /step/);
});
