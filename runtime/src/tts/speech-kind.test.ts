import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "../agents/model-auth-markers.js";
import type { KindSources } from "../agents/routing/kind-sources.js";
import type { SpeechProviderPlugin } from "../plugins/types.js";
import {
  speechCandidates,
  speechFallbackNotice,
  speechKindOrder,
  speechProviderName,
  type SpeechBlock,
} from "./speech-kind.js";
import { resolveTtsConfig } from "./tts.js";

/**
 * Spoken replies, narration and `audio_say` choose by one list of speech
 * providers (routable model lists plan, phase 6). The rows are the registered
 * providers; the free Microsoft voice, which needs no key, is a row that comes
 * last by default.
 */

const provider = (id: string, extra: Partial<SpeechProviderPlugin> = {}): SpeechProviderPlugin =>
  ({ id, label: id.toUpperCase(), synthesize: async () => ({}), ...extra }) as unknown as SpeechProviderPlugin;

const OPENAI = provider("openai", { connection: "openai" });
const ELEVEN = provider("elevenlabs", { connection: "elevenlabs" });
const MICROSOFT = provider("microsoft", { isConfigured: ({ config }) => config.edge.enabled });
const ALL = [OPENAI, ELEVEN, MICROSOFT];

const sources = (
  over: Partial<{
    routable: string[];
    notRoutable: string[];
    allowed: string[];
    order: string[];
    ignored: string[];
  }> = {},
): KindSources => ({
  stored: () => ({ routable: over.routable ?? [], notRoutable: over.notRoutable ?? [], allowed: over.allowed ?? [] }),
  providerOrder: () => over.order ?? [],
  ignored: () => new Set(over.ignored ?? []),
});

function order(params: {
  blocked?: Record<string, SpeechBlock>;
  stored?: Parameters<typeof sources>[0];
  providers?: SpeechProviderPlugin[];
  microsoftEnabled?: boolean;
  authStore?: AuthProfileStore;
}) {
  const cfg = { messages: { tts: { edge: { enabled: params.microsoftEnabled ?? true } } } };
  const providers = params.providers ?? ALL;
  return speechKindOrder({
    cfg,
    config: resolveTtsConfig(cfg),
    providers,
    sources: sources(params.stored),
    authStore: params.authStore ?? ({ version: 1, profiles: {} } as AuthProfileStore),
    // Every provider's block by its connection, the voice that needs none by the speech settings.
    blockOf: (entry) =>
      entry.connection
        ? params.blocked?.[entry.connection]
        : (entry.isConfigured?.({ cfg, config: resolveTtsConfig(cfg) }) ?? true)
          ? undefined
          : "switched-off",
  });
}

const keys = (rows: Array<{ row: { key: string } }>) => rows.map((state) => state.row.key);

describe("the Spoken replies list's default order", () => {
  it("puts the providers that speak on a connection first and the free Microsoft voice last", () => {
    const result = order({});
    expect(keys(result.routable)).toEqual(["openai", "elevenlabs", "microsoft"]);
    expect(result.customised).toBe(false);
    expect(speechCandidates(result, ALL).map((entry) => entry.id)).toEqual(["openai", "elevenlabs", "microsoft"]);
  });

  it("follows the operator's provider order inside the connected tier, never putting the free voice ahead", () => {
    const result = speechKindOrder({
      cfg: {},
      config: resolveTtsConfig({}),
      providers: ALL,
      sources: sources({ order: ["microsoft", "elevenlabs", "openai"] }),
      blockOf: () => undefined,
    });
    expect(keys(result.routable)).toEqual(["elevenlabs", "openai", "microsoft"]);
  });

  it("speaks on the free voice alone when nothing is connected, and says why the others were passed over", () => {
    const result = order({ blocked: { openai: "not-connected", elevenlabs: "needs-api-key" } });
    expect(speechCandidates(result, ALL).map((entry) => entry.id)).toEqual(["microsoft"]);
    expect(result.passedOver.map((entry) => entry.row.key)).toEqual(["openai", "elevenlabs"]);
  });

  it("passes the free voice over when the speech settings switch it off", () => {
    const result = order({ microsoftEnabled: false });
    expect(speechCandidates(result, ALL).map((entry) => entry.id)).toEqual(["openai", "elevenlabs"]);
    expect(result.passedOver).toMatchObject([
      { row: { key: "microsoft" }, drop: "provider_unavailable", detail: "switched-off" },
    ]);
  });
});

// 2026-11-16: xAI's Grok speech joined spoken replies for agents whose own voice is xAI's; no installation's replies
// move to it, or to its bill, by themselves.
describe("xAI's Speech row", () => {
  const XAI = provider("xai", { connection: "xai" });

  it("starts below the line, connected or not, and is never a candidate by itself", () => {
    const result = order({ providers: [XAI, OPENAI, ELEVEN, MICROSOFT], stored: { order: ["xai", "openai"] } });
    expect(keys(result.notRoutable)).toContain("xai");
    expect(keys(result.routable)).not.toContain("xai");
    expect(result.candidates.map((row) => row.key)).toEqual(["openai", "elevenlabs", "microsoft"]);
  });

  it("speaks by itself once the operator moves it up", () => {
    const result = order({ providers: [XAI, OPENAI, ELEVEN, MICROSOFT], stored: { routable: ["xai", "openai"] } });
    expect(result.candidates.map((row) => row.key)[0]).toBe("xai");
  });
});

describe("the account's place for spoken replies", () => {
  it("keeps a key placed out of spoken replies in the lower list, and the free voice has no account to keep out", () => {
    const store = {
      version: 1,
      profiles: { "openai:default": { type: "api_key", provider: "openai", key: "fixture-key" } }, // secret-scan-ok: inert fixture
      accountKindPlaces: { "openai:default": { places: { "spoken-replies": "not_routable" } } },
    } as unknown as AuthProfileStore;
    const result = order({ authStore: store });
    expect(speechCandidates(result, ALL).map((entry) => entry.id)).toEqual(["elevenlabs", "microsoft"]);
    expect(result.notRoutable.find((state) => state.row.key === "openai")).toMatchObject({
      kept: { drop: "account_not_routable" },
      decidedBy: "account",
    });
  });

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use.
  it("never speaks on a key that bills and was never allowed for spoken replies, though its row is allowed", () => {
    const account = { type: "api_key", provider: "openai", key: "fixture-key" }; // secret-scan-ok: inert fixture
    const storeWith = (place: "routable" | "not_routable") =>
      ({
        version: 1,
        profiles: { "openai:default": account },
        accountKindPlaces: { "openai:default": { places: { "spoken-replies": place } } },
      }) as unknown as AuthProfileStore;
    const stored = { routable: ["openai"], allowed: ["openai"] };
    const held = order({ stored, authStore: storeWith("not_routable") });
    expect(speechCandidates(held, ALL).map((entry) => entry.id)).toEqual(["elevenlabs", "microsoft"]);
    expect(held.notRoutable.find((state) => state.row.key === "openai")).toMatchObject({
      decidedBy: "account",
      switch: "always",
      needsOk: true,
    });
    // Allowed for spoken replies (the last step, the card or its Used for switch): it speaks first, as placed.
    const allowed = order({ stored, authStore: storeWith("routable") });
    expect(speechCandidates(allowed, ALL).map((entry) => entry.id)).toEqual(["openai", "elevenlabs", "microsoft"]);
  });

  it("still speaks on a free account kept out of spoken replies when its row is allowed: it cannot bill", () => {
    // A local endpoint's stand-in key bills nothing (canon billing-phrase: Free).
    const store = {
      version: 1,
      profiles: { "openai:local": { type: "api_key", provider: "openai", key: CUSTOM_LOCAL_AUTH_MARKER } },
      accountKindPlaces: { "openai:local": { places: { "spoken-replies": "not_routable" } } },
    } as unknown as AuthProfileStore;
    const result = order({ stored: { routable: ["openai"], allowed: ["openai"] }, authStore: store });
    expect(speechCandidates(result, ALL)[0]?.id).toBe("openai");
  });
});

describe("what the operator placed", () => {
  it("makes the free voice first when it is placed first, and the connected providers its failover", () => {
    const result = order({ stored: { routable: ["microsoft"] } });
    expect(speechCandidates(result, ALL).map((entry) => entry.id)).toEqual(["microsoft", "openai", "elevenlabs"]);
    expect(result.placedFirst?.key).toBe("microsoft");
  });

  it("never picks a provider in the not routable list by itself", () => {
    const result = order({ stored: { notRoutable: ["elevenlabs"] } });
    expect(speechCandidates(result, ALL).map((entry) => entry.id)).toEqual(["openai", "microsoft"]);
  });

  it("switches a row off while its speech model is ignored", () => {
    const cfg = {};
    const model = realCatalogue.kindDefault("speech", "openai", "speech").id;
    const result = speechKindOrder({
      cfg,
      config: resolveTtsConfig(cfg),
      providers: ALL,
      sources: sources({ ignored: [`openai/${model}`] }),
      blockOf: () => undefined,
    });
    expect(speechCandidates(result, ALL).map((entry) => entry.id)).toEqual(["elevenlabs", "microsoft"]);
    expect(result.passedOver).toMatchObject([{ row: { key: "openai" }, drop: "model_ignored" }]);
  });
});

describe("saying so when a later row spoke", () => {
  const providers = ALL;

  it("says nothing when the first row spoke", () => {
    const result = order({});
    expect(speechFallbackNotice({ order: result, providers, used: "openai", failed: [] })).toBeUndefined();
  });

  it("names the provider that spoke and why each row ahead of it did not", () => {
    const result = order({ blocked: { openai: "switched-off" } });
    const notice = speechFallbackNotice({ order: result, providers, used: "elevenlabs", failed: [] });
    expect(notice).toContain("Spoken on ");
    expect(notice).toContain("OpenAI (switched off)");
    expect(notice).toContain("Spoken replies list");
  });

  it("does not count a provider nobody connected for speech and nobody placed, so one voice provider says nothing under every reply", () => {
    for (const reason of ["not-connected", "needs-api-key"] as const) {
      const result = order({ blocked: { openai: reason } });
      expect(speechFallbackNotice({ order: result, providers, used: "elevenlabs", failed: [] })).toBeUndefined();
    }
  });

  it("does count a not connected provider the operator placed first", () => {
    const result = order({ blocked: { openai: "not-connected" }, stored: { routable: ["openai"] } });
    expect(speechFallbackNotice({ order: result, providers, used: "elevenlabs", failed: [] })).toContain(
      "OpenAI (not connected)",
    );
  });

  it("says a row that was tried and failed, with what it said", () => {
    const result = order({});
    const notice = speechFallbackNotice({
      order: result,
      providers,
      used: "elevenlabs",
      failed: [{ provider: "openai", why: "OpenAI TTS failed: 429" }],
    });
    expect(notice).toContain("OpenAI TTS failed: 429");
  });

  it("names the free voice as it is called on the page", () => {
    expect(speechProviderName(OPENAI)).toBe("OpenAI");
    expect(speechProviderName(MICROSOFT)).toBe("MICROSOFT");
    expect(speechProviderName(provider("microsoft", { label: "Microsoft" }))).toBe("Microsoft");
  });
});
