import { describe, expect, it } from "vitest";
import { pageStructureFingerprint, stillShows } from "./page-change.js";

const TODOS = [
  "- main [ref=e1]:",
  '  - textbox "What needs to be done?" [active] [ref=e2]',
  "  - list [ref=e3]:",
  "    - listitem [ref=e4]: Buy milk",
].join("\n");
const fp = (snapshot: string, url = "http://todo.test/") => pageStructureFingerprint(url, snapshot);

describe("whether the page changed under a step", () => {
  it("does not count what was typed into a field, or where the focus is", () => {
    const typed = TODOS.replace(
      '  - textbox "What needs to be done?" [active] [ref=e2]',
      '  - textbox "What needs to be done?" [ref=e2]: Walk the dog',
    );
    expect(fp(typed)).toBe(fp(TODOS));
  });

  it("counts a new element, such as the to-do a submit added", () => {
    expect(fp(`${TODOS}\n    - listitem [ref=e5]: Walk the dog`)).not.toBe(fp(TODOS));
  });

  it("counts a changed address, and a changed name", () => {
    expect(fp(TODOS, "http://todo.test/#/active")).not.toBe(fp(TODOS));
    expect(fp(TODOS.replace("Buy milk", "Buy bread"))).not.toBe(fp(TODOS));
  });
});

describe("whether the page after a dismissal still shows the element a step was located to", () => {
  const at = (snapshot: string, url = "https://shop.example/lamp") => ({ snapshot, url });
  const SHOP = [
    '- heading "Desk lamp, £24" [level=1] [ref=e1]',
    '- button "Add to basket" [ref=e2]',
    '- paragraph [ref=e3]: "Basket: empty"',
    '- dialog "Join our newsletter" [ref=e4]:',
    '  - button "No thanks" [ref=e5]',
    '  - button "Close ×" [ref=e7]',
  ].join("\n");
  const AFTER = SHOP.split("\n").slice(0, 3).join("\n");

  it("does when the same ref names the same element, the banner gone around it", () => {
    expect(stillShows(at(SHOP), at(AFTER), "e2")).toBe(true);
    const focused = AFTER.replace('"Add to basket" [ref=e2]', '"Add to basket" [active] [ref=e2]');
    expect(stillShows(at(SHOP), at(focused), "e2")).toBe(true);
  });

  it("does not when the element has gone, its ref names something else now, or the press went to another page", () => {
    expect(stillShows(at(SHOP), at(AFTER.replace('- button "Add to basket" [ref=e2]\n', "")), "e2")).toBe(false);
    expect(stillShows(at(SHOP), at(AFTER.replace('button "Add to basket"', 'button "Remove"')), "e2")).toBe(false);
    expect(stillShows(at(SHOP), at(AFTER.replace("[ref=e2]", "[ref=e9]")), "e2")).toBe(false);
    expect(stillShows(at(SHOP), at(AFTER, "https://shop.example/chair"), "e2")).toBe(false);
  });

  const TWO = [
    "- listitem [ref=e1]:",
    '  - heading "Desk lamp, £24" [level=2] [ref=e2]',
    '  - button "Add to basket" [ref=e3]',
    "- listitem [ref=e4]:",
    '  - heading "Chair, £60" [level=2] [ref=e5]',
    '  - button "Add to basket" [ref=e6]',
  ].join("\n");

  it("among look-alikes, does only when the element's surroundings are unchanged too", () => {
    expect(stillShows(at(TWO), at(TWO), "e3")).toBe(true);
    // Numbered anew: e3 is now the chair's button, a look-alike on the same line.
    const renumbered = [
      "- listitem [ref=e1]:",
      '  - heading "Chair, £60" [level=2] [ref=e2]',
      '  - button "Add to basket" [ref=e3]',
      "- listitem [ref=e4]:",
      '  - heading "Desk lamp, £24" [level=2] [ref=e5]',
      '  - button "Add to basket" [ref=e6]',
    ].join("\n");
    expect(stillShows(at(TWO), at(renumbered), "e3")).toBe(false);
  });

  it("does not when the element went and a look-alike took its ref, though only one is left", () => {
    // The lamp went with the press and the chair's button was numbered anew as e3: one left, not the one chosen.
    const chairOnly = [
      "- listitem [ref=e1]:",
      '  - heading "Chair, £60" [level=2] [ref=e2]',
      '  - button "Add to basket" [ref=e3]',
    ].join("\n");
    expect(stillShows(at(TWO), at(chairOnly), "e3")).toBe(false);
  });
});
