// The pages' provider names have two copies in packages with no import path between them: the canon owner here, read by
// sentences the runtime writes for a page, and the UI's table. This pin keeps them the same, entry by entry. The UI
// module is loaded by a computed path so the runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { PROVIDER_PAGE_NAMES, providerPageName } from "./provider-page-name.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "provider-display.ts");

it("names every provider as the pages do, and one neither knows by its id", async () => {
  const ui = (await import(uiModule)) as {
    PROVIDER_NAMES: Record<string, string>;
    providerDisplayName: (provider: string) => string;
  };
  expect(PROVIDER_PAGE_NAMES).toEqual(ui.PROVIDER_NAMES);
  expect(providerPageName("opencode-go")).toBe("OpenCode Go");
  expect(ui.providerDisplayName("opencode-go")).toBe("OpenCode Go");
  expect(providerPageName("synthetic")).toBe("Synthetic");
  expect(ui.providerDisplayName("synthetic")).toBe("Synthetic");
  expect(providerPageName("minimax-portal")).toBe("MiniMax Token Plan");
  expect(providerPageName("qianfan-token-plan")).toBe("Qianfan Token Plan");
  expect(providerPageName("workshop")).toBe(ui.providerDisplayName("workshop"));
});
