import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import { resolveAttemptThinking } from "../agents/thinking-resolution.js";
import { toModelEntry } from "../catalog/curated-models.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { ONBOARDING_KICKOFF_TYPE, ONBOARDING_SESSION_KEY } from "../platform/onboarding-constants.js";
import {
  applyOnboardingKickoffRouting,
  isOnboardingKickoffSystemEntry,
  resolveOnboardingKickoffThinkingOnce,
} from "./agent-onboarding-kickoff.js";

const loadModelCatalog = vi.fn();

vi.mock("../agents/model-catalog.runtime.js", () => ({
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));

const { _routerInternals, flushRouterCaches, primeRouterCatalog, resolveRoute } =
  await import("../agents/routing/router.js");

describe("onboarding kickoff routing and effort (T-1208)", () => {
  let tempDir = "";

  beforeEach(async () => {
    setLoggerOverride({ level: "silent" });
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-onboarding-kickoff-"));
    setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
    setProvidersDbPathForTests(path.join(tempDir, "providers.db"));
    flushRouterCaches();
    loadModelCatalog.mockReset();
    loadModelCatalog.mockResolvedValue(realCatalogue.all().map((handle) => toModelEntry(handle.row)));
    await primeRouterCatalog();
  });

  afterEach(() => {
    _routerInternals.primedCatalogForTests = null;
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
    setLoggerOverride(null);
    resetLogger();
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  it("routes the onboarding-kickoff turn via need=cheap at low/minimal effort, and returns Turn 2 to the normal route", () => {
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    const cfg = {};
    const baseContext = {
      agentId: "main",
      sessionId: ONBOARDING_SESSION_KEY,
      surface: "ui",
      messageChannel: "webchat",
    };

    // Turn 1: onboarding-kickoff gets need="cheap", attended=true -> Haiku at low effort.
    const kickoffEntry = { type: ONBOARDING_KICKOFF_TYPE };
    expect(isOnboardingKickoffSystemEntry(kickoffEntry)).toBe(true);
    const turn1Context = applyOnboardingKickoffRouting(baseContext, kickoffEntry);
    expect(turn1Context.need).toBe("cheap");
    expect(turn1Context.attended).toBe(true);

    const turn1Route = resolveRoute({ cfg, context: turn1Context });
    expect(turn1Route.source).toBe("need");
    expect(turn1Route.primary?.provider).toBe("anthropic");
    expect(turn1Route.primary?.model).toBe("claude-haiku-5-5");

    const turn1Once = resolveOnboardingKickoffThinkingOnce({
      inputSystemEntry: kickoffEntry,
      route: turn1Route,
      provider: turn1Route.primary!.provider,
      model: turn1Route.primary!.model,
    });
    const turn1Thinking = resolveAttemptThinking({
      cfg,
      provider: turn1Route.primary!.provider,
      model: turn1Route.primary!.model,
      route: turn1Route,
      agentId: "main",
      once: turn1Once,
    });
    expect(["minimal", "low"]).toContain(turn1Thinking.level);

    // Turn 2: operator reply (no inputSystemEntry) returns to the normal flagship route at that model's own default effort.
    const turn2Context = applyOnboardingKickoffRouting(baseContext, undefined);
    expect(turn2Context.need).toBeUndefined();
    expect(turn2Context.attended).toBeUndefined();

    const turn2Route = resolveRoute({ cfg, context: turn2Context });
    expect(turn2Route.source).not.toBe("need");
    expect(turn2Route.primary?.provider).toBe("anthropic");
    expect(turn2Route.primary?.model).toBe(realCatalogue.recommended("anthropic").id);

    const turn2Once = resolveOnboardingKickoffThinkingOnce({
      inputSystemEntry: undefined,
      route: turn2Route,
      provider: turn2Route.primary!.provider,
      model: turn2Route.primary!.model,
    });
    expect(turn2Once).toBeUndefined();
    const turn2Thinking = resolveAttemptThinking({
      cfg,
      provider: turn2Route.primary!.provider,
      model: turn2Route.primary!.model,
      route: turn2Route,
      agentId: "main",
      once: turn2Once,
    });
    expect(turn2Thinking.level).toBe(realCatalogue.recommended("anthropic").row.effort?.default);
  });

  it("picks the cheap OpenAI model at minimal/low effort on Turn 1 and flagship on Turn 2", () => {
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
    const cfg = {};
    const baseContext = {
      agentId: "main",
      sessionId: ONBOARDING_SESSION_KEY,
      surface: "ui",
      messageChannel: "webchat",
    };

    const turn1Route = resolveRoute({
      cfg,
      context: applyOnboardingKickoffRouting(baseContext, { type: ONBOARDING_KICKOFF_TYPE }),
    });
    expect(turn1Route.source).toBe("need");
    expect(turn1Route.primary?.provider).toBe("openai");
    expect(turn1Route.primary?.model).not.toBe(realCatalogue.recommended("openai").id);

    const turn1Thinking = resolveAttemptThinking({
      cfg,
      provider: turn1Route.primary!.provider,
      model: turn1Route.primary!.model,
      route: turn1Route,
      agentId: "main",
      once: resolveOnboardingKickoffThinkingOnce({
        inputSystemEntry: { type: ONBOARDING_KICKOFF_TYPE },
        route: turn1Route,
        provider: turn1Route.primary!.provider,
        model: turn1Route.primary!.model,
      }),
    });
    expect(["minimal", "low", "off"]).toContain(turn1Thinking.level);

    const turn2Route = resolveRoute({
      cfg,
      context: applyOnboardingKickoffRouting(baseContext, undefined),
    });
    expect(turn2Route.source).not.toBe("need");
    expect(turn2Route.primary?.provider).toBe("openai");
    expect(turn2Route.primary?.model).toBe(realCatalogue.recommended("openai").id);
  });

  it("preserves pickEffort minimal when present and falls back to low when a single-model route carries no effort", () => {
    const cfg = {};
    const kickoff = { type: ONBOARDING_KICKOFF_TYPE };

    // Preserve a route entry's minimal effort instead of raising it to low.
    expect(
      resolveOnboardingKickoffThinkingOnce({
        inputSystemEntry: kickoff,
        route: { source: "need", thinking: { "openai/gpt-6-luna": "minimal" } },
        provider: "openai",
        model: "gpt-6-luna",
      }),
    ).toBeUndefined();

    // When a single-model fallback (e.g. Opus 5.5) has no route effort, drop from high to low.
    const fallbackOnce = resolveOnboardingKickoffThinkingOnce({
      inputSystemEntry: kickoff,
      route: { source: "need" },
      provider: "anthropic",
      model: "claude-opus-5-5",
    });
    expect(fallbackOnce).toBe("low");

    const thinking = resolveAttemptThinking({
      cfg,
      provider: "anthropic",
      model: "claude-opus-5-5",
      route: { source: "need" },
      agentId: "main",
      once: fallbackOnce,
    });
    expect(thinking.level).toBe("low");
  });

  it("leaves non-kickoff system entries untouched", () => {
    const base = { agentId: "main", sessionId: ONBOARDING_SESSION_KEY, surface: "ui" };
    expect(applyOnboardingKickoffRouting(base, { type: "timer-callback" })).toBe(base);
    expect(
      resolveOnboardingKickoffThinkingOnce({
        inputSystemEntry: { type: "timer-callback" },
        route: { source: "default" },
        provider: "anthropic",
        model: "claude-opus-5-5",
      }),
    ).toBeUndefined();
  });
});
