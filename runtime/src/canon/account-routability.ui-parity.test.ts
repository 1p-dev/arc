// The kinds that read an account's place have two copies in packages with no
// import path between them: the canon's one list (routing-kinds.ts) and the
// Providers page's copy (ui/src/lib/provider-kinds.ts), which says on each
// account row what it is kept from. The UI module imports nothing and is loaded
// by a computed path so the runtime's type-check never follows it out of the
// package (TS6059).
//
// Until the Providers page draws every kind (the routing experience's lane 5),
// its copy is the kinds it knew, chat first: a subset of the canon's list, in
// the canon's order. Lane 5 replaces its copy with the whole list and this pin
// with an equality check.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ROUTING_KINDS } from "./routing-kinds.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "provider-kinds.ts");

describe("routable kinds, runtime and UI", () => {
  it("are kinds the canon knows, in the canon's order", async () => {
    const ui = (await import(uiModule)) as { ROUTABLE_KINDS: readonly string[] };
    const known = ui.ROUTABLE_KINDS.map((kind) => (ROUTING_KINDS as readonly string[]).indexOf(kind));
    expect(known.every((index) => index >= 0)).toBe(true);
    expect(known).toEqual([...known].toSorted((a, b) => a - b));
  });
});
