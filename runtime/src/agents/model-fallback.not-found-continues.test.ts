import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import { FailoverError } from "./failover-error.js";
import type { FallbackAttempt } from "./model-fallback.types.js";

/**
 * old tracker #686: a transient Anthropic overload became a
 * total outage because the entry BELOW it answered `Not Found`.
 *
 * The walk, from a log:
 *
 *   anthropic/claude-opus-5     -> overloaded_error ("Overloaded")
 *   openai-codex/gpt-5.6-terra  -> error=Not Found rawError=Not Found
 *   [chat-lifecycle] run error
 *
 * Three separate faults ride on that one unclassified body, and all three are
 * pinned here against the REAL walk and the REAL routing store:
 *
 *  1. the Codex attempt is recorded as `unknown`, not `model_not_found`;
 *  2. because it is not `model_not_found`, `markRouteModelUnavailable` never
 *     runs -- so the missing model is never quarantined, the next turn resolves
 *     the identical dead chain, and the last-resort set (which restores only
 *     QUARANTINED rows) can never have anything to restore. The self-healing
 *     that would route around a model the account does not have never engages;
 *  3. `unknown` carries `benchesProfile: true` in the canon reason policy, so a
 *     per-model 404 is charged to the Codex ACCOUNT.
 *
 * Only the auth-profile store is doubled -- the outermost boundary. The routing
 * store is a real throwaway sqlite file, so the quarantine write and the
 * last-resort restore are observed rather than asserted about.
 */

vi.mock("./auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.js")>()),
  ensureAuthProfileStore: vi.fn(),
  everyProfileInsideProbeFloor: vi.fn(() => false),
  everyProfileUnderProviderStatedUsageWindow: vi.fn(() => false),
  formatUsageCooldownMessage: vi.fn(() => null),
  getSoonestCooldownExpiry: vi.fn(() => null),
  getSoonestProbeFloor: vi.fn(() => null),
  isProfileInCooldown: vi.fn(() => false),
  listActiveUsageCooldowns: vi.fn(() => []),
  resolveProfilesUnavailableReason: vi.fn(),
  resolveAuthProfileOrder: vi.fn(),
}));

type AuthProfilesModule = typeof import("./auth-profiles.js");
type ModelFallbackModule = typeof import("./model-fallback.js");
type RouterModule = typeof import("./routing/router.js");
type StoreModule = typeof import("./routing/store.js");
type FixtureModule = typeof import("./test-helpers/model-fallback-config-fixture.js");

const PRIMARY = { provider: "anthropic", model: "claude-opus-5" };
const CODEX = { provider: "openai-codex", model: "gpt-5.6-terra" };
const CODEX_KEY = `${CODEX.provider}/${CODEX.model}`;

/** The Anthropic overload, exactly as the journal recorded it. */
const ANTHROPIC_OVERLOAD = JSON.stringify({
  type: "error",
  error: { details: null, type: "overloaded_error", message: "Overloaded" },
});

/** The Codex refusal: the HTTP reason phrase and nothing else. */
const CODEX_NOT_FOUND = "Not Found";

let runWithModelFallback: ModelFallbackModule["runWithModelFallback"];
let resolveRoute: RouterModule["resolveRoute"];
let readUnavailableModelKeys: StoreModule["readUnavailableModelKeys"];
let makeCfg: FixtureModule["makeConnectedModelFallbackCfg"];
let resetFixture: FixtureModule["resetModelFallbackFixture"];

beforeEach(async () => {
  vi.resetModules();
  const authProfilesModule = await import("./auth-profiles.js");
  const loggerModule = await import("../logging/logger.js");
  const modelFallbackModule = await import("./model-fallback.js");
  const routerModule = await import("./routing/router.js");
  const storeModule = await import("./routing/store.js");
  const fixtureModule: FixtureModule = await import("./test-helpers/model-fallback-config-fixture.js");
  loggerModule.setLoggerOverride({ level: "silent" });
  runWithModelFallback = modelFallbackModule.runWithModelFallback;
  resolveRoute = routerModule.resolveRoute;
  readUnavailableModelKeys = storeModule.readUnavailableModelKeys;
  makeCfg = fixtureModule.makeConnectedModelFallbackCfg;
  resetFixture = fixtureModule.resetModelFallbackFixture;
  vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue({
    version: 1,
    profiles: {},
  } as AuthProfileStore);
  vi.mocked<AuthProfilesModule["resolveAuthProfileOrder"]>(
    authProfilesModule.resolveAuthProfileOrder,
  ).mockImplementation(({ provider }: { provider: string }) => [`${provider}-profile-1`]);
});

afterEach(() => {
  resetFixture?.();
});

/**
 * The customer's chain: the overloaded primary, the Codex model the account
 * does not have, and -- for the cases that need one -- a healthy tail.
 */
async function walk(params: {
  chain: string[];
  answers: Record<string, "overloaded" | "not_found" | "ok">;
  /** Reuse a seeded config, so a second walk reads the FIRST walk's routing
   * store instead of a freshly seeded one (makeCfg reseeds a throwaway db). */
  cfg?: PlayerOneConfig;
}): Promise<{ attempts: FallbackAttempt[]; served?: string; error?: unknown; tried: string[] }> {
  const cfg = params.cfg ?? makeCfg({});
  const tried: string[] = [];
  const run = vi.fn(async (provider: string, model: string) => {
    const ref = `${provider}/${model}`;
    tried.push(ref);
    const answer = params.answers[ref] ?? "ok";
    if (answer === "overloaded") {
      throw new FailoverError(ANTHROPIC_OVERLOAD, { reason: "overloaded", provider, model });
    }
    if (answer === "not_found") {
      // The provider SDK's own error: a plain Error carrying the reason phrase,
      // with no status and no structured body. This is the shape the journal
      // recorded (`error=Not Found rawError=Not Found`).
      throw new Error(CODEX_NOT_FOUND);
    }
    return `served by ${ref}`;
  });

  const [primary, ...fallbacks] = params.chain;
  const [provider = "", model = ""] = (primary ?? "").split("/");
  try {
    const result = await runWithModelFallback({
      cfg,
      provider,
      model,
      fallbacksOverride: fallbacks,
      run,
    } as Parameters<ModelFallbackModule["runWithModelFallback"]>[0]);
    return { attempts: result.attempts, served: `${result.provider}/${result.model}`, tried };
  } catch (error) {
    const attempts = (error as { attempts?: FallbackAttempt[] }).attempts ?? [];
    return { attempts, error, tried };
  }
}

describe("a chain entry the account does not have is unavailable, and the walk says so", () => {
  it("records the Codex refusal as model_not_found, not as an unreadable error", async () => {
    const { attempts, tried } = await walk({
      chain: [`${PRIMARY.provider}/${PRIMARY.model}`, CODEX_KEY, "xai/grok-4.6"],
      answers: {
        [`${PRIMARY.provider}/${PRIMARY.model}`]: "overloaded",
        [CODEX_KEY]: "not_found",
        "xai/grok-4.6": "ok",
      },
    });

    // The control: the walk really did dispatch both, in chain order.
    expect(tried).toEqual([`${PRIMARY.provider}/${PRIMARY.model}`, CODEX_KEY, "xai/grok-4.6"]);
    expect(attempts.map((attempt) => `${attempt.provider}/${attempt.model}:${attempt.reason}`)).toEqual([
      `${PRIMARY.provider}/${PRIMARY.model}:overloaded`,
      `${CODEX_KEY}:model_not_found`,
    ]);
  });

  it("quarantines the missing model, so the NEXT turn routes around it", async () => {
    await walk({
      chain: [`${PRIMARY.provider}/${PRIMARY.model}`, CODEX_KEY, "xai/grok-4.6"],
      answers: {
        [`${PRIMARY.provider}/${PRIMARY.model}`]: "overloaded",
        [CODEX_KEY]: "not_found",
        "xai/grok-4.6": "ok",
      },
    });

    // The dispatch feedback reached the routing store: without this write the
    // flag never exists, nothing is ever `dropped`, and the last-resort set
    // below has nothing to restore.
    expect([...readUnavailableModelKeys()]).toContain(CODEX_KEY);
  });

  it("reaches the last-resort quarantined set once every healthy entry is gone", async () => {
    // The customer's chain has no healthy tail at all: an overloaded primary
    // and one Codex model the account does not have. Seeded ONCE, so the second
    // resolution below reads the routing store this walk wrote.
    const chain = [`${PRIMARY.provider}/${PRIMARY.model}`, CODEX_KEY];
    const cfg = makeCfg({
      agents: { defaults: { model: { primary: chain[0], fallbacks: [chain[1]] } } },
      // Both providers connected (an auth profile each): the router keeps only
      // connected providers' rows, so the restore is about quarantine alone.
      auth: {
        profiles: {
          "anthropic:default": { provider: PRIMARY.provider, mode: "api_key" },
          "openai-codex:default": { provider: CODEX.provider, mode: "oauth" },
        },
      },
    } as Partial<PlayerOneConfig>);

    await walk({
      chain,
      cfg,
      answers: {
        [`${PRIMARY.provider}/${PRIMARY.model}`]: "overloaded",
        [CODEX_KEY]: "not_found",
      },
    });

    // Second turn: the router now drops the flagged entry from the chain AND
    // appends it back as a last resort, so the walk still has somewhere to go
    // rather than dead-ending on a chain of one.
    const route = resolveRoute({ cfg, context: {} });
    expect(route.dropped?.map((entry) => `${entry.ref}:${entry.reason}`)).toContain(`${CODEX_KEY}:flagged_unavailable`);
    expect(route.restoredQuarantined).toEqual([CODEX_KEY]);
    expect(route.fallbacks).toContain(CODEX_KEY);
  });

  it("a chain of only unavailable entries answers with one clear message", async () => {
    const { error, attempts } = await walk({
      chain: [CODEX_KEY, "openai-codex/gpt-5.6-sol"],
      answers: { [CODEX_KEY]: "not_found", "openai-codex/gpt-5.6-sol": "not_found" },
    });

    expect(attempts.every((attempt) => attempt.reason === "model_not_found")).toBe(true);
    const presentation = (error as { presentation?: { reason?: string; title?: string; message?: string } })
      .presentation;
    expect(presentation?.reason).toBe("model_not_found");
    expect(presentation?.title).toBe("The configured model is not available");
    // Not "an error we could not read", and not a silent dead-end.
    expect(presentation?.message).toContain("does not offer this model on the connected account");
  });
});
