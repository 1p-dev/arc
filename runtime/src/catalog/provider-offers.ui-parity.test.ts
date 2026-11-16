// What a provider offers has two copies with no import path between them: the
// kinds here, which `providers.available` and `onboard.status` send, and the
// UI's in ui/src/lib/provider-kinds.ts, which labels them on the Providers
// page. A kind the UI does not know is dropped there, so a kind added here
// without a label would vanish from every card without an error. The UI module
// is loaded by a computed path so the runtime's type-check never follows it
// out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { PROVIDER_OFFER_KINDS } from "./provider-offers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "provider-kinds.ts");

type UiModule = {
  PROVIDER_OFFER_KINDS: readonly string[];
  PROVIDER_OFFER_KIND_LABELS: Record<string, string>;
  parseProviderOfferKinds: (value: unknown) => string[];
};

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ uiModule)) as UiModule;
});

describe("the provider kinds and the UI copy agree", () => {
  it("name the same kinds in the same order", () => {
    expect([...ui.PROVIDER_OFFER_KINDS]).toEqual([...PROVIDER_OFFER_KINDS]);
  });

  it("give every kind a label", () => {
    for (const kind of PROVIDER_OFFER_KINDS) {
      expect(ui.PROVIDER_OFFER_KIND_LABELS[kind], kind).toMatch(/\S/);
    }
  });

  it("keep every kind the runtime sends when the UI parses them", () => {
    expect(ui.parseProviderOfferKinds([...PROVIDER_OFFER_KINDS])).toEqual([...PROVIDER_OFFER_KINDS]);
  });
});
