/**
 * The runtime reads a binding path the one way the canon does: the door's reader (`readDataPath`, what a field's
 * options and seed are read from) is the canon's `resolveBindingPath`, and so is the media walk. The canon refuses
 * every path the readers could take two ways (`a2ui-chat-catalogue.binding-paths.test.ts`); this pins that on the
 * paths it takes, over data laid out with decoys, the readers agree. The browser's engine is pinned beside the UI
 * (`host/binding-path.parity.test.ts`).
 */

import { describe, expect, it } from "vitest";
import { resolveBindingPath, validateCardStructure } from "../canon/a2ui-chat-catalogue.mjs";
import { checkCardMedia } from "./media.js";
import { readDataPath } from "./spec-fields.js";

/** Data with a decoy beside each place a path could be read another way. */
const DATA = {
  a: { "": { offered: "decoy" }, offered: "real", "b/c": "decoy", b: { c: "real" } },
  list: [{ name: "first" }, { name: "second" }],
  prénom: "Zoë",
};

describe("the runtime reads a binding path as the canon does", () => {
  it.each(["/a/offered", "/a/b/c", "/list/1/name", "/list/0", "/prénom", "/a", "/missing/x"])(
    "reads %s to the same value",
    (path) => {
      expect(validateCardStructure({ components: [{ id: "root", component: "Text", text: { path } }] }).ok).toBe(true);
      expect(readDataPath(DATA, path)).toEqual(resolveBindingPath(path, DATA, ""));
    },
  );

  it.each(["/list/01", "/list/0x1", "/list/1e0", "/list/-0", "/list/1.", "/list/+1", "/list/1 "])(
    "reads %s as no item of a list, as the browser does: an index is 0 or a figure with no leading 0",
    (path) => {
      expect(resolveBindingPath(path, DATA, "")).toBeUndefined();
      expect(readDataPath(DATA, path)).toBeUndefined();
    },
  );

  it("reads a relative path under its template item's scope", () => {
    expect(resolveBindingPath("name", DATA, "/list/1")).toBe("second");
  });

  it("checks the picture the browser would draw, at the path the browser reads", () => {
    const card = { components: [{ id: "root", component: "Image", url: { path: "/p/u" } }] };
    expect(checkCardMedia(card, { p: { u: "https://192.168.1.1/a.png" } })).toMatchObject({ ok: false });
  });
});
