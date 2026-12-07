// The kinds Player One routes have two copies in packages with no import path
// between them: the canon's one list (routing-kinds.ts) and the UI's
// (ui/src/lib/provider-kinds.ts), which names each kind on an account's Used
// for panel and in the last step of adding it. A kind added here without the
// UI's copy would leave its row unnamed on the Accounts page. The UI module
// imports nothing and is loaded by a computed path so the runtime's type-check
// never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ACCOUNT_USE_KINDS, outsideLossWords, ROUTING_KIND_LABELS, ROUTING_KINDS } from "./routing-kinds.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "provider-kinds.ts");

type UiModule = {
  ROUTING_KINDS: readonly string[];
  ROUTING_KIND_LABELS: Record<string, string>;
  ROUTING_KIND_PAGES: Record<string, string>;
  outsideLossWords: (kinds: readonly string[]) => string | undefined;
};

describe("routing kinds, runtime and UI", () => {
  it("are the same kinds, in the canon's order, with the same words", async () => {
    const ui = (await import(/* @vite-ignore */ uiModule)) as UiModule;
    expect([...ui.ROUTING_KINDS]).toEqual([...ROUTING_KINDS]);
    expect(ui.ROUTING_KIND_LABELS).toEqual(ROUTING_KIND_LABELS);
    for (const kind of ROUTING_KINDS) {
      expect(ui.ROUTING_KIND_PAGES[kind], kind).toMatch(/^\/admin\//);
    }
  });

  it("name what an outsider loses with the same words", async () => {
    const ui = (await import(/* @vite-ignore */ uiModule)) as UiModule;
    // The UI is given account uses only (the Used for rows); the runtime folds a call's kinds into Live calls.
    for (const kinds of [[], ["web-search"], [...ACCOUNT_USE_KINDS].toReversed(), ["chat", "nope"]]) {
      expect(ui.outsideLossWords(kinds), kinds.join(",")).toBe(outsideLossWords(kinds));
    }
    expect(outsideLossWords(["realtime", "call-listening", "spoken-replies", "embedding"])).toBe(
      "spoken replies, live calls or memory search",
    );
  });
});
