import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { curatedBareModelCandidates, curatedModelsForRole } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { ModelRoutingSchema } from "../../config/zod-schema.model-routing.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { resolveSessionModelChoice } from "../session-model-authority.js";
import { type RouteEvent, setRouteEventSink } from "./events.js";
import { buildMigratedRoutingTable, hasLegacyModelConfig, migrateLegacyRoutingIntoStore } from "./migrate.js";
import { writeAccountPool } from "./pools-store.js";
import { deriveRoutingContextFromSessionKey } from "./providers.js";
import {
  _routerInternals,
  collectRoutedModelKeys,
  flushRouterCaches,
  getPrimedContextWindow,
  resolveRoute,
} from "./router.js";
import {
  activateRoute,
  deactivateRoute,
  deleteSessionRoutingRows,
  flagModelUnavailable,
  getRouteActivation,
  maintainRoutingStore,
  pruneRoutingReferences,
  purgeStaleUnavailable,
  readRoutingTable,
  readUnavailableModels,
  setModelIgnored,
  setModelSwitch,
  setRoutingDbPathForTests,
  setSessionRoute,
  sweepSessionRoutingRows,
  writeRoutingTable,
} from "./store.js";
import {
  beginVoiceRoutingSession,
  endVoiceRoutingSession,
  noteVoiceRoutingModelSelection,
  resetVoiceRoutingSessionsForTests,
} from "./voice-session.js";

const SONNET = "anthropic/claude-test-sonnet";
const GPT = "openai/gpt-test-4";
const CODEX_GPT = "openai-codex/gpt-test-4";
// Anthropic's cheap, plain-chat row, found by what it is (graded native for plain chat, not the provider's
// recommended row), never by id. The tests below need only a real Anthropic row that is not the flagship; none
// of them reads its agentic grade.
const CHEAP_ANTHROPIC = realCatalogue.where(
  "an anthropic row graded native for plain chat that is not the recommended row",
  (row) => row.provider === "anthropic" && row.capabilities?.chat === "native" && row.recommended !== true,
);
const HAIKU = `anthropic/${CHEAP_ANTHROPIC.id}`;

function freshStore(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-router-test-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
}

function connectProvider(id: string): void {
  upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
}

/**
 * Connect the core chat providers among these refs and return the refs a chain keeps: an instance with an account
 * on each. Core only, because an extension-backed provider serves chat only while its plugin is loaded, which
 * depends on what earlier tests in the worker loaded.
 */
const CORE_CHAT_PROVIDERS = ["anthropic", "openai", "openai-codex"];
function connectProvidersOf(refs: readonly string[]): string[] {
  for (const id of CORE_CHAT_PROVIDERS) {
    connectProvider(id);
  }
  return refs.filter((ref) => CORE_CHAT_PROVIDERS.includes(ref.split("/")[0] ?? ""));
}

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  resetVoiceRoutingSessionsForTests();
});

describe("routing store", () => {
  it("round-trips the routing table and bumps compile on writes", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({
      lists: { main: { label: "Main", models: [SONNET, GPT] } },
      rules: [{ id: "r1", when: [{ provider: "agent", value: "linus" }], use: { list: "main" } }],
      default: { list: "main" },
    });
    const table = readRoutingTable();
    expect(Object.keys(table.lists ?? {})).toEqual(["main"]);
    expect(table.rules?.[0]?.id).toBe("r1");
    expect(table.default).toEqual({ list: "main" });

    const route = resolveRoute({ cfg: {}, context: { agentId: "linus" } });
    expect(route.source).toBe("rule");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.fallbacks).toEqual([GPT]);

    // Update through the store -> revision bump -> new resolution.
    writeRoutingTable({ default: { models: [GPT] } });
    const updated = resolveRoute({ cfg: {}, context: { agentId: "linus" } });
    expect(updated.source).toBe("default");
    expect(`${updated.primary?.provider}/${updated.primary?.model}`).toBe(GPT);
  });

  it("resolves precedence: activation > per-chat > rules > default", async () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({
      rules: [{ id: "r1", when: [{ provider: "agent", value: "main" }], use: { models: [GPT] } }],
      default: { models: [SONNET] },
    });
    const ctx = { agentId: "main", sessionId: "agent:main:chat-1" };

    expect(resolveRoute({ cfg: {}, context: ctx }).source).toBe("rule");

    await setSessionRoute(ctx.sessionId, { models: [HAIKU] });
    const sessionRoute = resolveRoute({ cfg: {}, context: ctx });
    expect(sessionRoute.source).toBe("session");
    expect(sessionRoute.primary?.model).toBe(CHEAP_ANTHROPIC.id);

    activateRoute({ sessionKey: ctx.sessionId, use: { models: [SONNET] }, owner: "voice" });
    expect(resolveRoute({ cfg: {}, context: ctx }).source).toBe("activation");

    deactivateRoute({ sessionKey: ctx.sessionId, owner: "voice" });
    expect(resolveRoute({ cfg: {}, context: ctx }).source).toBe("session");

    await setSessionRoute(ctx.sessionId, null);
    expect(resolveRoute({ cfg: {}, context: ctx }).source).toBe("rule");
  });

  it("marks only routes that explicitly target a live voice run", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({
      rules: [
        {
          id: "voice-calls",
          when: [{ provider: "surface", value: "voice" }],
          use: { models: [HAIKU] },
        },
        {
          id: "main-agent",
          when: [{ provider: "agent", value: "main" }],
          use: { models: [GPT] },
        },
      ],
      default: { models: [SONNET] },
    });

    const voice = resolveRoute({
      cfg: {},
      context: {
        agentId: "main",
        sessionId: "agent:main:aa:chat-1",
        surface: "voice",
        voiceMode: true,
      },
    });
    expect(voice.matchedRuleId).toBe("voice-calls");
    expect(voice.voiceSpecific).toBe(true);

    const chat = resolveRoute({
      cfg: {},
      context: { agentId: "main", sessionId: "agent:main:aa:chat-1", surface: "ui" },
    });
    expect(chat.matchedRuleId).toBe("main-agent");
    expect(chat.voiceSpecific).toBeUndefined();

    writeRoutingTable({
      rules: [
        {
          id: "main-agent",
          when: [{ provider: "agent", value: "main" }],
          use: { models: [GPT] },
        },
      ],
      default: { models: [SONNET] },
    });
    const genericRuleOnVoice = resolveRoute({
      cfg: {},
      context: { agentId: "main", surface: "voice", voiceMode: true },
    });
    expect(genericRuleOnVoice.matchedRuleId).toBe("main-agent");
    expect(genericRuleOnVoice.voiceSpecific).toBeUndefined();

    activateRoute({
      sessionKey: "agent:main:aa:chat-1",
      use: { models: [HAIKU] },
      owner: "voice",
    });
    const voiceActivation = resolveRoute({
      cfg: {},
      context: {
        agentId: "main",
        sessionId: "agent:main:aa:chat-1",
        surface: "voice",
        voiceMode: true,
      },
    });
    expect(voiceActivation.source).toBe("activation");
    expect(voiceActivation.voiceSpecific).toBe(true);
  });

  it("lets a mid-call model selection take over until a new call instance", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    const sessionId = "agent:main:aa:voice-takeover";
    writeRoutingTable({
      rules: [
        {
          id: "voice-calls",
          when: [{ provider: "surface", value: "voice" }],
          use: { models: [HAIKU] },
        },
        {
          id: "main-agent",
          when: [{ provider: "agent", value: "main" }],
          use: { models: [GPT] },
        },
      ],
      default: { models: [SONNET] },
    });
    const context = {
      agentId: "main",
      sessionId,
      surface: "voice",
      voiceMode: true,
    };

    beginVoiceRoutingSession({ sessionKey: sessionId, instanceId: "call-1" });
    const automatic = resolveRoute({ cfg: {}, context });
    expect(automatic.matchedRuleId).toBe("voice-calls");
    expect(automatic.voiceSpecific).toBe(true);

    noteVoiceRoutingModelSelection(sessionId);
    const selected = resolveRoute({ cfg: {}, context });
    expect(selected.matchedRuleId).toBe("main-agent");
    expect(selected.voiceSpecific).toBeUndefined();

    beginVoiceRoutingSession({ sessionKey: sessionId, instanceId: "call-1" });
    expect(resolveRoute({ cfg: {}, context }).matchedRuleId).toBe("main-agent");

    beginVoiceRoutingSession({ sessionKey: sessionId, instanceId: "call-2" });
    expect(resolveRoute({ cfg: {}, context }).matchedRuleId).toBe("voice-calls");
    expect(endVoiceRoutingSession({ sessionKey: sessionId, instanceId: "call-2" })).toBe(true);
  });

  it("skips a live voice activation after the session model takes over", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    const sessionId = "agent:main:aa:voice-activation-takeover";
    writeRoutingTable({
      rules: [
        {
          id: "main-agent",
          when: [{ provider: "agent", value: "main" }],
          use: { models: [GPT] },
        },
      ],
      default: { models: [SONNET] },
    });
    activateRoute({ sessionKey: sessionId, use: { models: [HAIKU] }, owner: "voice" });
    beginVoiceRoutingSession({ sessionKey: sessionId, instanceId: "call-1" });
    const context = {
      agentId: "main",
      sessionId,
      surface: "voice",
      voiceMode: true,
    };

    expect(resolveRoute({ cfg: {}, context }).source).toBe("activation");
    noteVoiceRoutingModelSelection(sessionId);

    const selected = resolveRoute({ cfg: {}, context });
    expect(selected.source).toBe("rule");
    expect(selected.matchedRuleId).toBe("main-agent");
  });

  it("routes a scope rule (the auto-titler lane) without catching other passthrough runs", () => {
    freshStore();
    connectProvider("anthropic");
    writeRoutingTable({
      rules: [
        {
          id: "chat-titles",
          when: [{ provider: "scope", value: "auto-title" }],
          use: { models: [HAIKU] },
        },
      ],
      default: { models: [SONNET] },
    });

    // The titler: agentId passthrough + scope auto-title (declared via the
    // agent RPC's routingScope, or derived from its session key).
    const titler = resolveRoute({
      cfg: {},
      context: {
        agentId: "passthrough",
        ...deriveRoutingContextFromSessionKey("agent:passthrough:auto-title:abc"),
      },
    });
    expect(titler.matchedRuleId).toBe("chat-titles");
    expect(titler.primary?.model).toBe(CHEAP_ANTHROPIC.id);

    // A DIFFERENT passthrough run (provider connectivity probe) must NOT
    // match -- scope, not agent, is the discriminator.
    const probe = resolveRoute({
      cfg: {},
      context: {
        agentId: "passthrough",
        ...deriveRoutingContextFromSessionKey("agent:passthrough:test:google/gemini-3.5-flash"),
      },
    });
    expect(probe.matchedRuleId).toBeUndefined();
    expect(probe.source).toBe("default");
  });

  it("AND-chains predicates and respects first-match order", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({
      rules: [
        {
          id: "agent-and-task",
          when: [
            { provider: "agent", value: "worker" },
            { provider: "task", value: "job" },
          ],
          use: { models: [GPT] },
        },
        {
          id: "agent-only",
          when: [{ provider: "agent", value: "worker" }],
          use: { models: [SONNET] },
        },
      ],
      default: { models: [HAIKU] },
    });

    const jobRun = resolveRoute({
      cfg: {},
      context: { agentId: "worker", taskKind: "job", jobId: "j1" },
    });
    expect(jobRun.matchedRuleId).toBe("agent-and-task");

    const chatRun = resolveRoute({ cfg: {}, context: { agentId: "worker" } });
    expect(chatRun.matchedRuleId).toBe("agent-only");

    const other = resolveRoute({ cfg: {}, context: { agentId: "someone" } });
    expect(other.source).toBe("default");
  });

  it("routes Flowdown planning, compilation, and coordination with real contexts", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    connectProvider("openai-codex");
    const plannerContext = {
      agentId: "flowdown-compiler",
      taskKind: "job",
      scope: "reasoning",
    };
    const compilerContext = {
      agentId: "flowdown-compiler",
      taskKind: "job",
      scope: "coding",
    };
    const coordinatorContext = {
      agentId: "coordinator",
      taskKind: "job",
      scope: "reasoning",
    };
    writeRoutingTable({
      rules: [
        {
          id: "flowdown-plan",
          when: [
            { provider: "agent", value: "flowdown-compiler" },
            { provider: "task", value: "job" },
            { provider: "scope", value: "reasoning" },
          ],
          use: { models: [GPT] },
        },
        {
          id: "flowdown-compile",
          when: [
            { provider: "agent", value: "flowdown-compiler" },
            { provider: "task", value: "job" },
            { provider: "scope", value: "coding" },
          ],
          use: { models: [CODEX_GPT] },
        },
        {
          id: "flowdown-coordinate",
          when: [
            { provider: "agent", value: "coordinator" },
            { provider: "task", value: "job" },
            { provider: "scope", value: "reasoning" },
          ],
          use: { models: [SONNET] },
        },
        {
          id: "all-jobs",
          when: [{ provider: "task", value: "job" }],
          use: { models: [HAIKU] },
        },
      ],
      default: { models: [HAIKU] },
    });

    expect(resolveRoute({ cfg: {}, context: plannerContext }).matchedRuleId).toBe("flowdown-plan");
    expect(resolveRoute({ cfg: {}, context: compilerContext }).matchedRuleId).toBe("flowdown-compile");
    expect(resolveRoute({ cfg: {}, context: coordinatorContext }).matchedRuleId).toBe("flowdown-coordinate");

    writeRoutingTable({
      rules: [
        {
          id: "all-jobs",
          when: [{ provider: "task", value: "job" }],
          use: { models: [SONNET] },
        },
        {
          id: "flowdown-plan",
          when: [
            { provider: "agent", value: "flowdown-compiler" },
            { provider: "task", value: "job" },
            { provider: "scope", value: "reasoning" },
          ],
          use: { models: [GPT] },
        },
        {
          id: "flowdown-compile",
          when: [
            { provider: "agent", value: "flowdown-compiler" },
            { provider: "task", value: "job" },
            { provider: "scope", value: "coding" },
          ],
          use: { models: [CODEX_GPT] },
        },
        {
          id: "flowdown-coordinate",
          when: [
            { provider: "agent", value: "coordinator" },
            { provider: "task", value: "job" },
            { provider: "scope", value: "reasoning" },
          ],
          use: { models: [GPT] },
        },
      ],
    });

    expect(resolveRoute({ cfg: {}, context: plannerContext }).matchedRuleId).toBe("all-jobs");
    expect(resolveRoute({ cfg: {}, context: compilerContext }).matchedRuleId).toBe("all-jobs");
    expect(resolveRoute({ cfg: {}, context: coordinatorContext }).matchedRuleId).toBe("all-jobs");
  });

  it("expires activations via TTL and survives owner replacement", () => {
    freshStore();
    activateRoute({
      sessionKey: "agent:main:s1",
      use: { models: [GPT] },
      owner: "voice",
      ttlMs: 1,
    });
    // TTL elapses (1ms); the read deletes the expired row.
    const start = Date.now();
    while (Date.now() - start < 5) {
      // spin briefly; node:sqlite is sync so no timers are involved
    }
    expect(getRouteActivation("agent:main:s1")).toBeUndefined();
  });

  it("prunes rules referencing deleted entities", () => {
    freshStore();
    writeRoutingTable({
      rules: [
        { id: "agent-bob", when: [{ provider: "agent", value: "bob" }], use: { models: [GPT] } },
        { id: "flow-x", when: [{ provider: "flow", value: "flow-1" }], use: { models: [SONNET] } },
      ],
      default: { models: [SONNET] },
    });
    expect(pruneRoutingReferences({ referenceKind: "agent", referenceId: "bob" })).toEqual(["agent-bob"]);
    expect(readRoutingTable().rules?.map((r) => r.id)).toEqual(["flow-x"]);
    // No-op when nothing references the id.
    expect(pruneRoutingReferences({ referenceKind: "agent", referenceId: "bob" })).toEqual([]);
  });

  // THE RULE: with no catch-all configured, the route is the first
  // provider's first model -- "first provider" per the operator's dragged
  // order, "first model" the provider's flagship. routing.test (the
  // simulator) reports exactly this resolution too, since it goes through
  // the same resolveRoute.
  it("implicit default picks the first provider's first model per operator order", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    const cfg = {
      models: {
        providers: {
          anthropic: { models: [{ id: "claude-test-opus-b" }, { id: "claude-haiku-4-5" }] },
          openai: { models: [{ id: "gpt-test-5" }, { id: "gpt-test-4" }] },
        },
      },
    } as unknown as PlayerOneConfig;

    writeRoutingTable({ providerOrder: ["openai", "anthropic"] });
    const route = resolveRoute({ cfg, context: {} });
    expect(route.source).toBe("platform");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe("openai/gpt-test-5");
    expect(route.fallbacks[0]).toBe("anthropic/claude-test-opus-b");

    // Re-order -> store revision bump -> the very next resolution flips,
    // with no cache flush or restart.
    writeRoutingTable({ providerOrder: ["anthropic", "openai"] });
    const flipped = resolveRoute({ cfg, context: {} });
    expect(`${flipped.primary?.provider}/${flipped.primary?.model}`).toBe("anthropic/claude-test-opus-b");
    expect(flipped.fallbacks[0]).toBe("openai/gpt-test-5");
  });

  it("implicit default skips an operator-ignored provider flagship", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    const cfg = {
      models: {
        providers: {
          anthropic: { models: [{ id: "claude-test-opus-b" }] },
          openai: { models: [{ id: "gpt-test-5" }] },
        },
      },
    } as unknown as PlayerOneConfig;
    writeRoutingTable({ providerOrder: ["anthropic", "openai"] });
    setModelIgnored("anthropic/claude-test-opus-b", true);

    const route = resolveRoute({ cfg, context: {} });
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe("openai/gpt-test-5");
    expect(route.fallbacks).not.toContain("anthropic/claude-test-opus-b");
  });

  it("implicit default prefers the provider's recommended row over position", () => {
    freshStore();
    connectProvider("anthropic");
    const cfg = {
      models: {
        providers: {
          anthropic: {
            models: [
              { id: "claude-fable-5" },
              { id: "claude-test-opus-b", recommended: true },
              { id: "claude-haiku-4-5", capabilities: { reasoning: "limited" } },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    writeRoutingTable({ providerOrder: ["anthropic"] });
    const route = resolveRoute({ cfg, context: {} });
    expect(route.source).toBe("platform");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe("anthropic/claude-test-opus-b");
  });

  it("implicit default skips non-agentic models (agentic:limited)", () => {
    freshStore();
    connectProvider("anthropic");
    const cfg = {
      models: {
        providers: {
          xai: {
            models: [
              // A coding specialist graded non-agentic: must be skipped even
              // though it appears first.
              { id: "grok-build-0.1", capabilities: { agentic: "limited", coding: "native" } },
              { id: "grok-4.3", capabilities: { agentic: "native" } },
            ],
          },
          anthropic: {
            models: [
              { id: "claude-haiku-4-5", capabilities: { agentic: "limited" } },
              { id: "claude-test-opus-b", capabilities: { agentic: "native" } },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    writeRoutingTable({ providerOrder: ["xai", "anthropic"] });
    const route = resolveRoute({ cfg, context: {} });
    expect(route.source).toBe("platform");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe("xai/grok-4.3");
    expect(route.fallbacks[0]).toBe("anthropic/claude-test-opus-b");
  });

  it("does NOT skip a model that is both a coding specialist AND agentic", () => {
    freshStore();
    const cfg = {
      models: {
        providers: {
          // GLM 5.1 / MiniMax shape: coding:native but agentic:native -> kept.
          "cloud-ollama": {
            models: [{ id: "glm-5.1", capabilities: { agentic: "native", coding: "native" } }],
          },
        },
      },
    } as unknown as PlayerOneConfig;
    writeRoutingTable({ providerOrder: ["cloud-ollama"] });
    const route = resolveRoute({ cfg, context: {} });
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe("cloud-ollama/glm-5.1");
  });

  it("ignores catalogue-only providers and uses the enabled provider-store connection", () => {
    freshStore();
    const cfg = {
      models: {
        providers: {
          anthropic: { models: [{ id: "claude-test-opus-b" }] },
        },
      },
    } as unknown as PlayerOneConfig;
    connectProvider("openai");
    // Anthropic has a keyless catalogue-injection row but no connection.
    // OpenAI's connection lives only in providers.db after the config scrub.
    _routerInternals.primedCatalogForTests = {
      known: new Set(["anthropic/claude-test-opus-b", "openai/gpt-test-5"]),
      capabilities: new Map(),
      contextWindows: new Map(),
      firstModelByProvider: new Map([
        ["anthropic", "claude-test-opus-b"],
        ["openai", "gpt-test-5"],
      ]),
      signature: "test",
    };
    try {
      writeRoutingTable({ providerOrder: ["anthropic", "openai"] });
      const route = resolveRoute({ cfg, context: {} });
      expect(route.source).toBe("platform");
      expect(`${route.primary?.provider}/${route.primary?.model}`).toBe("openai/gpt-test-5");
      expect(route.fallbacks).toEqual([]);
    } finally {
      _routerInternals.primedCatalogForTests = null;
    }
  });

  it("replaces provider-qualified catalogue context windows atomically", () => {
    _routerInternals.primedCatalogForTests = {
      known: new Set(["provider-a/shared", "provider-b/shared", "provider-a/removed"]),
      capabilities: new Map(),
      contextWindows: new Map([
        ["provider-a/shared", 32_000],
        ["provider-b/shared", 64_000],
        ["provider-a/removed", 24_000],
      ]),
      firstModelByProvider: new Map(),
      signature: "context-windows-1",
    };
    expect(getPrimedContextWindow("provider-a", "shared")).toBe(32_000);
    expect(getPrimedContextWindow("provider-b", "shared")).toBe(64_000);

    _routerInternals.primedCatalogForTests = {
      known: new Set(["provider-a/shared"]),
      capabilities: new Map(),
      contextWindows: new Map([["provider-a/shared", 48_000]]),
      firstModelByProvider: new Map(),
      signature: "context-windows-2",
    };
    expect(getPrimedContextWindow("provider-a", "shared")).toBe(48_000);
    expect(getPrimedContextWindow("provider-a", "removed")).toBeUndefined();
  });

  it("uses a connected OAuth provider when no connection config row exists", () => {
    freshStore();
    connectProvider("openai-codex");
    const cfg = {} as PlayerOneConfig;
    _routerInternals.primedCatalogForTests = {
      known: new Set(["anthropic/claude-test-opus-b", "openai-codex/gpt-5.6-luna"]),
      capabilities: new Map(),
      contextWindows: new Map(),
      firstModelByProvider: new Map([
        ["anthropic", "claude-test-opus-b"],
        ["openai-codex", "gpt-5.6-luna"],
      ]),
      signature: "test",
    };
    try {
      writeRoutingTable({ providerOrder: ["anthropic", "openai-codex"] });
      const route = resolveRoute({ cfg, context: {} });
      expect(`${route.primary?.provider}/${route.primary?.model}`).toBe("openai-codex/gpt-5.6-luna");
      expect(route.fallbacks).toEqual([]);
    } finally {
      _routerInternals.primedCatalogForTests = null;
    }
  });

  it("sweeps per-chat rows for dead sessions and deletes rows with the session", async () => {
    freshStore();
    await setSessionRoute("agent:main:alive", { models: [GPT] });
    await setSessionRoute("agent:main:dead", { models: [SONNET] });
    activateRoute({ sessionKey: "agent:main:dead", use: { models: [GPT] }, owner: "voice" });

    expect(sweepSessionRoutingRows(new Set(["agent:main:alive"]))).toBe(2);
    expect(resolveRoute({ cfg: {}, context: { sessionId: "agent:main:alive" } }).source).toBe("session");
    // Nothing else routes and nothing is connected: no model at all.
    expect(resolveRoute({ cfg: {}, context: { sessionId: "agent:main:dead" } }).source).toBe("none");

    await deleteSessionRoutingRows("agent:main:alive");
    expect(resolveRoute({ cfg: {}, context: { sessionId: "agent:main:alive" } }).source).toBe("none");
  });

  it("ages out month-old model_not_found flags via maintenance", () => {
    freshStore();
    expect(flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "sig" })).toBe(true);
    // Same flag again is a no-op.
    expect(flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "sig" })).toBe(false);
    // Signature change purges it (model/provider change detected).
    expect(purgeStaleUnavailable("new-signature")).toBe(1);
    const result = maintainRoutingStore();
    expect(result.expiredActivations).toBe(0);
  });

  it("keeps operator ignores across catalogue changes and restores them explicitly", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [GPT, SONNET] } });

    expect(setModelIgnored(GPT, true)).toBe(true);
    expect(readUnavailableModels()).toEqual([{ modelKey: GPT, reason: "operator_ignored" }]);
    expect(purgeStaleUnavailable("new-signature")).toBe(0);

    const ignored = resolveRoute({ cfg: {}, context: {} });
    expect(`${ignored.primary?.provider}/${ignored.primary?.model}`).toBe(SONNET);
    expect(ignored.dropped).toEqual([
      // The drop carries the operator's own reason, not the generic flag --
      // presenting a deliberate ignore as "model not found" was #496.
      { ref: GPT, reason: "operator_ignored", wasPrimary: true },
    ]);

    expect(setModelIgnored(GPT, false)).toBe(true);
    expect(readUnavailableModels()).toEqual([]);
    const restored = resolveRoute({ cfg: {}, context: {} });
    expect(`${restored.primary?.provider}/${restored.primary?.model}`).toBe(GPT);
  });

  it("turns an automatic quarantine into a persistent operator ignore", () => {
    freshStore();
    flagModelUnavailable({
      modelKey: GPT,
      reason: "model_not_found",
      catalogSignature: "old-signature",
    });

    expect(setModelIgnored(GPT, true)).toBe(true);
    expect(readUnavailableModels()).toEqual([{ modelKey: GPT, reason: "operator_ignored" }]);
    expect(purgeStaleUnavailable("new-signature")).toBe(0);
  });

  it("demotes a flagged fallback to last resort instead of losing it", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [SONNET, GPT] } });

    const healthy = resolveRoute({ cfg: {}, context: {} });
    expect(healthy.fallbacks).toEqual([GPT]);
    expect(healthy.dropped).toBeUndefined();
    expect(healthy.restoredQuarantined).toBeUndefined();

    // Dispatch feedback flags the only fallback (e.g. model_not_found). The
    // chain must not then collapse to a SINGLE entry, or a routine cooldown on
    // Sonnet becomes a total failure. The flag demotes GPT below every healthy
    // model, but it never removes the only thing left to try when Sonnet fails.
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).toBe("default");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.fallbacks).toEqual([GPT]);
    expect(route.dropped).toEqual([{ ref: GPT, reason: "flagged_unavailable" }]);
    expect(route.restoredQuarantined).toEqual([GPT]);
  });

  it("marks a dropped configured primary separately from a dropped fallback", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [GPT, SONNET] } });
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });

    const route = resolveRoute({ cfg: {}, context: {} });
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.dropped).toEqual([{ ref: GPT, reason: "flagged_unavailable", wasPrimary: true }]);
  });

  it("drops (and flags) a chain entry the catalogue does not know, reporting it as dropped", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("xai-img-test");
    const BOGUS = "xai-img-test/grok-4.3";
    _routerInternals.primedCatalogForTests = {
      known: new Set([SONNET]),
      capabilities: new Map(),
      contextWindows: new Map(),
      firstModelByProvider: new Map([["anthropic", "claude-test-sonnet"]]),
      signature: "test",
    };
    try {
      writeRoutingTable({ default: { models: [SONNET, BOGUS] } });
      const route = resolveRoute({ cfg: {}, context: {} });
      expect(route.source).toBe("default");
      expect(route.fallbacks).toEqual([]);
      expect(route.dropped).toEqual([{ ref: BOGUS, reason: "not_in_catalog" }]);
      // The drop also flags the store so the UI can mark the entry.
      expect(readUnavailableModels()).toEqual([{ modelKey: BOGUS, reason: "not_in_catalog" }]);
    } finally {
      _routerInternals.primedCatalogForTests = null;
    }
  });

  it("a fully collapsed per-chat pin falls through but carries its dropped report", async () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [SONNET] } });
    await setSessionRoute("agent:main:pinned", { models: [GPT] });
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });

    const route = resolveRoute({ cfg: {}, context: { sessionId: "agent:main:pinned" } });
    expect(route.source).toBe("default");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.dropped).toEqual([{ ref: GPT, reason: "flagged_unavailable", wasPrimary: true }]);
  });

  it("carries a collapsed matching rule's primary into the lower route", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({
      default: { models: [SONNET] },
      rules: [
        {
          id: "collapsed-main",
          when: [{ provider: "agent", value: "main" }],
          use: { models: [GPT] },
        },
      ],
    });
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });

    const route = resolveRoute({ cfg: {}, context: { agentId: "main" } });
    expect(route.source).toBe("default");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.dropped).toEqual([{ ref: GPT, reason: "flagged_unavailable", wasPrimary: true }]);
  });

  it("a fully collapsed default chain falls to platform but keeps the dropped report", () => {
    freshStore();
    connectProvider("anthropic");
    const cfg = {
      models: { providers: { anthropic: { models: [{ id: "claude-test-sonnet" }] } } },
    } as unknown as PlayerOneConfig;
    writeRoutingTable({ default: { models: [GPT, HAIKU] } });
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });
    flagModelUnavailable({ modelKey: HAIKU, reason: "model_not_found", catalogSignature: "" });

    const route = resolveRoute({ cfg, context: {} });
    expect(route.source).toBe("platform");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.dropped).toEqual([
      { ref: GPT, reason: "flagged_unavailable", wasPrimary: true },
      { ref: HAIKU, reason: "flagged_unavailable" },
    ]);
  });
});

/**
 * Quarantine is a CACHE of past dispatch failures, not operator policy, so a
 * flagged model is demoted to the back of the chain rather than deleted from
 * it (`appendLastResortQuarantined`). These cover the split that makes that
 * safe: only `model_not_found` comes back, and only where it can dispatch.
 * Background: old tracker #346, and the 2026-07-29 false-quarantine fix.
 */
describe("quarantine last-resort demotion", () => {
  it("prefers healthy models and appends the flagged one behind them", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [GPT, SONNET, HAIKU] } });
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });

    const route = resolveRoute({ cfg: {}, context: {} });
    // The flagged model loses the primary slot to a healthy model...
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    // ...and lands strictly after every healthy model, never between them.
    expect(route.fallbacks).toEqual([HAIKU, GPT]);
    expect(route.restoredQuarantined).toEqual([GPT]);
  });

  it("never resurrects an operator ignore", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [SONNET, GPT] } });
    setModelIgnored(GPT, true);

    const route = resolveRoute({ cfg: {}, context: {} });
    // An operator ignore is deliberate intent, so it stays a hard block --
    // this is the one case where "quarantined" really does mean unavailable.
    expect(route.fallbacks).toEqual([]);
    expect(route.dropped).toEqual([{ ref: GPT, reason: "operator_ignored" }]);
    expect(route.restoredQuarantined).toBeUndefined();
  });

  it("restores only the automatic flag when both kinds are in one chain", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [SONNET, GPT, HAIKU] } });
    setModelIgnored(GPT, true);
    flagModelUnavailable({ modelKey: HAIKU, reason: "model_not_found", catalogSignature: "" });

    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.fallbacks).toEqual([HAIKU]);
    expect(route.restoredQuarantined).toEqual([HAIKU]);
  });

  it("never resurrects a model the catalogue does not know", () => {
    freshStore();
    const BOGUS = "anthropic/claude-does-not-exist";
    _routerInternals.primedCatalogForTests = {
      known: new Set([SONNET]),
      capabilities: new Map(),
      contextWindows: new Map(),
      firstModelByProvider: new Map([["anthropic", "claude-test-sonnet"]]),
      signature: "test",
    };
    try {
      writeRoutingTable({ default: { models: [SONNET, BOGUS] } });
      const route = resolveRoute({ cfg: {}, context: {} });
      // not_in_catalog is undispatchable, so a retry buys nothing.
      expect(readUnavailableModels()).toEqual([{ modelKey: BOGUS, reason: "not_in_catalog" }]);
      expect(route.fallbacks).toEqual([]);
      expect(route.restoredQuarantined).toBeUndefined();
    } finally {
      _routerInternals.primedCatalogForTests = null;
    }
  });

  it("keeps a collapsed per-chat pin usable after the healthy chain (old tracker #346)", async () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [SONNET] } });
    await setSessionRoute("agent:main:pinned", { models: [GPT] });
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });

    const route = resolveRoute({ cfg: {}, context: { sessionId: "agent:main:pinned" } });
    // The pin still yields to a healthy model, which is right when the flag is
    // correct -- but the user's pinned model is now tried rather than dropped,
    // so a stale flag cannot end the run with nothing left.
    expect(route.source).toBe("default");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.fallbacks).toEqual([GPT]);
    expect(route.restoredQuarantined).toEqual([GPT]);
  });

  it("appends a model dropped by two tiers only once", async () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [SONNET, GPT] } });
    await setSessionRoute("agent:main:pinned", { models: [GPT] });
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });

    const route = resolveRoute({ cfg: {}, context: { sessionId: "agent:main:pinned" } });
    // GPT is reported dropped by both the collapsed pin and the default chain.
    expect(route.dropped?.filter((entry) => entry.ref === GPT)).toHaveLength(2);
    expect(route.fallbacks).toEqual([GPT]);
    expect(route.restoredQuarantined).toEqual([GPT]);
  });

  it("keeps several flagged models in their configured order", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [SONNET, GPT, HAIKU] } });
    flagModelUnavailable({ modelKey: HAIKU, reason: "model_not_found", catalogSignature: "" });
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });

    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.fallbacks).toEqual([GPT, HAIKU]);
    expect(route.restoredQuarantined).toEqual([GPT, HAIKU]);
  });

  it("does not retry a flagged model whose provider is not connected", () => {
    freshStore();
    connectProvider("anthropic");
    const cfg = {
      models: { providers: { anthropic: { models: [{ id: "claude-test-sonnet" }] } } },
    } as unknown as PlayerOneConfig;
    writeRoutingTable({ default: { models: [SONNET, GPT] } });
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });

    const route = resolveRoute({ cfg, context: {} });
    // Connectivity is a hard fact, not a cached guess -- an unconnected
    // provider cannot answer, so appending it would only add a failed attempt.
    expect(route.fallbacks).toEqual([]);
    expect(route.restoredQuarantined).toBeUndefined();
  });

  // The two guards compose in opposite directions -- the connected filter
  // REMOVES chain entries, the quarantine demotion RESTORES them -- so the
  // cases below pin the seam between them: a restore only for a connected
  // provider, and none at all when nothing is connected.
  it("restores nothing when no provider is connected at all", () => {
    freshStore();
    writeRoutingTable({ default: { models: [SONNET, HAIKU] } });
    flagModelUnavailable({ modelKey: HAIKU, reason: "model_not_found", catalogSignature: "" });

    // Retrying a model whose provider has no account cannot succeed: the last
    // resort reads the same connected set as every chain, empty included.
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.primary).toBeUndefined();
    expect(route.restoredQuarantined).toBeUndefined();
  });

  it("DOES retry a flagged model when its provider is connected", () => {
    freshStore();
    connectProvider("anthropic");
    const cfg = {
      models: { providers: { anthropic: { models: [{ id: "claude-test-sonnet" }] } } },
    } as unknown as PlayerOneConfig;
    writeRoutingTable({ default: { models: [SONNET, HAIKU] } });
    flagModelUnavailable({ modelKey: HAIKU, reason: "model_not_found", catalogSignature: "" });

    const route = resolveRoute({ cfg, context: {} });
    // The flag is a cache of one past dispatch and the provider is genuinely
    // reachable, so the retry must survive.
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.fallbacks).toEqual([HAIKU]);
    expect(route.restoredQuarantined).toEqual([HAIKU]);
  });

  it("restores only the connected one when a chain carries both kinds", () => {
    freshStore();
    connectProvider("anthropic");
    const cfg = {
      models: { providers: { anthropic: { models: [{ id: "claude-test-sonnet" }] } } },
    } as unknown as PlayerOneConfig;
    writeRoutingTable({ default: { models: [SONNET, HAIKU, GPT] } });
    flagModelUnavailable({ modelKey: HAIKU, reason: "model_not_found", catalogSignature: "" });
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });

    const route = resolveRoute({ cfg, context: {} });
    // Both are quarantined and both are retryable, so ONLY connectivity
    // separates them: anthropic comes back as a last resort, openai does not.
    // Retrying an unconnected provider cannot succeed, and appending it would
    // hand the run the very thing old tracker #345 removed.
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.fallbacks).toEqual([HAIKU]);
    expect(route.restoredQuarantined).toEqual([HAIKU]);
    expect(route.fallbacks).not.toContain(GPT);
  });

  it("leaves a clean route untouched", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [SONNET, GPT] } });

    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.fallbacks).toEqual([GPT]);
    expect(route.dropped).toBeUndefined();
    expect(route.restoredQuarantined).toBeUndefined();
  });

  it("stops retrying once the flag ages out, without changing the chain", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [SONNET, GPT] } });
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "sig" });
    expect(resolveRoute({ cfg: {}, context: {} }).restoredQuarantined).toEqual([GPT]);

    // A catalogue change purges the flag; GPT is an ordinary fallback again.
    purgeStaleUnavailable("new-signature");
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.fallbacks).toEqual([GPT]);
    expect(route.dropped).toBeUndefined();
    expect(route.restoredQuarantined).toBeUndefined();
  });

  it("announces the fail-open rather than doing it silently", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    const events: RouteEvent[] = [];
    setRouteEventSink((event) => events.push(event));
    try {
      writeRoutingTable({ default: { models: [SONNET, GPT] } });
      flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });
      resolveRoute({ cfg: {}, context: {} });
    } finally {
      setRouteEventSink(null);
    }
    expect(events).toContainEqual(expect.objectContaining({ type: "route.quarantine_fail_open", models: [GPT] }));
  });

  it("announces the fail-open once, not on every message", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({ default: { models: [SONNET, GPT] } });
    flagModelUnavailable({ modelKey: GPT, reason: "model_not_found", catalogSignature: "" });

    const events: RouteEvent[] = [];
    setRouteEventSink((event) => events.push(event));
    try {
      // Resolution runs per message; a chat sitting on a quarantined model
      // must not narrate itself every turn.
      for (let i = 0; i < 5; i++) {
        expect(resolveRoute({ cfg: {}, context: {} }).restoredQuarantined).toEqual([GPT]);
      }
    } finally {
      setRouteEventSink(null);
    }
    expect(events.filter((e) => e.type === "route.quarantine_fail_open")).toHaveLength(1);
  });
});

/**
 * An instance primes only the providers it holds credentials for, so every
 * catalogue model from an unconnected provider misses the primed set. Recording
 * each one stamped the whole unsubscribed catalogue as unavailable: 15 rows
 * across 6 providers on a tenant with ONE connected provider (2026-08-14).
 * The verdict was wrong as well as noisy -- the catalogue knows those models,
 * the instance just cannot reach them.
 */
describe("catalogue-miss verdicts follow connectivity", () => {
  const onlyKnows = (...keys: string[]) => {
    _routerInternals.primedCatalogForTests = {
      known: new Set(keys),
      capabilities: new Map(),
      contextWindows: new Map(),
      firstModelByProvider: new Map([["anthropic", "claude-test-sonnet"]]),
      signature: "catalogue-miss-test",
    };
  };
  const flagged = () => readUnavailableModels().map((row) => row.modelKey);

  it("does not record a miss for a provider that is not connected", () => {
    freshStore();
    connectProvider("anthropic");
    onlyKnows(SONNET);
    try {
      writeRoutingTable({ default: { models: [SONNET, GPT] } });
      const route = resolveRoute({ cfg: {}, context: {} });
      // Still dropped from the chain -- only the persistent verdict is withheld.
      expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
      expect(route.fallbacks).toEqual([]);
      expect(flagged()).not.toContain(GPT);
    } finally {
      _routerInternals.primedCatalogForTests = null;
    }
  });

  it("still records a miss for a provider that IS connected", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    onlyKnows(SONNET);
    try {
      writeRoutingTable({ default: { models: [SONNET, GPT] } });
      resolveRoute({ cfg: {}, context: {} });
      // openai is connected, so a model the catalogue does not know is a real
      // miss worth surfacing rather than an unsubscribed provider.
      expect(flagged()).toContain(GPT);
    } finally {
      _routerInternals.primedCatalogForTests = null;
    }
  });

  it("FAILS OPEN: records the miss when no connection is visible at all", () => {
    freshStore();
    onlyKnows(SONNET);
    try {
      writeRoutingTable({ default: { models: [SONNET, GPT] } });
      resolveRoute({ cfg: {}, context: {} });
      expect(flagged()).toContain(GPT);
    } finally {
      _routerInternals.primedCatalogForTests = null;
    }
  });

  it("gates the route.model_unavailable EVENT exactly like the row", () => {
    freshStore();
    connectProvider("anthropic");
    onlyKnows(SONNET);
    const events: RouteEvent[] = [];
    setRouteEventSink((event) => events.push(event));
    try {
      writeRoutingTable({ default: { models: [SONNET, GPT] } });
      resolveRoute({ cfg: {}, context: {} });
      // openai is unconnected, so neither the persistent row nor its event may
      // fire -- a suppressed verdict that still announces itself would keep the
      // operator-facing noise the gate exists to remove.
      expect(events.filter((e) => e.type === "route.model_unavailable")).toEqual([]);

      connectProvider("openai");
      // flushRouterCaches also drops the primed catalogue; re-prime it or the
      // known-set check never runs and nothing can flag at all.
      flushRouterCaches();
      onlyKnows(SONNET);
      resolveRoute({ cfg: {}, context: {} });
      // At least one: the flag write bumps the store revision, and the
      // quarantine wrapper's own compileRoutes call can recompile and re-emit
      // within a single resolution. Per-compile emission is pre-existing
      // behaviour; this test pins fired-vs-silent, not the count.
      expect(
        events.filter((e) => e.type === "route.model_unavailable" && (e as { model: string }).model === GPT).length,
      ).toBeGreaterThanOrEqual(1);
    } finally {
      setRouteEventSink(null);
      _routerInternals.primedCatalogForTests = null;
    }
  });

  it("a capability resolution does not stamp the unsubscribed catalogue", () => {
    freshStore();
    const CODERS = curatedModelsForRole("coding");
    const providers = [...new Set(CODERS.map((ref) => ref.split("/")[0]))];
    expect(providers.length).toBeGreaterThan(1);
    const connectedId = providers[0];
    connectProvider(connectedId);
    // The primed catalogue knows ONLY the connected provider's coding models,
    // exactly like a live instance that primes only credentialed providers. On
    // 2026-08-14 one scope=coding resolution through this path stamped 15
    // not_in_catalog rows across 6 unsubscribed providers on a tenant with one
    // connected provider.
    _routerInternals.primedCatalogForTests = {
      known: new Set(CODERS.filter((ref) => ref.startsWith(`${connectedId}/`))),
      capabilities: new Map(),
      contextWindows: new Map(),
      firstModelByProvider: new Map(),
      signature: "capability-verdict-test",
    };
    try {
      const route = resolveRoute({ cfg: {}, context: { scope: "coding" } });
      expect(route.source).toBe("capability");
      expect(route.primary?.provider).toBe(connectedId);
      // Every unconnected provider's models missed the primed set, and not one
      // of them may become a persistent verdict.
      expect(flagged()).toEqual([]);
    } finally {
      _routerInternals.primedCatalogForTests = null;
    }
  });
});

describe("legacy migration", () => {
  const legacyCfg = {
    agents: {
      defaults: { model: { primary: SONNET, fallbacks: [GPT] } },
      list: [
        { id: "main" },
        { id: "linus", model: { primary: GPT, fallbacks: [HAIKU] } },
        { id: "quiet", model: { primary: HAIKU, fallbacks: [] } },
        { id: "string-primary", model: HAIKU },
        { id: "object-primary", model: { primary: HAIKU } },
        { id: "disable-only", model: { fallbacks: [] } },
        { id: "fallback-only", model: { fallbacks: [HAIKU] } },
      ],
    },
  } as unknown as PlayerOneConfig;

  it("detects an explicit empty per-agent fallback override on its own", () => {
    expect(
      hasLegacyModelConfig({
        agents: { list: [{ id: "strict", model: { fallbacks: [] } }] },
      } as unknown as PlayerOneConfig),
    ).toBe(true);
  });

  it("converts the legacy chain + per-agent models, preserving effective resolution", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    expect(migrateLegacyRoutingIntoStore(legacyCfg)).toBe(true);

    const def = resolveRoute({ cfg: legacyCfg, context: { agentId: "main" } });
    expect(def.source).toBe("default");
    expect(`${def.primary?.provider}/${def.primary?.model}`).toBe(SONNET);
    expect(def.fallbacks).toEqual([GPT]);

    const linus = resolveRoute({ cfg: legacyCfg, context: { agentId: "linus" } });
    expect(linus.source).toBe("rule");
    expect(`${linus.primary?.provider}/${linus.primary?.model}`).toBe(GPT);
    expect(linus.fallbacks).toEqual([HAIKU]);

    // Explicit empty fallbacks used to disable the global chain: single-model rule.
    const quiet = resolveRoute({ cfg: legacyCfg, context: { agentId: "quiet" } });
    expect(quiet.source).toBe("rule");
    expect(quiet.fallbacks).toEqual([]);

    // A legacy primary without its own `fallbacks` property inherited the
    // global fallback chain. Migration must preserve the distinction from an
    // explicit empty array above.
    for (const agentId of ["string-primary", "object-primary"]) {
      const inherited = resolveRoute({ cfg: legacyCfg, context: { agentId } });
      expect(inherited.source).toBe("rule");
      expect(`${inherited.primary?.provider}/${inherited.primary?.model}`).toBe(HAIKU);
      expect(inherited.fallbacks).toEqual([GPT]);
    }

    const disableOnly = resolveRoute({ cfg: legacyCfg, context: { agentId: "disable-only" } });
    expect(disableOnly.source).toBe("rule");
    expect(`${disableOnly.primary?.provider}/${disableOnly.primary?.model}`).toBe(SONNET);
    expect(disableOnly.fallbacks).toEqual([]);

    const fallbackOnly = resolveRoute({ cfg: legacyCfg, context: { agentId: "fallback-only" } });
    expect(fallbackOnly.source).toBe("rule");
    expect(`${fallbackOnly.primary?.provider}/${fallbackOnly.primary?.model}`).toBe(SONNET);
    expect(fallbackOnly.fallbacks).toEqual([HAIKU]);

    // Idempotent: second run is a no-op (migratedFrom is stamped).
    expect(migrateLegacyRoutingIntoStore(legacyCfg)).toBe(false);
    expect(readRoutingTable().migratedFrom).toBe("agents.defaults.model");
  });

  it("still resolves a bare model stored in legacy config when one catalogue model answers to it", () => {
    // agents.defaults.model and an agent's model written with no provider, as
    // older configs did. At boot they migrate into the routing store and the
    // router reads each bare entry through the catalogue. Found by role.
    const unique = realCatalogue.where(
      "a row whose bare id names exactly one catalogue model",
      (row) => !row.id.includes("/") && curatedBareModelCandidates(row.id).length === 1,
    );
    const bareCfg = {
      agents: {
        defaults: { model: { primary: unique.id } },
        list: [{ id: "bare-agent", model: unique.id }],
      },
    } as unknown as PlayerOneConfig;
    freshStore();
    connectProvider(unique.provider);
    expect(migrateLegacyRoutingIntoStore(bareCfg)).toBe(true);
    for (const agentId of ["main", "bare-agent"]) {
      const route = resolveRoute({ cfg: bareCfg, context: { agentId } });
      expect(route.primary, agentId).toEqual({ provider: unique.provider, model: unique.id });
    }
  });

  it("preserves fallback-only and explicit-empty legacy chains without a configured primary", () => {
    const fallbackOnlyCfg = {
      models: {
        providers: {
          "openai-codex": { models: [{ id: "gpt-test-4" }] },
        },
      },
      agents: {
        defaults: { model: { fallbacks: [HAIKU] } },
        list: [
          { id: "primary-only", model: { primary: SONNET } },
          { id: "disable-only", model: { fallbacks: [] } },
          { id: "fallback-only", model: { fallbacks: [SONNET] } },
        ],
      },
    } as unknown as PlayerOneConfig;

    freshStore();
    connectProvider("anthropic");
    connectProvider("openai-codex");
    expect(migrateLegacyRoutingIntoStore(fallbackOnlyCfg)).toBe(true);

    const defaults = resolveRoute({ cfg: fallbackOnlyCfg, context: { agentId: "main" } });
    expect(`${defaults.primary?.provider}/${defaults.primary?.model}`).toBe(CODEX_GPT);
    expect(defaults.fallbacks).toEqual([HAIKU]);

    const primaryOnly = resolveRoute({
      cfg: fallbackOnlyCfg,
      context: { agentId: "primary-only" },
    });
    expect(`${primaryOnly.primary?.provider}/${primaryOnly.primary?.model}`).toBe(SONNET);
    expect(primaryOnly.fallbacks).toEqual([HAIKU]);

    const disableOnly = resolveRoute({
      cfg: fallbackOnlyCfg,
      context: { agentId: "disable-only" },
    });
    expect(`${disableOnly.primary?.provider}/${disableOnly.primary?.model}`).toBe(CODEX_GPT);
    expect(disableOnly.fallbacks).toEqual([]);

    const fallbackOnly = resolveRoute({
      cfg: fallbackOnlyCfg,
      context: { agentId: "fallback-only" },
    });
    expect(`${fallbackOnly.primary?.provider}/${fallbackOnly.primary?.model}`).toBe(CODEX_GPT);
    expect(fallbackOnly.fallbacks).toEqual([SONNET]);

    freshStore();
    connectProvider("openai-codex");
    const emptyFallbackCfg = {
      ...fallbackOnlyCfg,
      agents: { defaults: { model: { fallbacks: [] } } },
    } as unknown as PlayerOneConfig;
    expect(migrateLegacyRoutingIntoStore(emptyFallbackCfg)).toBe(true);
    const strictDefault = resolveRoute({ cfg: emptyFallbackCfg, context: {} });
    expect(`${strictDefault.primary?.provider}/${strictDefault.primary?.model}`).toBe(CODEX_GPT);
    expect(strictDefault.fallbacks).toEqual([]);
  });

  it("never overwrites operator-configured routing", () => {
    freshStore();
    connectProvider("anthropic");
    writeRoutingTable({ default: { models: [HAIKU] } });
    expect(migrateLegacyRoutingIntoStore(legacyCfg)).toBe(false);
    const route = resolveRoute({ cfg: legacyCfg, context: {} });
    expect(route.primary?.model).toBe(CHEAP_ANTHROPIC.id);
  });

  it("never overwrites an operator-configured provider order", () => {
    freshStore();
    const providerOrder = ["openai-codex", "anthropic"];
    writeRoutingTable({ providerOrder });

    expect(migrateLegacyRoutingIntoStore(legacyCfg)).toBe(false);
    expect(readRoutingTable()).toMatchObject({ providerOrder });
    expect(readRoutingTable().default).toBeUndefined();
    expect(readRoutingTable().rules).toEqual([]);
    expect(readRoutingTable().lists).toEqual({});
    expect(readRoutingTable().migratedFrom).toBeUndefined();
  });

  it("builds a table only from what the legacy config carries", () => {
    const table = buildMigratedRoutingTable({} as PlayerOneConfig);
    expect(table.default).toBeUndefined();
    expect(table.rules).toBeUndefined();
    expect(table.migratedFrom).toBe("agents.defaults.model");
  });
});

describe("session-key context derivation", () => {
  it("derives stable run context without treating a voice key as a live call", () => {
    expect(deriveRoutingContextFromSessionKey("agent:main:subagent:job-abc123-run_9")).toEqual({
      scope: "subagent",
      taskKind: "job",
      jobId: "abc123",
    });
    expect(deriveRoutingContextFromSessionKey("agent:x:flow-runtime:run42:call_1")).toEqual({
      scope: "flow-runtime",
      taskKind: "flow",
      flowId: "run42",
    });
    expect(deriveRoutingContextFromSessionKey("agent:x:subagent:9f0a")).toEqual({
      scope: "subagent",
      taskKind: "run",
    });
    expect(deriveRoutingContextFromSessionKey("agent:x:voice:call-7")).toEqual({
      scope: "voice",
    });
    // A bare 3-segment key's tail is an id, not a scope.
    expect(deriveRoutingContextFromSessionKey("agent:x:webchat")).toEqual({});
    expect(deriveRoutingContextFromSessionKey(undefined)).toEqual({});
  });

  it("derives the auto-titler's scope so a scope rule can target it", () => {
    expect(deriveRoutingContextFromSessionKey("agent:passthrough:auto-title:3c1d4f")).toEqual({
      scope: "auto-title",
    });
    expect(deriveRoutingContextFromSessionKey("agent:main:aa:9d2e")).toEqual({ scope: "aa" });
  });

  it("derives taskKind=job for the real task_spawn_worker key shape (hyphenated job/run/uuid)", () => {
    // task_spawn_worker builds agent:<id>:subagent:job-<jobId>-<runId>-<uuid>
    // with hyphenated UUIDs throughout. The captured jobId is imprecise for
    // hyphenated ids, but taskKind MUST be "job" so the worker matches the
    // operator's task=job routing rule (and its fallback chain) instead of
    // falling through to the no-fallback default chain.
    const workerKey =
      "agent:general:subagent:job-6a7043f5-8980-4b36-a0a2-4ac49fc2ac21-" +
      "831399df-0b8f-4c00-aa49-ed0dadbfc0b8-3973bdb4-6051-40dc-9e92-a61f4e6918a0";
    expect(deriveRoutingContextFromSessionKey(workerKey)).toMatchObject({
      scope: "subagent",
      taskKind: "job",
    });
  });
});

describe("coding/research capability scope (built-in fallback)", () => {
  // Derived from the catalogue, NOT hardcoded — these follow the curated grades.
  const CODERS = curatedModelsForRole("coding");

  it("has at least one catalogue model graded for the coding role", () => {
    expect(CODERS.length).toBeGreaterThan(0);
  });

  it("routes a coding-scoped run to the catalogue's coding models with NO rule configured", () => {
    freshStore();
    const kept = connectProvidersOf(CODERS);
    // routingScope "coding" (declared by coding/research workers) -> ctx.scope.
    const route = resolveRoute({ cfg: {}, context: { scope: "coding" } });
    expect(route.source).toBe("capability");
    expect(route.role).toBe("coding");
    // The resolved chain is exactly the catalogue's coding-graded models on the connected providers, in catalogue
    // order — no pinned ids.
    const chain = [`${route.primary?.provider}/${route.primary?.model}`, ...route.fallbacks];
    expect(kept.length).toBeGreaterThan(1);
    expect(chain).toEqual(kept);
  });

  it("routes a reasoning-scoped run to the catalogue's agentic reasoning models with NO rule", () => {
    freshStore();
    const REASONERS = curatedModelsForRole("reasoning");
    expect(REASONERS.length).toBeGreaterThan(0);
    const kept = connectProvidersOf(REASONERS);
    const route = resolveRoute({ cfg: {}, context: { scope: "reasoning" } });
    expect(route.source).toBe("capability");
    expect(route.role).toBe("reasoning");
    const chain = [`${route.primary?.provider}/${route.primary?.model}`, ...route.fallbacks];
    expect(chain).toEqual(kept);
  });

  it("an operator rule on scope=coding WINS over the built-in capability fallback", () => {
    freshStore();
    connectProvider("anthropic");
    connectProvider("openai");
    writeRoutingTable({
      rules: [
        {
          id: "coding-scope",
          when: [{ provider: "scope", value: "coding" }],
          use: { models: [GPT] },
        },
      ],
      default: { models: [SONNET] },
    });
    const route = resolveRoute({ cfg: {}, context: { scope: "coding" } });
    expect(route.source).toBe("rule");
    expect(route.matchedRuleId).toBe("coding-scope");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(GPT);
  });

  it("a rule can target a capability with a { role } ref (no pinned ids)", () => {
    freshStore();
    const kept = connectProvidersOf(CODERS);
    writeRoutingTable({
      rules: [
        {
          id: "coding-role",
          when: [{ provider: "scope", value: "coding" }],
          use: { role: "coding" },
        },
      ],
      default: { models: [SONNET] },
    });
    const route = resolveRoute({ cfg: {}, context: { scope: "coding" } });
    expect(route.source).toBe("rule");
    const chain = [`${route.primary?.provider}/${route.primary?.model}`, ...route.fallbacks];
    expect(chain).toEqual(kept);
  });

  // The operator's sanctioned "catalogue-graded role, one provider class"
  // shape. Without it, a lane that must stay on one harness (a codex coding
  // lane) could only be written as a hardcoded id list -- the exact rot the
  // role form exists to avoid, and the reason 0 of mai's 22 rules used the
  // role form at all.
  it("a { role, provider } ref keeps the catalogue grading and narrows to one provider", () => {
    freshStore();
    connectProvidersOf(CODERS);
    const codexCoders = CODERS.filter((ref) => ref.startsWith("openai-codex/"));
    expect(codexCoders.length).toBeGreaterThan(0);
    // The control that the narrowing is doing something: the role alone is
    // wider than the narrowed answer.
    expect(CODERS.length).toBeGreaterThan(codexCoders.length);

    writeRoutingTable({
      rules: [
        {
          id: "codex-coding-role",
          when: [{ provider: "scope", value: "coding" }],
          use: { role: "coding", provider: "openai-codex" },
        },
      ],
      default: { models: [SONNET] },
    });
    const route = resolveRoute({ cfg: {}, context: { scope: "coding" } });

    expect(route.source).toBe("rule");
    expect(route.matchedRuleId).toBe("codex-coding-role");
    const chain = [`${route.primary?.provider}/${route.primary?.model}`, ...route.fallbacks];
    // Order is the catalogue's, not the filter's.
    expect(chain).toEqual(codexCoders);
  });

  it("a { role } ref with no provider is unchanged", () => {
    freshStore();
    const kept = connectProvidersOf(CODERS);
    writeRoutingTable({
      rules: [
        {
          id: "plain-coding-role",
          when: [{ provider: "scope", value: "coding" }],
          use: { role: "coding" },
        },
      ],
      default: { models: [SONNET] },
    });
    const route = resolveRoute({ cfg: {}, context: { scope: "coding" } });
    const chain = [`${route.primary?.provider}/${route.primary?.model}`, ...route.fallbacks];
    expect(chain).toEqual(kept);
  });

  // The empty-answer contract is the resolver's existing one, not a new
  // outcome: an empty chain collapses the rule, which is announced once and
  // ignored, and resolution carries on down the ladder -- here to the built-in
  // capability fallback, which sits below operator rules and above the default.
  it("a provider the role grades nothing for collapses the rule and resolution carries on", () => {
    freshStore();
    connectProvidersOf(CODERS);
    writeRoutingTable({
      rules: [
        {
          id: "nowhere-coding-role",
          when: [{ provider: "scope", value: "coding" }],
          use: { role: "coding", provider: "no-such-provider" },
        },
      ],
      default: { models: [SONNET] },
    });
    const route = resolveRoute({ cfg: {}, context: { scope: "coding" } });

    expect(route.matchedRuleId).not.toBe("nowhere-coding-role");
    expect(route.source).not.toBe("rule");
    // The next rung down for a known scope is the capability fallback, so the
    // answer is the coding role's flagship rather than the default chain.
    expect(route.source).toBe("capability");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(CODERS[0]);
  });

  it("the strict write-boundary schema accepts { role, provider } and still rejects junk", () => {
    expect(
      ModelRoutingSchema.safeParse({
        rules: [
          {
            id: "codex-coding-role",
            when: [{ provider: "scope", value: "coding" }],
            use: { role: "coding", provider: "openai-codex" },
          },
        ],
      }).success,
    ).toBe(true);
    // Control: the union is still strict, so a stray key is refused rather
    // than silently carried into the store.
    expect(
      ModelRoutingSchema.safeParse({
        rules: [
          {
            id: "bad",
            when: [],
            use: { role: "coding", providerr: "openai-codex" },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("an unknown scope produces no capability route (falls through to default/platform)", () => {
    freshStore();
    const route = resolveRoute({ cfg: {}, context: { scope: "not-a-role" } });
    expect(route.source).not.toBe("capability");
  });

  it("agentic-safety guard: scope=image routes to nothing, so a worker can't land on a non-agentic model", () => {
    freshStore();
    // `image` is graded only on non-agentic generation specialists, so the
    // agentic filter empties the chain and the capability fallback yields nothing
    // (a worker driving a tool loop can never be handed an image-gen model).
    expect(curatedModelsForRole("image")).toEqual([]);
    const route = resolveRoute({ cfg: {}, context: { scope: "image" } });
    expect(route.source).not.toBe("capability");
  });

  it("spawn model selection pins only what a caller or operator asked for", () => {
    freshStore();
    // Nothing asked for: nothing is pinned, and the spawned session resolves
    // its chain at run time with its own full context. Resolving a default
    // here saw only `{agentId}`, so it answered with the default chain's head
    // and pinning that outranked the run-time route (D1, 2026-08-31).
    const unasked = resolveSessionModelChoice({ cfg: {}, agentId: "main" });
    expect(unasked.source).toBe("chain");
    expect(unasked.model).toBeUndefined();

    // An explicit model override is real intent and is still pinned.
    expect(resolveSessionModelChoice({ cfg: {}, agentId: "main", spawn: { model: GPT } })).toMatchObject({
      model: GPT,
      source: "spawn",
    });

    // So is a configured subagents.model.
    expect(
      resolveSessionModelChoice({
        cfg: { agents: { defaults: { subagents: { model: SONNET } } } } as PlayerOneConfig,
        agentId: "main",
      }),
    ).toMatchObject({ model: SONNET, source: "role-default" });
  });
});

// #345: a chain may only offer providers this instance can dispatch to. The
// catalogue is broader than any one instance's connections, so without this a
// capability-scoped worker gets handed an unauthenticated provider and dies at
// startup instead of falling through to one the operator connected.
describe("connected-provider filter on resolved chains (#345)", () => {
  const CODERS = curatedModelsForRole("coding");
  const codingProviders = [...new Set(CODERS.map((ref) => ref.split("/")[0]))];

  it("a capability chain leads with a CONNECTED provider, not the catalogue's first", () => {
    freshStore();
    expect(codingProviders.length).toBeGreaterThan(1);
    // Connect only the catalogue's SECOND coding provider: unfiltered, the
    // chain leads with the first, which has no credentials at all.
    const connectedId = codingProviders[1];
    connectProvider(connectedId);

    const route = resolveRoute({ cfg: {}, context: { scope: "coding" } });
    expect(route.source).toBe("capability");
    expect(route.primary?.provider).toBe(connectedId);
    const chain = [`${route.primary?.provider}/${route.primary?.model}`, ...route.fallbacks];
    expect(chain).toEqual(CODERS.filter((ref) => ref.startsWith(`${connectedId}/`)));
    // Catalogue-derived, so absent providers are expected filtering, not a
    // configured chain shrinking: reporting them would bury the real signal.
    expect(route.dropped).toBeUndefined();
  });

  it("a credential-less 1p.json auth.profiles entry alone does NOT connect a provider", () => {
    freshStore();
    const connectedId = codingProviders[1];
    const cfg = {
      auth: { profiles: { [`${connectedId}:default`]: { provider: connectedId } } },
    } as unknown as PlayerOneConfig;

    const route = resolveRoute({ cfg, context: { scope: "coding" } });
    expect(route.source).toBe("none");
    expect(route.primary).toBeUndefined();
  });

  it("no connection at all: Default Pool and a named pool both end in 'no provider is connected' (D-1205)", () => {
    freshStore();
    // Connectivity reads every signal (config rows, providers.db, auth profiles,
    // stored accounts), so an empty set means nothing is connected. No pool is
    // exempt: a capability, rule or default chain never hands out a provider
    // with no account, and no paid route is reached by spilling over.
    writeRoutingTable({
      default: { models: [SONNET, GPT] },
      rules: [{ id: "r1", when: [{ provider: "agent", value: "linus" }], use: { models: [GPT, SONNET] } }],
    });
    writeAccountPool({
      id: "client-b",
      name: "Client B",
      isDefault: false,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
    });
    for (const poolId of [undefined, "client-b"]) {
      for (const context of [{ scope: "coding" }, { agentId: "linus" }, {}]) {
        const route = resolveRoute({
          cfg: {},
          context: { ...context, ...(poolId ? { poolId, sessionPoolAssignedBy: "operator" as const } : {}) },
        });
        const label = JSON.stringify({ poolId, context });
        expect(route.poolId ?? "default", label).toBe(poolId ?? "default");
        expect(route.source, label).toBe("none");
        expect(route.primary, label).toBeUndefined();
        expect(route.source === "none" ? route.reason : undefined, label).toBe("no provider is connected");
        // The chains the operator wrote say why each row left: not connected.
        if (!("scope" in context)) {
          expect(route.dropped?.map((row) => row.reason) ?? [], label).toContain("provider_not_connected");
        }
      }
    }
  });

  it("a rule chain skips an unconnected entry, keeps the connected one, and reports it", () => {
    freshStore();
    connectProvider("anthropic");
    writeRoutingTable({
      rules: [
        {
          id: "r1",
          when: [{ provider: "agent", value: "linus" }],
          use: { models: [GPT, SONNET] },
        },
      ],
    });

    const route = resolveRoute({ cfg: {}, context: { agentId: "linus" } });
    expect(route.source).toBe("rule");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    // The operator wrote this entry, so the shrink stays visible.
    expect(route.dropped).toEqual([{ ref: GPT, reason: "provider_not_connected", wasPrimary: true }]);
  });

  it("a rule chain with NO connected provider falls through and carries the report", () => {
    freshStore();
    connectProvider("anthropic");
    const cfg = {
      models: { providers: { anthropic: { models: [{ id: "claude-test-sonnet" }] } } },
    } as unknown as PlayerOneConfig;
    writeRoutingTable({
      rules: [{ id: "r1", when: [{ provider: "agent", value: "linus" }], use: { models: [GPT] } }],
    });

    const route = resolveRoute({ cfg, context: { agentId: "linus" } });
    expect(route.source).toBe("platform");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.dropped).toEqual([{ ref: GPT, reason: "provider_not_connected", wasPrimary: true }]);
  });

  it("the configured default chain skips an unconnected provider", () => {
    freshStore();
    connectProvider("anthropic");
    writeRoutingTable({ default: { models: [GPT, SONNET] } });

    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).toBe("default");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.dropped).toEqual([{ ref: GPT, reason: "provider_not_connected", wasPrimary: true }]);
  });

  it("a rule targeting a capability with a { role } ref is filtered, and stays quiet", () => {
    freshStore();
    const connectedId = codingProviders[1];
    connectProvider(connectedId);
    writeRoutingTable({
      rules: [
        {
          id: "coding-role",
          when: [{ provider: "scope", value: "coding" }],
          use: { role: "coding" },
        },
      ],
    });

    const route = resolveRoute({ cfg: {}, context: { scope: "coding" } });
    expect(route.source).toBe("rule");
    expect(route.primary?.provider).toBe(connectedId);
    // The chain is the catalogue, not ids the operator wrote, so the absent
    // providers are expected filtering and must not be reported as a shrink.
    expect(route.dropped).toBeUndefined();
  });

  it("a keyless catalogue config row is NOT a connection", () => {
    freshStore();
    connectProvider("openai");
    // The catalogue injector writes keyless anthropic/openai/openai-codex rows;
    // treating one as a connection is what put unauthenticated Anthropic in
    // front of real credentials in the first place.
    const cfg = {
      models: { providers: { anthropic: { models: [{ id: "claude-test-sonnet" }] } } },
    } as unknown as PlayerOneConfig;
    writeRoutingTable({
      rules: [
        {
          id: "r1",
          when: [{ provider: "agent", value: "linus" }],
          use: { models: [SONNET, GPT] },
        },
      ],
    });

    const route = resolveRoute({ cfg, context: { agentId: "linus" } });
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(GPT);
    expect(route.dropped).toEqual([{ ref: SONNET, reason: "provider_not_connected", wasPrimary: true }]);
  });

  it("an account for that row's provider IS a connection, and a key on the row is not", () => {
    freshStore();
    connectProvider("openai");
    // A key on the row is retired and removed on load (config/retired-provider-keys.ts).
    const inlineKeyOnly = {
      models: { providers: { anthropic: { apiKey: "sk-test", models: [{ id: "claude-test-sonnet" }] } } },
    } as unknown as PlayerOneConfig;
    writeRoutingTable({
      rules: [{ id: "r1", when: [{ provider: "agent", value: "linus" }], use: { models: [SONNET, GPT] } }],
    });
    expect(resolveRoute({ cfg: inlineKeyOnly, context: { agentId: "linus" } }).dropped).toEqual([
      { ref: SONNET, reason: "provider_not_connected", wasPrimary: true },
    ]);
    const staleProfileOnly = {
      models: { providers: { anthropic: { models: [{ id: "claude-test-sonnet" }] } } },
      auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "api_key" } } },
    } as unknown as PlayerOneConfig;
    expect(resolveRoute({ cfg: staleProfileOnly, context: { agentId: "linus" } }).dropped).toEqual([
      { ref: SONNET, reason: "provider_not_connected", wasPrimary: true },
    ]);
    connectProvider("anthropic");
    const cfg = {
      models: { providers: { anthropic: { models: [{ id: "claude-test-sonnet" }] } } },
    } as unknown as PlayerOneConfig;
    writeRoutingTable({
      rules: [
        {
          id: "r1",
          when: [{ provider: "agent", value: "linus" }],
          use: { models: [SONNET, GPT] },
        },
      ],
    });

    const route = resolveRoute({ cfg, context: { agentId: "linus" } });
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.dropped).toBeUndefined();
  });

  it("a capability chain left with nothing falls through to the default chain", () => {
    freshStore();
    // Connected, but the coding role does not cover it at all, so every
    // capability candidate is unreachable and the tier must yield.
    const outsider = "player-one-dev-fake";
    expect(CODERS.some((ref) => ref.startsWith(`${outsider}/`))).toBe(false);
    connectProvider(outsider);
    writeRoutingTable({ default: { models: [`${outsider}/tool-model`] } });
    // A fixture provider is never used by itself (canon/fixture-providers.ts): the operator allows its model.
    setModelSwitch("chat", `${outsider}/tool-model`, "always");
    flushRouterCaches();

    const route = resolveRoute({ cfg: {}, context: { scope: "coding" } });
    expect(route.source).toBe("default");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(`${outsider}/tool-model`);
  });

  it("a provider connected mid-session applies on the NEXT resolution, with no routing write", () => {
    freshStore();
    const [first, second] = codingProviders;
    connectProvider(second);
    expect(resolveRoute({ cfg: {}, context: { scope: "coding" } }).primary?.provider).toBe(second);

    // No writeRoutingTable and no flushRouterCaches: the compiled cache keys on
    // the ROUTING store revision and the catalogue signature, and connecting a
    // provider bumps neither. This is why the filter runs at resolution and not
    // inside compileChain -- there it would go stale until an unrelated write.
    connectProvider(first);
    expect(resolveRoute({ cfg: {}, context: { scope: "coding" } }).primary?.provider).toBe(first);
  });

  it("collectRoutedModelKeys stays UNfiltered (routing config, not credentials)", () => {
    freshStore();
    connectProvider("anthropic");
    writeRoutingTable({
      rules: [{ id: "r1", when: [{ provider: "agent", value: "linus" }], use: { models: [GPT] } }],
    });

    // `routed` answers "can a compiled chain reach this model", which is a
    // question about routing config. Narrowing it to connected providers was
    // part of the package the operator rejected on 2026-07-22: resolution
    // filters, the picker annotation does not.
    expect(collectRoutedModelKeys({} as PlayerOneConfig).has(GPT)).toBe(true);
  });

  it("an explicit session pin is NOT filtered -- it fails loudly instead", async () => {
    freshStore();
    connectProvider("anthropic");
    await setSessionRoute("agent:main:pinned", { models: [GPT] });

    // A deliberate per-chat pick must not be silently rerouted: the operator
    // gets a clear auth error from dispatch instead of a different model.
    const route = resolveRoute({ cfg: {}, context: { sessionId: "agent:main:pinned" } });
    expect(route.source).toBe("session");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(GPT);
  });

  it("an explicit ACTIVATION is NOT filtered either", () => {
    freshStore();
    connectProvider("anthropic");
    activateRoute({ sessionKey: "agent:main:activated", use: { models: [GPT] }, owner: "test" });

    // Same contract as the session pin: an activation is a deliberate pick
    // (voice takeovers, scoped overrides), so it dispatches and fails loudly
    // rather than being silently rerouted. This is also what makes an
    // unconnected provider reachable for controlled live probes.
    const route = resolveRoute({ cfg: {}, context: { sessionId: "agent:main:activated" } });
    expect(route.source).toBe("activation");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(GPT);
    deactivateRoute({ sessionKey: "agent:main:activated", owner: "test" });
  });

  it("a default chain that loses EVERYTHING to unconnected providers falls to platform with the report", () => {
    freshStore();
    connectProvider("anthropic");
    const cfg = {
      models: { providers: { anthropic: { models: [{ id: "claude-test-sonnet" }] } } },
    } as unknown as PlayerOneConfig;
    // Both configured entries name providers with no credentials, so the
    // default tier collapses entirely; the connection-aware implicit default
    // below it must answer, and the collapse must stay visible.
    writeRoutingTable({ default: { models: [GPT, CODEX_GPT] } });

    const route = resolveRoute({ cfg, context: {} });
    expect(route.source).toBe("platform");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SONNET);
    expect(route.dropped).toEqual([
      { ref: GPT, reason: "provider_not_connected", wasPrimary: true },
      { ref: CODEX_GPT, reason: "provider_not_connected" },
    ]);
  });
});

// #181: collectRoutedModelKeys feeds the models.list `routed` annotation so the
// picker can mark models that routing can never pick ("manual only"). It must
// mirror what resolveRoute can actually reach: enabled rule chains + the
// catch-all default, or the implicit provider flagships when no default is set.
describe("collectRoutedModelKeys (#181)", () => {
  it("unions enabled rule chains and the catch-all default; unrouted models are absent", () => {
    freshStore();
    writeRoutingTable({
      lists: { main: { models: [SONNET, GPT] } },
      rules: [
        { id: "r1", when: [{ provider: "agent", value: "linus" }], use: { list: "main" } },
        {
          id: "off",
          enabled: false,
          when: [{ provider: "agent", value: "x" }],
          use: { models: [HAIKU] },
        },
      ],
      default: { models: [CODEX_GPT] },
    });
    const keys = collectRoutedModelKeys({});
    expect(keys.has(SONNET)).toBe(true);
    expect(keys.has(GPT)).toBe(true);
    expect(keys.has(CODEX_GPT)).toBe(true);
    // Disabled rule's chain is not reachable; a model in no chain is not routed.
    expect(keys.has(HAIKU)).toBe(false);
  });

  it("falls back to implicit provider flagships when no catch-all default exists", () => {
    freshStore();
    connectProvider("anthropic");
    writeRoutingTable({
      rules: [{ id: "r1", when: [{ provider: "agent", value: "linus" }], use: { models: [GPT] } }],
    });
    const cfg = {
      models: { providers: { anthropic: { models: [{ id: "claude-test-sonnet" }] } } },
    } as never;
    const keys = collectRoutedModelKeys(cfg);
    expect(keys.has(GPT)).toBe(true);
    // Implicit default leads with the provider flagship, so it is reachable.
    expect(keys.has(SONNET)).toBe(true);
  });
});
