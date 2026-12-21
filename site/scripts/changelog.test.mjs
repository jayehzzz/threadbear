import test from "node:test";
import assert from "node:assert/strict";
import { changelogFeed } from "./changelog.mjs";

test("the tour requires a positive public decision for each highlight", () => {
  const card = { kind: "changed", title: "Pick an answer", text: "Click a row.", media: { type: "image", src: "answers.webp" } };
  const highlights = [card, ...[{ audience: "public" }, { audience: "experimental" },
    { audience: "public", experiment: "askBox" }, { audience: "public", featureFlag: "askBox" }, { audience: "public", text: "Try this experiment." },
  ].map((fields) => ({ ...card, ...fields }))];
  const [entry] = changelogFeed([{ release: "2026-12-14", highlights, added: [], changed: [], fixed: [] }]).releases;
  assert.deepEqual(entry.highlights.map((h) => h.audience), [undefined, "public", undefined, undefined, undefined, undefined]);
});
