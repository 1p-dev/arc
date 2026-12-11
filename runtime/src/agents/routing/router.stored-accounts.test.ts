/**
 * An instance whose only provider is an Anthropic sign-in held in the
 * credential store, with no `models`, no `auth` registration in the config, no
 * providers-store row and no routing table: the shape of a prod tenant after a
 * config recovery put an older 1p.json over its own (4.0.25, 2026-11-13). The
 * store is the connection, so the natural routing names Anthropic's model for a
 * new chat, an agent and onboarding, and the platform's own voice key is not a
 * provider anyone chats on.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfiguredModelRef, resolveDefaultModelForAgent } from "../model-selection.js";
import { setProvidersDbPathForTests } from "../providers/store.js";
import { flushRouterCaches, primeRouterCatalog, resolveProviderConnectivity, resolveRoute } from "./router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

const accounts = vi.hoisted(() => ({
  profiles: {} as Record<string, { type: string; provider: string }>,
}));
const loadModelCatalog = vi.hoisted(() => vi.fn());
vi.mock("../model-catalog.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-catalog.runtime.js")>()),
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));
vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => ({ version: 1, profiles: accounts.profiles }),
}));

// One real-shaped row per provider, so the flagship pick has something to find.
const ROWS = [
  { provider: "anthropic", id: "claude-test-opus", contextWindow: 200_000, input: ["text"], recommended: true },
  { provider: "openai", id: "gpt-test-4", contextWindow: 200_000, input: ["text"], recommended: true },
];

async function freshStores(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-stored-accounts-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
  loadModelCatalog.mockReset();
  loadModelCatalog.mockResolvedValue(ROWS);
  await primeRouterCatalog({});
}

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  accounts.profiles = {};
});

describe("routing with an account only in the credential store", () => {
  it("names the sign-in's model for a new chat, an agent and onboarding, with no decision model", async () => {
    await freshStores();
    accounts.profiles = {
      "player-one-voice:platform": { type: "api_key", provider: "player-one-voice" },
      "anthropic:default": { type: "oauth", provider: "anthropic" },
    };
    expect(resolveProviderConnectivity({}).ids).toEqual(["anthropic"]);

    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.primary?.provider).toBe("anthropic");
    expect(route.primary?.model).toBe("claude-test-opus");
    expect(route.source).not.toBe("none");
    expect(resolveConfiguredModelRef({ cfg: {} })?.provider).toBe("anthropic");
    for (const agentId of ["main", "general", "coordinator"]) {
      expect(resolveDefaultModelForAgent({ cfg: {}, agentId })?.provider).toBe("anthropic");
    }
  });

  it("still routes to no model with nothing connected", async () => {
    await freshStores();
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.primary).toBeUndefined();
    expect(route.source).toBe("none");
  });

  it("treats a stale 1p.json auth.profiles row with no credential in auth-profiles.json as provider_not_connected", async () => {
    await freshStores();
    accounts.profiles = {
      "anthropic:default": { type: "oauth", provider: "anthropic" },
    };
    const cfg = {
      auth: {
        profiles: {
          "openai:oauth-stale": { provider: "openai", mode: "oauth" as const },
        },
      },
    };
    expect(resolveProviderConnectivity(cfg).ids).toEqual(["anthropic"]);

    writeRoutingTable({ default: { models: ["openai/gpt-test-4", "anthropic/claude-test-opus"] } });
    const route = resolveRoute({ cfg, context: {} });
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe("anthropic/claude-test-opus");
    expect(route.dropped).toEqual([{ ref: "openai/gpt-test-4", reason: "provider_not_connected", wasPrimary: true }]);
  });
});
