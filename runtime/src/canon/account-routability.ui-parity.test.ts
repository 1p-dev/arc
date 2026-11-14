// The kinds that read an account's place have two copies in packages with no
// import path between them: the canon owner (account-routability.ts) and the
// Providers page's copy (ui/src/lib/provider-kinds.ts), which says on each
// account row what it is kept from. If a kind joins one and not the other, the
// page tells the operator an account is still picked for a kind it has been
// kept from. The UI module imports nothing and is loaded by a computed path so
// the runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ROUTABLE_KINDS } from "./account-routability.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "provider-kinds.ts");

describe("routable kinds, runtime and UI", () => {
  it("are the same kinds, in the same order", async () => {
    const ui = (await import(uiModule)) as { ROUTABLE_KINDS: readonly string[] };
    expect([...ui.ROUTABLE_KINDS]).toEqual([...ROUTABLE_KINDS]);
  });
});
