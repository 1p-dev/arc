/**
 * A kind's page and the Accounts page never disagree (Frank, 2026-11-16: Jev listed as used automatically for
 * Decisions while TypeSafe's account was not placed for Decisions). Allowing a model for a kind places the account it
 * bills for that kind too; an account already on for the kind is left as it is, and so is a fixture provider. The
 * other direction, an account switched off for a kind taking the models allowed from it along, is
 * `placeAccountForKind`'s own (account-place.ts).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RoutableKind } from "../../canon/account-routability.js";
import { placeAccountForAllowedModel } from "./account-place.js";
import { readAccountPlace } from "./routability.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "./store.js";

let dir = "";
function seed(places: Record<string, Record<string, string>>, order?: Record<string, string[]>) {
  const store = {
    version: 1,
    profiles: {
      "xai:api-key": { type: "api_key", provider: "xai", key: "fixture-a" }, // secret-scan-ok: inert fixture
      "brave:default": { type: "api_key", provider: "brave", key: "fixture-b" }, // secret-scan-ok: inert fixture
      "elevenlabs:default": { type: "api_key", provider: "elevenlabs", key: "fixture-c" }, // secret-scan-ok: inert fixture
      "elevenlabs:second": { type: "api_key", provider: "elevenlabs", key: "fixture-d" }, // secret-scan-ok: inert fixture
      "typesafe:default": { type: "api_key", provider: "typesafe", key: "fixture-e" }, // secret-scan-ok: inert fixture
    },
    accountKindPlaces: Object.fromEntries(Object.entries(places).map(([id, kinds]) => [id, { places: kinds }])),
    ...(order ? { order } : {}),
  };
  fs.writeFileSync(path.join(dir, "auth-profiles.json"), JSON.stringify(store));
  clearRuntimeAuthProfileStoreSnapshots();
}
const place = (profileId: string, kind: RoutableKind) =>
  readAccountPlace(ensureAuthProfileStore(dir, { allowKeychainPrompt: false }), profileId, kind);

const savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
beforeEach(() => {
  // Each test's store in a folder of its own, not the one store of the process.
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "allowed-model-"));
});
afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  if (savedSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("allowing a model places the account it bills for the kind", () => {
  it.each([
    { kind: "image-generation" as const, provider: "xai", profileId: "xai:api-key" },
    { kind: "web-search" as const, provider: "brave", profileId: "brave:default" },
    { kind: "judgement" as const, provider: "typesafe", profileId: "typesafe:default" },
  ])("$kind: an account not placed for it is placed", async ({ kind, provider, profileId }) => {
    seed({ [profileId]: { [kind]: "not_routable" } });
    expect(await placeAccountForAllowedModel({ provider, kind, via: "page", agentDir: dir })).toBe(profileId);
    expect(place(profileId, kind)).toBe("routable");
  });

  it("transcription: places the provider's first account in the account order, and only that one", async () => {
    seed(
      {
        "elevenlabs:default": { transcription: "not_routable" },
        "elevenlabs:second": { transcription: "not_routable" },
      },
      { elevenlabs: ["elevenlabs:second", "elevenlabs:default"] },
    );
    expect(
      await placeAccountForAllowedModel({ provider: "elevenlabs", kind: "transcription", via: "page", agentDir: dir }),
    ).toBe("elevenlabs:second");
    expect(place("elevenlabs:second", "transcription")).toBe("routable");
    expect(place("elevenlabs:default", "transcription")).toBe("not_routable");
  });

  it("writes nothing when an account of the provider is already on for the kind", async () => {
    seed({
      "elevenlabs:default": { transcription: "routable" },
      "elevenlabs:second": { transcription: "not_routable" },
    });
    expect(
      await placeAccountForAllowedModel({ provider: "elevenlabs", kind: "transcription", via: "page", agentDir: dir }),
    ).toBeUndefined();
    expect(place("elevenlabs:second", "transcription")).toBe("not_routable");
  });

  it("leaves a provider with no account, and a fixture provider, alone", async () => {
    seed({});
    expect(
      await placeAccountForAllowedModel({ provider: "openai", kind: "transcription", via: "page", agentDir: dir }),
    ).toBeUndefined();
    expect(
      await placeAccountForAllowedModel({
        provider: "player-one-test-harness",
        kind: "chat",
        via: "page",
        agentDir: dir,
      }),
    ).toBeUndefined();
  });
});
