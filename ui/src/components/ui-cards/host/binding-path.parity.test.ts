// The browser's engine reads a binding path the way the canon does, on every path the canon takes (a plain pointer:
// `/` and segments of letters, digits, `_`, `-` and `.`). The engine skips an empty segment and decodes `~1`, the canon
// kept the one and decoded the other, so `/a//offered` was checked at a decoy and drawn from another place; the canon
// now refuses every such path (runtime `a2ui-chat-catalogue.binding-paths.test.ts`), and this pins that on the paths
// it takes, over data laid out with decoys, the engine reads what the canon's checks read.
import { describe, expect, it } from "vitest";
import { CATALOGUE_ID, CATALOGUE_VERSION, resolveBindingPath } from "./canon";
import { cardMessages } from "./cardRecord";
import { Engine } from "./engine";
import { VIEWS } from "./registry";

const SURFACE = "ui_pathparity00000001";
const DATA = {
  a: { "": { offered: "decoy" }, offered: "real", "b/c": "decoy", b: { c: "real" } },
  list: [{ name: "first" }, { name: "second" }],
  "prénom": "Zoë",
};

function engineRead(path: string): unknown {
  const engine = new Engine({ catalogueId: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`, views: VIEWS, onAction: () => {} });
  engine.process(cardMessages({ uiId: SURFACE, catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`, spec: { components: [{ id: "root", component: "Text", text: "x" }] }, data: DATA }));
  return engine.surface(SURFACE)?.dataModel.get(path);
}

describe("the engine reads a binding path as the canon does", () => {
  it.each(["/a/offered", "/a/b/c", "/list/1/name", "/list/0", "/prénom", "/a", "/missing/x", "/list/01", "/list/0x1", "/list/1e0", "/list/-0", "/list/1."])("reads %s to the same value", (path) => {
    expect(engineRead(path)).toEqual(resolveBindingPath(path, DATA, ""));
  });
});
