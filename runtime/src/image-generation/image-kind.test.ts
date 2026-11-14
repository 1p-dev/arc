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
    authStore: params.authStore,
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

function keyAccount(provider: string, place?: "not_routable"): AuthProfileStore {
  return {
    version: 1,
    profiles: { [`${provider}:default`]: { type: "api_key", provider, key: "fixture-key" } }, // secret-scan-ok: inert fixture
    ...(place ? { accountPlace: { [`${provider}:default`]: place } } : {}),
  } as unknown as AuthProfileStore;
}

describe("image generation's lists", () => {
  beforeEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
  });
  afterEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("puts the ChatGPT sign-in's image row ahead of the OpenAI key's, and the other providers' after, in catalogue order", () => {
    const answer = order({ connected: { "openai-codex": true, openai: true, google: true } });
    const candidates = answer.candidates.map((row) => row.key);
    expect(candidates[0]).toBe(leading("openai-codex"));
    expect(candidates.indexOf(leading("openai-codex"))).toBeLessThan(candidates.indexOf(leading("openai")));
    // Each provider contributes its leading row; its other rows are offered, in the lower list.
    expect(candidates).toContain(leading("google"));
    expect(keys(answer.notRoutable)).not.toContain(leading("openai"));
  });

  it("follows the operator's provider order inside a tier, and what the operator placed before both", () => {
    const connected = { openai: true, google: true };
    const byOrder = order({ connected, providerOrder: ["google", "openai"] });
    expect(byOrder.candidates.map((row) => row.provider)).toEqual(["google", "openai"]);
    const placed = order({
      connected,
      providerOrder: ["google", "openai"],
      stored: { routable: [leading("openai")], notRoutable: [] },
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
    const kept = order({ connected, authStore: keyAccount("openai", "not_routable") });
    expect(kept.candidates.map((row) => row.provider)).toEqual(["openai-codex"]);
    expect(kept.notRoutable.find((state) => state.row.provider === "openai")?.kept).toEqual({
      drop: "account_not_routable",
    });
    const placed = order({
      connected,
      authStore: keyAccount("openai", "not_routable"),
      stored: { routable: [leading("openai")], notRoutable: [] },
    });
    expect(placed.candidates.map((row) => row.key)).toEqual([leading("openai"), leading("openai-codex")]);
  });

  it("leaves a key routable when no plan account serves images, whatever its stored place", () => {
    const answer = order({
      connected: { openai: true, "openai-codex": "not-connected" },
      authStore: keyAccount("openai", "not_routable"),
    });
    expect(answer.candidates.map((row) => row.provider)).toEqual(["openai"]);
  });

  it("reads a placed row for a model the catalogue does not list, on a provider that has an adapter, as a row", () => {
    const answer = order({
      connected: { google: true },
      stored: { routable: ["google/made-up-image-model"], notRoutable: [] },
    });
    expect(answer.candidates[0]?.key).toBe("google/made-up-image-model");
  });
});
