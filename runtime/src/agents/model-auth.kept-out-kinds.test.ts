/**
 * A key pick for a kind other than chat never hands Player One's own choice a key kept out of the kind (Frank,
 * 2026-11-14: "any other part of the automatic system cannot use non-routable models by its own choice"). The three
 * paths that pick this way: describing images (media-understanding/image.ts), reading PDFs (the pdf tool) and making
 * images on a ChatGPT sign-in (the Codex adapter). Real catalogue rows decide which kinds a key serves: Google's
 * describe images and read PDFs, OpenAI's make images.
 */
import { describe, expect, it } from "vitest";
import type { RoutableKind } from "../canon/account-routability.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import { AccountKeptOutError, resolveApiKeyForProvider } from "./model-auth.js";

const KINDS: Array<{ kind: Exclude<RoutableKind, "chat">; provider: string }> = [
  { kind: "image-description", provider: "google" },
  { kind: "pdf-reading", provider: "google" },
  { kind: "image-generation", provider: "openai" },
];

const KEPT_OUT_KEY = "fixture-kept-out-key"; // secret-scan-ok: inert fixture
const ROUTABLE_KEY = "fixture-routable-key"; // secret-scan-ok: inert fixture

/**
 * A provider with a key kept out of the kind and, when `routable`, a second key the kind may use by itself. The
 * stored account order is stale: written before the second key was added, it names only the kept-out one.
 */
function accounts(kind: Exclude<RoutableKind, "chat">, provider: string, routable: boolean): AuthProfileStore {
  const keptOut = `${provider}:billed`;
  return {
    version: 1,
    profiles: {
      [keptOut]: { type: "api_key", provider, key: KEPT_OUT_KEY },
      ...(routable ? { [`${provider}:auto`]: { type: "api_key", provider, key: ROUTABLE_KEY } } : {}),
    },
    order: { [provider]: [keptOut] },
    accountKindPlaces: { [keptOut]: { places: { [kind]: "not_routable" } } },
  } as AuthProfileStore;
}

describe.each(KINDS)("the key pick for $kind", ({ kind, provider }) => {
  const pick = (store: AuthProfileStore, use?: "on-purpose") =>
    resolveApiKeyForProvider({
      provider,
      store,
      routableFor: kind,
      allowProviderPlugins: false,
      ...(use ? { use } : {}),
    });

  it("takes the routable account a stale stored order leaves out, never the kept-out key the order names", async () => {
    await expect(pick(accounts(kind, provider, true))).resolves.toMatchObject({
      apiKey: ROUTABLE_KEY, // secret-scan-ok: inert fixture
      profileId: `${provider}:auto`,
    });
  });

  it("refuses a call it chose by itself when every account it could take is kept out", async () => {
    const refused = pick(accounts(kind, provider, false));
    await expect(refused).rejects.toBeInstanceOf(AccountKeptOutError);
    await expect(refused).rejects.toMatchObject({ reason: "kept-out", provider, kind });
  });

  it("never brings in an account from outside the order that the operator switched off", async () => {
    const store = accounts(kind, provider, true);
    store.operatorDisabled = { [`${provider}:auto`]: { setAt: Date.now() } };
    await expect(pick(store)).rejects.toBeInstanceOf(AccountKeptOutError);
  });

  it("still serves a call on purpose (a named or allowed model) from the kept-out key", async () => {
    await expect(pick(accounts(kind, provider, false), "on-purpose")).resolves.toMatchObject({
      apiKey: KEPT_OUT_KEY, // secret-scan-ok: inert fixture
      profileId: `${provider}:billed`,
    });
  });
});

describe("chat's key pick", () => {
  it("keeps the whole order when nothing in it is routable: its rows were judged before, and a pin must find its key", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "google:billed": { type: "api_key", provider: "google", key: KEPT_OUT_KEY } },
      accountPlace: { "google:billed": "not_routable" },
    };
    await expect(
      resolveApiKeyForProvider({ provider: "google", store, routableFor: "chat", allowProviderPlugins: false }),
    ).resolves.toMatchObject({ apiKey: KEPT_OUT_KEY });
  });
});
