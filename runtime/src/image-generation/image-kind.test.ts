/**
 * Image generation's two lists (routable model lists plan, phase 5): the one
 * order for the `image_generate` tool and the runtime's walk, the ChatGPT
 * sign-in's adapter included. The real catalogue and the bundled adapters,
 * with the connections, the placement and the account store handed in.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { KindStoredLists } from "../agents/routing/kind-resolver.js";
import { curatedImageGenerationChain } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { imageGenerationKindOrder } from "./image-kind.js";

const NONE: KindStoredLists = { routable: [], notRoutable: [] };
const CFG = {} as PlayerOneConfig;

/** What a case connects: each provider's answer, the placement, the ignore and the provider order. */
function order(params: {
  connected: Record<string, boolean | string>;
  stored?: KindStoredLists;
  ignored?: string[];
  providerOrder?: string[];
  authStore?: AuthProfileStore;
}) {
  return imageGenerationKindOrder({
    cfg: CFG,
    agentDir: "/tmp/agent",
    authStore: params.authStore ?? NO_ACCOUNTS,
    sources: {
      stored: () => params.stored ?? NONE,
      providerOrder: () => params.providerOrder ?? [],
      ignored: () => new Set(params.ignored ?? []),
    },
    accessOf: (adapter) => {
      const answer = params.connected[adapter.id];
      return answer === true
        ? { ok: true }
        : { ok: false, reason: typeof answer === "string" ? answer : "not-connected" };
    },
  });
}

/** The first catalogue image row of a provider, as `provider/model`. */
const leading = (provider: string) =>
  curatedImageGenerationChain().find((ref) => ref.startsWith(`${provider}/`)) as string;

const keys = (rows: Array<{ row: { key: string } }>) => rows.map((state) => state.row.key);

const NO_ACCOUNTS = { version: 1, profiles: {} } as AuthProfileStore;

/** Keys, each with its place for making images and for chat as stored (none: never placed, so routable). */
function keyAccounts(
  keys: Record<string, { images?: "routable" | "not_routable"; chat?: "routable" | "not_routable" }>,
  extra: AuthProfileStore["profiles"] = {},
): AuthProfileStore {
  const ids = Object.keys(keys).map((provider) => [provider, `${provider}:default`] as const);
  return {
    version: 1,
    profiles: {
      ...extra,
      ...Object.fromEntries(
        ids.map(([provider, id]) => [id, { type: "api_key", provider, key: "fixture-key" }]), // secret-scan-ok: inert fixture
      ),
    },
    accountPlace: Object.fromEntries(
      ids.flatMap(([provider, id]) => (keys[provider].chat ? [[id, keys[provider].chat]] : [])),
    ),
    // A key never placed for making images has no record: one with a record but no entry gained the kind after its
    // places were stored, which holds it while it bills (canon placeOfUnstoredKind).
    accountKindPlaces: Object.fromEntries(
      ids.flatMap(([provider, id]) =>
        keys[provider].images ? [[id, { places: { "image-generation": keys[provider].images } }]] : [],
      ),
    ),
  } as unknown as AuthProfileStore;
}

/** A key placed out of making images, as the add places one beside the ChatGPT sign-in. */
const keyAccount = (provider: string) => keyAccounts({ [provider]: { images: "not_routable" } });

describe("image generation's lists", () => {
  beforeEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
  });
  afterEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("puts the ChatGPT sign-in's image row ahead of the OpenAI key's, and the other providers' after, in catalogue order", () => {
    // The sign-in cannot be called: the keys serve, and each contributes its leading row, the sign-in's still first.
    const answer = order({ connected: { "openai-codex": "not-connected", openai: true, google: true } });
    const candidates = answer.candidates.map((row) => row.key);
    expect(candidates).toEqual(expect.arrayContaining([leading("openai"), leading("google")]));
    expect(keys(answer.routable)[0]).toBe(leading("openai-codex"));
    expect(keys(answer.routable).indexOf(leading("openai-codex"))).toBeLessThan(
      keys(answer.routable).indexOf(leading("openai")),
    );
    expect(keys(answer.notRoutable)).not.toContain(leading("openai"));
  });

  it("keeps the keys placed out of making images in the lower list, and leaves a key never placed out automatic", () => {
    const connected = { "openai-codex": true, openai: true, google: true };
    const placed = order({
      connected,
      authStore: keyAccounts({ openai: { images: "not_routable" }, google: { images: "not_routable" } }),
    });
    expect(placed.candidates.map((row) => row.key)).toEqual([leading("openai-codex")]);
    expect(keys(placed.notRoutable)).toEqual(expect.arrayContaining([leading("openai"), leading("google")]));
    // The place is decided once, when the key is added: a key with no place is not kept out because a sign-in is there.
    const never = order({ connected, authStore: keyAccounts({ openai: {}, google: {} }) });
    expect(never.candidates[0]?.provider).toBe("openai-codex");
    expect(never.candidates.map((row) => row.provider)).toEqual(expect.arrayContaining(["openai", "google"]));
  });

  it("never makes an image by itself on a key that is on for chat and off for images", () => {
    const answer = order({
      connected: { openai: true, "openai-codex": "not-connected" },
      authStore: keyAccounts({ openai: { chat: "routable", images: "not_routable" } }),
    });
    expect(answer.candidates).toEqual([]);
    expect(answer.notRoutable.find((state) => state.row.key === leading("openai"))).toMatchObject({
      kept: { drop: "account_not_routable" },
      decidedBy: "account",
    });
  });

  it("follows the operator's provider order inside a tier, and what the operator placed before both", () => {
    const connected = { openai: true, google: true };
    const byOrder = order({ connected, providerOrder: ["google", "openai"] });
    expect(byOrder.candidates.map((row) => row.provider)).toEqual(["google", "openai"]);
    const placed = order({
      connected,
      providerOrder: ["google", "openai"],
      stored: { routable: [leading("openai")], notRoutable: [], allowed: [leading("openai")] },
    });
    expect(placed.candidates[0]?.key).toBe(leading("openai"));
    expect(placed.placedFirst?.key).toBe(leading("openai"));
  });

  it("passes over a provider that cannot serve, with the seam's reason, the sign-in's adapter included", () => {
    const answer = order({ connected: { "openai-codex": "switched-off", google: true } });
    expect(answer.candidates.map((row) => row.provider)).toEqual(["google"]);
    expect(answer.passedOver).toContainEqual(
      expect.objectContaining({
        drop: "provider_unavailable",
        detail: "switched-off",
        row: expect.objectContaining({ provider: "openai-codex" }),
      }),
    );
  });

  it("treats an ignored model as off, and a model in the lower list as never picked by itself", () => {
    const first = leading("google");
    const answer = order({
      connected: { google: true, openai: true },
      ignored: [first],
      stored: { routable: [], notRoutable: [leading("openai")] },
    });
    expect(answer.candidates.map((row) => row.key)).not.toContain(first);
    expect(answer.passedOver).toContainEqual(expect.objectContaining({ drop: "model_ignored" }));
    expect(answer.candidates.map((row) => row.key)).not.toContain(leading("openai"));
  });

  it("keeps an API key that a plan account also serves out of the routable list, unless the operator placed its row", () => {
    const connected = { "openai-codex": true, openai: true };
    const kept = order({ connected, authStore: keyAccount("openai") });
    expect(kept.candidates.map((row) => row.provider)).toEqual(["openai-codex"]);
    expect(kept.notRoutable.find((state) => state.row.provider === "openai")?.kept).toEqual({
      drop: "account_not_routable",
    });
    // Allowing the row is not allowing the key: the key bills and was never allowed for images, so it waits for the
    // operator's OK (Frank, 2026-11-16). Allowing the key for images puts the row first.
    const allowed = { routable: [leading("openai")], notRoutable: [], allowed: [leading("openai")] };
    const held = order({ connected, authStore: keyAccount("openai"), stored: allowed });
    expect(held.candidates.map((row) => row.provider)).toEqual(["openai-codex"]);
    expect(held.notRoutable.find((state) => state.row.key === leading("openai"))).toMatchObject({ needsOk: true });
    const placed = order({ connected, authStore: keyAccounts({ openai: { images: "routable" } }), stored: allowed });
    expect(placed.candidates.map((row) => row.key)).toEqual([leading("openai"), leading("openai-codex")]);
    // Ordering the row is not allowing it: the key stays out.
    const ordered = order({
      connected,
      authStore: keyAccount("openai"),
      stored: { routable: [leading("openai")], notRoutable: [] },
    });
    expect(ordered.candidates.map((row) => row.provider)).toEqual(["openai-codex"]);
  });

  // 2026-11-16: the xAI image model was allowed ("Use automatically") while the xAI key was never allowed for
  // making images, so it could bill without the operator's yes for that use (Frank: nothing that can bill is used
  // automatically until the operator said yes, for that use).
  it("on an install with a ChatGPT sign-in beside an xAI key never allowed for images whose model is allowed: the xAI pick waits for the operator's OK, the sign-in's row serves", () => {
    const pick = leading("xai");
    // The upgrade stored every key's place for making images while the sign-in served: out, the OpenRouter key that
    // was switched off at the phase 1 upgrade included. The xAI pick is an allowed model.
    const keysOut = {
      xai: { images: "not_routable" },
      openai: { images: "not_routable" },
      google: { images: "not_routable" },
      openrouter: { images: "not_routable" },
    } as const;
    const connected = { xai: true, "openai-codex": true, openai: true, google: true, openrouter: "switched-off" };
    const stored = { routable: [pick], notRoutable: [], allowed: [pick] };
    const answer = order({ connected, stored, authStore: keyAccounts(keysOut) });
    // A provider with no account at all (fal here) has no place to keep it out: its row stays above the line, off.
    expect(keys(answer.routable)[0]).toBe(leading("openai-codex"));
    expect(answer.candidates.map((row) => row.key)).toEqual([leading("openai-codex")]);
    expect(answer.notRoutable.find((state) => state.row.key === pick)).toMatchObject({
      decidedBy: "account",
      switch: "always",
      needsOk: true,
      kept: { drop: "account_not_routable" },
    });
    // The operator allows the xAI key for making images (the last step, the card or its Used for switch): the pick
    // they allowed is used automatically, first, as they ordered it.
    const allowed = order({ connected, stored, authStore: keyAccounts({ ...keysOut, xai: { images: "routable" } }) });
    expect(allowed.candidates.map((row) => row.key)).toEqual([pick, leading("openai-codex")]);
    expect(allowed.routable.find((state) => state.row.key === pick)).not.toHaveProperty("needsOk");
    const lower = keys(answer.notRoutable);
    for (const provider of ["google", "openai", "openrouter"]) {
      expect(lower).toContain(leading(provider));
    }
    // Off is reported before not routable, and the row still sits in the lower list.
    expect(answer.notRoutable.find((state) => state.row.key === leading("openrouter"))?.kept).toMatchObject({
      drop: "provider_unavailable",
      detail: "switched-off",
    });
    expect(answer.notRoutable.find((state) => state.row.key === leading("google"))?.kept).toEqual({
      drop: "account_not_routable",
    });
  });

  it("counts a placed row as the operator's for that model alone", () => {
    const connected = { "openai-codex": true, google: true };
    const placed = order({
      connected,
      stored: { routable: [leading("google")], notRoutable: [], allowed: [leading("google")] },
    });
    expect(keys(placed.routable)).toContain(leading("google"));
    const siblings = keys(placed.notRoutable).filter((key) => key.startsWith("google/"));
    expect(siblings.length).toBeGreaterThan(0);
    expect(siblings).not.toContain(leading("google"));
  });

  it("reads the key's place for making images alone: a key kept out of chat still makes images", () => {
    const answer = order({
      connected: { openai: true, "openai-codex": "not-connected" },
      authStore: keyAccounts({ openai: { chat: "not_routable" } }),
    });
    expect(answer.candidates.map((row) => row.provider)).toEqual(["openai"]);
  });

  it("keeps the ChatGPT sign-in's own row out when the operator moved the sign-in out of making images", () => {
    const signIn = {
      "openai-codex:me": {
        type: "oauth",
        provider: "openai-codex",
        access: "a",
        refresh: "r",
        expires: Date.now() + 3_600_000,
      },
    } as unknown as AuthProfileStore["profiles"];
    const store = keyAccounts({ google: {} }, signIn);
    store.accountKindPlaces = {
      ...store.accountKindPlaces,
      "openai-codex:me": { places: { "image-generation": "not_routable" } },
    };
    const answer = order({ connected: { "openai-codex": true, google: true }, authStore: store });
    expect(answer.candidates.map((row) => row.provider)).toEqual(["google"]);
  });

  it("reads a placed row for a model the catalogue does not list, on a provider that has an adapter, as a row", () => {
    const answer = order({
      connected: { google: true },
      stored: { routable: ["google/made-up-image-model"], notRoutable: [] },
    });
    expect(answer.candidates[0]?.key).toBe("google/made-up-image-model");
  });

  it("keeps a row written by hand that is held only by its switch, turned off or allowed", () => {
    const answer = order({
      connected: { google: true },
      stored: { routable: [], notRoutable: [], off: ["google/made-up-image-model"], allowed: ["google/another-one"] },
    });
    expect(answer.off.map((state) => state.row.key)).toEqual(["google/made-up-image-model"]);
    expect(answer.candidates.map((row) => row.key)).toContain("google/another-one");
  });
});
