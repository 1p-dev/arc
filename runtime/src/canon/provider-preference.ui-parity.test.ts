// The provider-preference rule has two implementations in packages with no
// import path between them: the canon owner here, read by the chat-pin move and
// the fallback walk, and the UI copy in ui/src/lib/providerPreference.ts,
// read by the model pickers' group order. If they ever rank two providers
// differently, the picker shows one account first while dispatch prefers the
// other, which is how mai spent an API key it did not mean to (2026-09-25). This
// pin runs both over the same corpus. The UI module is loaded by a computed path
// so the runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { compareServingProviders, providerOrderRank, type ServingProvider } from "./provider-preference.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "providerPreference.ts");

type UiModule = {
  providerOrderRank: (provider: string, order: readonly string[]) => number;
  compareServingProviders: (a: ServingProvider, b: ServingProvider, order: readonly string[]) => number;
};

let ui: UiModule;

const ORDERS: string[][] = [
  [],
  ["openai-codex", "anthropic", "xai", "cloud-ollama", "google", "zai", "player-one-dev-fake", "moonshot"],
  ["openai", "openai-codex"],
  [" OpenAI-Codex ", "XAI"],
  ["anthropic"],
];
const PROVIDERS: ServingProvider[] = [
  { provider: "openai", subscription: false },
  { provider: "openai-codex", subscription: true },
  { provider: "anthropic", subscription: false },
  { provider: "anthropic", subscription: true },
  { provider: "xai", subscription: false },
  { provider: "github-copilot", subscription: true },
  { provider: "Moonshot", subscription: false },
];

beforeAll(async () => {
  ui = (await import(uiModule)) as UiModule;
});

describe("provider preference, runtime and UI", () => {
  it("rank every provider identically under every order", () => {
    for (const order of ORDERS) {
      for (const { provider } of PROVIDERS) {
        expect(ui.providerOrderRank(provider, order), `${provider} in [${order.join(",")}]`).toBe(
          providerOrderRank(provider, order),
        );
      }
    }
  });

  it("compare every pair identically under every order", () => {
    for (const order of ORDERS) {
      for (const a of PROVIDERS) {
        for (const b of PROVIDERS) {
          expect(Math.sign(ui.compareServingProviders(a, b, order)), JSON.stringify([a, b, order])).toBe(
            Math.sign(compareServingProviders(a, b, order)),
          );
        }
      }
    }
  });
});
