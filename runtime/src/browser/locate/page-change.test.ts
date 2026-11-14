import { describe, expect, it } from "vitest";
import { pageStructureFingerprint } from "./page-change.js";

const TODOS = [
  "- main [ref=e1]:",
  '  - textbox "What needs to be done?" [active] [ref=e2]',
  "  - list [ref=e3]:",
  '    - listitem [ref=e4]: Buy milk',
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
