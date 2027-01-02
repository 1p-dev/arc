/**
 * A chat whose account pool holds only accounts that are off in Arc, on an install with another account of the provider
 * outside the pool. The routing store and the pools are real; only the account store and the model call are stand-ins.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "./auth-profiles.js";
import type { ModelFallbackFailureError } from "./model-fallback-failure.js";

const accounts = vi.hoisted(() => ({ store: null as unknown }));
vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn(() => accounts.store) };
});

const { runWithModelFallback, shouldPromoteFallback } = await import("./model-fallback.js");
const { makeModelFallbackCfg, resetModelFallbackFixture } =
  await import("./test-helpers/model-fallback-config-fixture.js");
const { writeAccountPool } = await import("./routing/pools-store.js");
const { closeRoutingStore, setRoutingDbPathForTests } = await import("./routing/store.js");

const CLAUDE = { provider: "anthropic", model: "claude-sonnet-5-5" };
const OPENAI = "openai/gpt-4.1-mini";
const key = (provider: string, displayName: string) => ({
  type: "api_key",
  provider,
  key: `test-${displayName}`,
  metadata: { displayName },
});

describe("a pool whose accounts for the model are all off in Arc", () => {
  let dir = "";
  let cfg: ReturnType<typeof makeModelFallbackCfg>;

  async function walk(params: { fallbacks?: string[]; outside?: boolean } = {}) {
    const ran: string[] = [];
    try {
      const served = await runWithModelFallback({
        cfg,
        ...CLAUDE,
        agentDir: path.join(dir, "agent"),
        fallbacksOverride: params.fallbacks ?? [],
        poolId: "team",
        turnContext: { outside: params.outside === true, unattended: false },
        run: async (provider, model) => {
          ran.push(`${provider}/${model}`);
          return "answered";
        },
      });
      return { ran, served, failure: undefined };
    } catch (error) {
      return { ran, served: undefined, failure: error as ModelFallbackFailureError };
    }
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "pool-accounts-off-"));
    // It opens a routing store of its own, so the pools are written after it.
    cfg = makeModelFallbackCfg({} as never);
    accounts.store = {
      version: 1,
      profiles: {
        "anthropic:work": key("anthropic", "Work"),
        "anthropic:spare": key("anthropic", "Spare"),
        "openai:key": key("openai", "Key"),
      },
      accountPlace: { "anthropic:work": "routable", "anthropic:spare": "routable", "openai:key": "routable" },
      arcUse: { "anthropic:work": { allowed: false, by: "operator", at: "2026-01-05T08:00:00.000Z" } },
    } as unknown as AuthProfileStore;
    const strategy = { kind: "inherit" } as const;
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:spare"],
      strategy,
    });
    writeAccountPool({
      id: "team",
      name: "Team",
      isDefault: false,
      accountOrder: ["anthropic:work", "openai:key"],
      strategy,
    });
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    resetModelFallbackFixture();
    rmSync(dir, { recursive: true, force: true });
  });

  it("says the account is not used in Arc and where to turn it on, and asks no model", async () => {
    const { ran, failure } = await walk();
    expect(ran).toEqual([]);
    expect(failure?.attempts[0]).toMatchObject({ code: "not_used_in_arc" });
    expect(failure?.presentation.message).toContain("Work");
    expect(failure?.presentation.message).toContain("you chose not to use this account in Arc");
    expect(`${failure?.presentation.title} ${failure?.presentation.message}`).not.toMatch(/reconnect|credentials/i);
    // The account outside the chat's pool is not the chat's to be told of.
    expect(JSON.stringify(failure?.presentation)).not.toContain("Spare");
  });

  it("tells someone outside no account's name", async () => {
    const { failure } = await walk({ outside: true });
    expect(JSON.stringify(failure?.presentation)).not.toMatch(/Work|Spare/);
  });

  it("goes on to the pool's next model, which stays the chat's as before", async () => {
    const { ran, served } = await walk({ fallbacks: [OPENAI] });
    expect(ran).toEqual([OPENAI]);
    expect(served?.attempts[0]).toMatchObject({ reason: "auth", code: "not_used_in_arc" });
    expect(shouldPromoteFallback(served?.attempts ?? [])).toBe(true);
  });
});
