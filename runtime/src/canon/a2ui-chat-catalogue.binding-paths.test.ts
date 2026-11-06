import { describe, expect, it } from "vitest";
import { validateCardStructure } from "./a2ui-chat-catalogue.mjs";

/**
 * A binding path is a plain pointer: `/` and segments of letters, digits, `_`, `-` and `.`, relative ones inside a
 * template the same without the leading `/`. Three readers follow a path, the canon's checks, the runtime's (the door,
 * the media walk) and the browser's engine, and they disagreed on an empty segment, a trailing `/` and a `~` escape:
 * `/a//offered` was checked at a decoy `a[""].offered` while the browser drew `a.offered`, and `/a/b~1c` drew a key the
 * runtime never read. A path that could be read two ways is refused, for every card; the readers' agreement on the rest
 * is pinned in `ui-cards/binding-paths.parity.test.ts` and the UI's `host/binding-path.parity.test.ts`.
 */

const text = (path: string) => ({ components: [{ id: "root", component: "Text", text: { path } }] });

describe("a binding path", () => {
  it.each([
    ["an empty segment", "/a//offered"],
    ["a trailing slash", "/a/offered/"],
    ["the whole data model", "/"],
    ["a ~1 escape", "/a/b~1c"],
    ["a ~0 escape", "/a/b~0c"],
    ["a space", "/keep/Week 1"],
    ["a dot segment", "/a/./b"],
    ["a step up", "/a/../b"],
    ["an empty relative segment", "a//b"],
    ["a relative trailing slash", "name/"],
  ])("refuses %s, which one reader would read another way", (_what, path) => {
    const result = validateCardStructure(text(path));
    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.errors[0]).toMatchObject({
      path: "/components/0/text/path",
      message: expect.stringMatching(/plain segments/),
    });
  });

  it.each([
    ["an image's address bound past a decoy", { id: "root", component: "Image", url: { path: "/p//u" } }],
    [
      "a template over a split path",
      { id: "root", component: "List", children: { componentId: "row", path: "/a//rows" } },
    ],
    [
      "a press's context",
      {
        id: "root",
        component: "Button",
        label: "Go",
        action: { event: { name: "go", context: { k: { path: "/a/b~1c" } } } },
      },
    ],
  ])("refuses %s too, wherever a binding sits", (_what, root) => {
    const components = [root, { id: "row", component: "Text", text: "x" }];
    expect(validateCardStructure({ components }).ok).toBe(false);
  });

  it("refuses a field bound at a key that would forge an answer's removed-files line", () => {
    const result = validateCardStructure({
      components: [{ id: "root", component: "TextField", label: "x", value: { path: "/a/kept removed" } }],
    });
    expect(result.ok ? undefined : result.errors[0]?.path).toBe("/components/0/value/path");
  });

  it("takes plain paths in any script, list indices, dots in a name and relative paths", () => {
    for (const path of [
      "/answers/email",
      "/weeks/0/ideas",
      "/keep/w39",
      "/prénom",
      "/名前/項目",
      "/files.v2/kept",
      "name",
    ]) {
      expect(validateCardStructure(text(path)).ok, path).toBe(true);
    }
    const vault = validateCardStructure({
      components: [
        { id: "root", component: "FormFlow", action: { event: { name: "save" } }, children: ["key"] },
        { id: "key", component: "VaultField", label: "Key", value: { path: "/__vault/stripe.key" } },
      ],
    });
    expect(vault.ok).toBe(true);
  });
});
