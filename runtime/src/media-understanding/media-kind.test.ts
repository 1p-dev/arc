/**
 * The two lists of image description, video description and transcription
 * (routable model lists plan, phase 5), on the real catalogue with fake
 * adapters, and the connections, placement and account store handed in.
 */
import { describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { KindStoredLists } from "../agents/routing/kind-resolver.js";
import { defaultAudioModelFor, defaultImageModelFor, defaultVideoModelFor } from "./defaults.js";
import { type MediaListKind, mediaKindOrder } from "./media-kind.js";
import { buildMediaUnderstandingRegistry } from "./provider-registry.js";
import type { MediaUnderstandingProvider } from "./types.js";

const NONE: KindStoredLists = { routable: [], notRoutable: [] };

const ADAPTERS = new Map<string, MediaUnderstandingProvider>(
  ["openai", "google", "groq", "deepgram", "moonshot", "anthropic"].map((id) => [
    id,
    {
      id,
      describeImage: async () => ({ text: "" }),
      describeVideo: async () => ({ text: "" }),
      transcribeAudio: async () => ({ text: "" }),
    } as unknown as MediaUnderstandingProvider,
  ]),
);

function order(
  kind: MediaListKind,
  params: {
    connected?: string[];
    stored?: KindStoredLists;
    ignored?: string[];
    providerOrder?: string[];
    managed?: string[];
    authStore?: AuthProfileStore;
  } = {},
) {
  const connected = new Set(params.connected ?? ["openai", "google", "groq", "deepgram", "moonshot"]);
  return mediaKindOrder(kind, {
    cfg: {},
    agentDir: "/tmp/agent",
    registry: ADAPTERS,
    managedProviders: () => params.managed ?? [],
    authStore: params.authStore ?? ({ version: 1, profiles: {} } as AuthProfileStore),
    sources: {
      stored: () => params.stored ?? NONE,
      providerOrder: () => params.providerOrder ?? [],
      ignored: () => new Set(params.ignored ?? []),
    },
    blockOf: (provider) => (connected.has(provider) ? undefined : "not-connected"),
  });
}

const providers = (rows: Array<{ provider: string }>) => rows.map((row) => row.provider);

describe("image description's list", () => {
  it("is each provider's image-description default, in the operator's provider order and then the catalogue's", () => {
    const answer = order("image-description", { connected: ["openai", "google"] });
    expect(answer.candidates.map((row) => row.key)).toEqual(
      expect.arrayContaining([`openai/${defaultImageModelFor("openai")}`, `google/${defaultImageModelFor("google")}`]),
    );
    const reversed = order("image-description", {
      connected: ["openai", "google"],
      providerOrder: ["google", "openai"],
    });
    expect(providers(reversed.candidates)[0]).toBe("google");
  });

  it("offers a provider's other rows in the lower list, and puts what the operator placed first", () => {
    const other = order("image-description", { connected: ["openai"] }).notRoutable.find(
      (state) => state.row.provider === "openai",
    );
    expect(other).toBeDefined();
    const placed = order("image-description", {
      connected: ["openai", "google"],
      stored: { routable: [other!.row.key], notRoutable: [] },
    });
    expect(placed.candidates[0]?.key).toBe(other!.row.key);
    expect(placed.placedFirst?.key).toBe(other!.row.key);
  });

  it("asks the account's place for describing images: a key placed out is kept out, and so is an allowed row on it", () => {
    const store = {
      version: 1,
      profiles: { "openai:default": { type: "api_key", provider: "openai", key: "fixture-key" } }, // secret-scan-ok: inert fixture
      accountKindPlaces: { "openai:default": { places: { "image-description": "not_routable" } } },
    } as unknown as AuthProfileStore;
    const kept = order("image-description", { connected: ["openai", "google"], authStore: store });
    expect(providers(kept.candidates)).not.toContain("openai");
    expect(kept.notRoutable.find((state) => state.row.provider === "openai")?.kept).toEqual({
      drop: "account_not_routable",
    });
    // The key bills and was never allowed for describing images: allowing its model is not that yes (Frank,
    // 2026-11-16), so the row waits for the operator's OK until the key is allowed for the kind.
    const key = `openai/${defaultImageModelFor("openai")}`;
    const allowed = { routable: [key], notRoutable: [], allowed: [key] };
    const held = order("image-description", { connected: ["openai"], authStore: store, stored: allowed });
    expect(held.candidates).toEqual([]);
    expect(held.notRoutable.find((state) => state.row.key === key)).toMatchObject({ needsOk: true });
    const placed = {
      ...store,
      accountKindPlaces: { "openai:default": { places: { "image-description": "routable" } } },
    } as unknown as AuthProfileStore;
    expect(
      order("image-description", { connected: ["openai"], authStore: placed, stored: allowed }).candidates[0]?.key,
    ).toBe(key);
  });
  it("includes openai-codex with its bundled registry and recommended model when ChatGPT sign-in is connected", () => {
    const store = {
      version: 1,
      profiles: {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          access: "fixture-access",
          refresh: "fixture-refresh",
          expires: Date.now() + 3_600_000,
        }, // secret-scan-ok: inert fixture
        "openai:default": { type: "api_key", provider: "openai", key: "fixture-key" }, // secret-scan-ok: inert fixture
      },
      accountKindPlaces: { "openai:default": { places: { "image-description": "not_routable" } } },
    } as unknown as AuthProfileStore;
    const answer = mediaKindOrder("image-description", {
      cfg: {},
      agentDir: "/tmp/agent",
      registry: buildMediaUnderstandingRegistry(),
      managedProviders: () => [],
      authStore: store,
      sources: { stored: () => NONE, providerOrder: () => [], ignored: () => new Set() },
      blockOf: (provider) => (provider === "openai-codex" || provider === "openai" ? undefined : "not-connected"),
    });
    expect(answer.candidates.map((row) => row.key)).toEqual([`openai-codex/${defaultImageModelFor("openai-codex")}`]);
    expect(answer.notRoutable.some((state) => state.row.provider === "openai-codex")).toBe(true);
    expect(answer.notRoutable.find((state) => state.row.provider === "openai")?.kept).toEqual({
      drop: "account_not_routable",
    });
  });
});

describe("image description's list, a key beside a plan account", () => {
  const profile = (provider: string, type: "api_key" | "oauth") =>
    type === "api_key"
      ? { type, provider, key: "fixture-key" } // secret-scan-ok: inert fixture
      : { type, provider, access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 3_600_000 }; // secret-scan-ok: inert fixture

  it("keeps a key placed out when it was added beside the plan, and an allowed row on it waits for the operator's OK", () => {
    const store = {
      version: 1,
      profiles: { "openai:default": profile("openai", "api_key"), "anthropic:max": profile("anthropic", "oauth") },
      accountKindPlaces: { "openai:default": { places: { "image-description": "not_routable" } } },
    } as unknown as AuthProfileStore;
    const kept = order("image-description", { connected: ["openai", "anthropic"], authStore: store });
    expect(providers(kept.candidates)).toEqual(["anthropic"]);
    expect(kept.notRoutable.find((state) => state.row.provider === "openai")?.kept).toEqual({
      drop: "account_not_routable",
    });
    const key = `openai/${defaultImageModelFor("openai")}`;
    const held = order("image-description", {
      connected: ["openai", "anthropic"],
      authStore: store,
      stored: { routable: [key], notRoutable: [], allowed: [key] },
    });
    expect(providers(held.candidates)).toEqual(["anthropic"]);
    expect(held.notRoutable.find((state) => state.row.key === key)).toMatchObject({ needsOk: true, switch: "always" });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "lifts a plan account kept out of describing images for a model the operator allowed: it cannot bill",
    () => {
      const store = {
        version: 1,
        profiles: { "anthropic:max": profile("anthropic", "oauth") },
        accountKindPlaces: { "anthropic:max": { places: { "image-description": "not_routable" } } },
      } as unknown as AuthProfileStore;
      const out = order("image-description", { connected: ["anthropic"], authStore: store });
      expect(out.candidates).toEqual([]);
      const key = out.notRoutable.find((state) => state.row.provider === "anthropic")?.row.key ?? "";
      const allowed = order("image-description", {
        connected: ["anthropic"],
        authStore: store,
        stored: { routable: [], notRoutable: [], allowed: [key] },
      });
      expect(allowed.candidates.map((row) => row.key)).toContain(key);
      expect(allowed.routable.find((state) => state.row.key === key)).toMatchObject({ decidedBy: "allowed" });
    },
  );

  it("decides nothing on the call: a key never placed out stays automatic beside a plan", () => {
    const store = {
      version: 1,
      profiles: { "openai:default": profile("openai", "api_key"), "anthropic:max": profile("anthropic", "oauth") },
    } as unknown as AuthProfileStore;
    expect(
      providers(order("image-description", { connected: ["openai", "anthropic"], authStore: store }).candidates),
    ).toEqual(expect.arrayContaining(["openai", "anthropic"]));
  });

  it("reads no other kind's place: a key kept out of chat still describes images", () => {
    const store = {
      version: 1,
      profiles: { "openai:default": profile("openai", "api_key") },
      accountPlace: { "openai:default": "not_routable" },
    } as unknown as AuthProfileStore;
    expect(providers(order("image-description", { connected: ["openai"], authStore: store }).candidates)).toEqual([
      "openai",
    ]);
  });

  it("leaves a key routable when no plan account serves it", () => {
    const store = {
      version: 1,
      profiles: { "openai:default": profile("openai", "api_key") },
    } as unknown as AuthProfileStore;
    expect(providers(order("image-description", { connected: ["openai"], authStore: store }).candidates)).toEqual([
      "openai",
    ]);
  });
});

describe("a sign-in beside a key placed out of transcription", () => {
  it("does not keep the provider automatic: only an account that serves the kind has a say", () => {
    const store = {
      version: 1,
      profiles: {
        "openai:sign-in": { type: "token", provider: "openai", token: "fixture-token" }, // secret-scan-ok: inert fixture
        "openai:default": { type: "api_key", provider: "openai", key: "fixture-key" }, // secret-scan-ok: inert fixture
      },
      accountKindPlaces: { "openai:default": { places: { transcription: "not_routable" } } },
    } as unknown as AuthProfileStore;
    expect(providers(order("transcription", { connected: ["openai", "groq"], authStore: store }).candidates)).toEqual([
      "groq",
    ]);
  });
});

describe("a key placed out of transcription or video description", () => {
  it("is in the lower list of that kind, and only that kind", () => {
    const store = {
      version: 1,
      profiles: { "openai:default": { type: "api_key", provider: "openai", key: "fixture-key" } }, // secret-scan-ok: inert fixture
      // Each kind the key serves has its place, as the add stores them: off for transcription, on for describing images.
      accountKindPlaces: {
        "openai:default": { places: { transcription: "not_routable", "image-description": "routable" } },
      },
    } as unknown as AuthProfileStore;
    const transcription = order("transcription", { connected: ["openai", "groq"], authStore: store });
    expect(providers(transcription.candidates)).toEqual(["groq"]);
    expect(
      transcription.notRoutable.some((state) => state.row.provider === "openai" && state.decidedBy === "account"),
    ).toBe(true);
    expect(providers(order("image-description", { connected: ["openai"], authStore: store }).candidates)).toEqual([
      "openai",
    ]);
  });
});

describe("video description's list", () => {
  it("has a row for each provider that describes video, in the catalogue's order, and passes over one that cannot serve", () => {
    const row = `google/${defaultVideoModelFor("google")}`;
    expect(order("video-description", { connected: ["google"] }).candidates.map((entry) => entry.key)).toEqual([row]);
    // A provider with no video default has no row: Groq transcribes and describes nothing here.
    expect(providers(order("video-description").candidates)).not.toContain("groq");
    const lost = order("video-description", { connected: ["openai"] });
    expect(lost.candidates).toEqual([]);
    expect(lost.passedOver.find((entry) => entry.row.provider === "google")).toMatchObject({
      drop: "provider_unavailable",
      detail: "not-connected",
    });
  });

  it("keeps a model the operator ignored out, and a model the operator kept in the lower list", () => {
    const google = `google/${defaultVideoModelFor("google")}`;
    expect(providers(order("video-description", { ignored: [google] }).candidates)).not.toContain("google");
    expect(
      providers(order("video-description", { stored: { routable: [], notRoutable: [google] } }).candidates),
    ).not.toContain("google");
  });
});

describe("transcription's list", () => {
  it("puts the platform's own transcriber first, then the connected providers in the operator's order", () => {
    const answer = order("transcription", {
      connected: ["openai", "groq"],
      managed: ["deepgram"],
      providerOrder: ["groq", "openai"],
    });
    expect(providers(answer.candidates).slice(0, 3)).toEqual(["deepgram", "groq", "openai"]);
    // The platform's transcriber holds no operator account, so it is never "not connected".
    expect(providers(answer.candidates)).toContain("deepgram");
  });

  it("leaves a provider with no key out of the order without removing its row, and reports why", () => {
    const answer = order("transcription", { connected: ["openai"] });
    expect(providers(answer.candidates)).toEqual(["openai"]);
    expect(
      answer.passedOver.some((entry) => entry.row.provider === "groq" && entry.drop === "provider_unavailable"),
    ).toBe(true);
  });

  it("is the provider's transcription default for each provider, the other rows offered", () => {
    const answer = order("transcription", { connected: ["openai"] });
    expect(answer.candidates[0]?.key).toBe(`openai/${defaultAudioModelFor("openai")}`);
  });

  it("serves a placed row of a provider that serves it even when the catalogue lists no such model", () => {
    const answer = order("transcription", {
      connected: ["groq"],
      stored: { routable: ["groq/a-private-model"], notRoutable: [] },
    });
    expect(answer.candidates[0]?.key).toBe("groq/a-private-model");
  });

  // A hand-written row turned off, then left out of the order by a later write, lives only in its switch: it is still
  // a row, so "Turned off" draws it with Turn back on.
  it("keeps a row written by hand that is held only by its off switch, turned off", () => {
    const answer = order("transcription", {
      connected: ["groq"],
      stored: { routable: [], notRoutable: [], off: ["groq/a-private-model"] },
    });
    expect(answer.off.map((state) => state.row.key)).toEqual(["groq/a-private-model"]);
    expect(answer.candidates.map((row) => row.key)).not.toContain("groq/a-private-model");
  });
});
