// Lane jobspawn / D1. A job-spawned worker must walk the chain the Model
// Router resolves for ITS OWN context -- the same answer routing.test gives
// for (agent, task=job, scope) -- and not a chain built from a model the spawn
// pinned on it.
//
// The live defect (mai, runtime ef6e2df59): every job-spawned subagent died on
// its first model call walking a two-entry openai-codex-only chain
// [gpt-5.6-terra, gpt-5.6-sol] while the router answered
// primary anthropic/claude-opus-5, fallbacks [sol, terra] for the same
// context. The spawn resolved a model with a context-POOR route call
// (`{agentId}` only -- no taskKind, no scope, so no task/scope rule can
// match and the DEFAULT chain's head wins) and persisted that answer as the
// child session's model pin. At run time the pin replaced the route's primary
// while the route's fallbacks were passed through unchanged, so the walk was
// pin + fallbacks = [terra, sol] and the anthropic primary was never tried.
//
// This is the wiring pin: it drives the real spawn against a real routing
// store shaped like mai's, doubles only the outermost boundary (the runtime
// call and the session store) and lets the model resolution run for real.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import { deriveRoutingContextFromSessionKey } from "./routing/providers.js";
import { flushRouterCaches, resolveRoute } from "./routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "./routing/store.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.js";
import { spawnSubagentDirect } from "./subagent-spawn.js";

const AGENT = "flowdown-compiler";
const JOB_ID = "72d85aed-45e1-46b1-976c-be085b678caa";
const RUN_ID = "e7ad9c81-e8d4-4000-8605-497ba2a39227";
const WORKER_KEY = `agent:${AGENT}:subagent:job-${JOB_ID}-${RUN_ID}-d30e9989`;

// mai's shape, reduced to what the resolution needs: the default chain leads
// with a DIFFERENT provider from the rule that actually governs a compiler
// job. That difference is the whole point -- if both led with the same model
// the fixture could not tell the two resolutions apart.
const OPUS = "anthropic/claude-opus-5";
const SOL = "openai-codex/gpt-5.6-sol";
const TERRA = "openai-codex/gpt-5.6-terra";

const callGatewayMock = vi.fn();
const updateSessionStoreMock = vi.fn();

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({
      session: { mainKey: "main", scope: "per-sender" },
      agents: {
        list: [{ id: AGENT }],
        defaults: { workspace: os.tmpdir() },
      },
    }),
  };
});

vi.mock("../config/sessions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions.js")>();
  return {
    ...actual,
    updateSessionStoreKeys: (...args: unknown[]) => updateSessionStoreMock(...args),
  };
});

vi.mock("../gateway/session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gateway/session-utils.js")>();
  return {
    ...actual,
    resolveGatewaySessionStoreTarget: (params: { key: string }) => ({
      agentId: AGENT,
      storePath: path.join(os.tmpdir(), "subagent-spawn-job-routing.json"),
      canonicalKey: params.key,
      storeKeys: [params.key],
    }),
    pruneLegacyStoreKeys: () => {},
  };
});

vi.mock("./subagent-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-registry.js")>();
  return {
    ...actual,
    countActiveRunsForSession: () => 0,
    registerSubagentRun: () => {},
  };
});

vi.mock("./subagent-announce.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-announce.js")>();
  return {
    ...actual,
    buildSubagentSystemPrompt: () => "system-prompt",
  };
});

vi.mock("./subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 0,
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({ hasHooks: () => false }),
}));

/** What the child session was patched with, before its first run started. */
type SpawnPatch = Record<string, unknown>;

let stateDir: string;
let previousStateDir: string | undefined;

function seedRoutingStore(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobspawn-routing-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
  for (const id of ["anthropic", "openai-codex", "xai"]) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
  writeRoutingTable({
    rules: [
      {
        id: "flowdown-compiler",
        when: [
          { provider: "agent", value: AGENT },
          { provider: "task", value: "job" },
          { provider: "scope", value: "coding" },
        ],
        role: "coding",
        use: { models: [OPUS, SOL, TERRA] },
      },
    ],
    // mai's default chain leads with the codex model; the rule above leads
    // with anthropic. A spawn that resolves without task/scope lands here.
    default: { models: [TERRA, "xai/grok-4.6", OPUS] },
  });
}

/** The route the worker's own run resolves: agent + derived task + stored scope. */
function routeForWorkerRun(patch: SpawnPatch) {
  const derived = deriveRoutingContextFromSessionKey(WORKER_KEY);
  return resolveRoute({
    cfg: {},
    context: {
      agentId: AGENT,
      sessionId: WORKER_KEY,
      ...derived,
      // gateway/server-methods/agent.ts: the stored subagent capability scope
      // outranks the key-derived one on every later run.
      scope: (patch.subagentRoutingScope as string | undefined) ?? derived.scope,
    },
  });
}

async function spawnWorker(params: { model?: string; routeRole?: string }): Promise<SpawnPatch> {
  const patches: SpawnPatch[] = [];
  callGatewayMock.mockImplementation(async (opts: { method?: string; params?: SpawnPatch }) => {
    if (opts.method === "sessions.patch") {
      patches.push({ ...opts.params });
      return { ok: true };
    }
    if (opts.method === "agent") {
      return { runId: "run-1", status: "accepted", acceptedAt: 1000 };
    }
    return {};
  });
  const result = await spawnSubagentDirect(
    {
      task: "compile the flow",
      agentId: AGENT,
      sessionKey: WORKER_KEY,
      cleanup: "keep",
      ...(params.model ? { model: params.model } : {}),
      ...(params.routeRole ? { routeRole: params.routeRole } : {}),
    },
    { agentSessionKey: `agent:${AGENT}:main`, agentChannel: "discord" },
  );
  expect(result.status).toBe("accepted");
  return Object.assign({}, ...patches);
}

describe("a job-spawned worker routes through the router, not a spawn-time pin", () => {
  beforeEach(() => {
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobspawn-state-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    resetSubagentRegistryForTests();
    callGatewayMock.mockReset();
    updateSessionStoreMock.mockReset();
    updateSessionStoreMock.mockImplementation(
      async ({ mutate }: { mutate: (store: Record<string, Record<string, unknown>>) => unknown }) => {
        const store: Record<string, Record<string, unknown>> = {};
        await mutate(store);
        return store;
      },
    );
    seedRoutingStore();
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  // The control that the fixture can tell the two resolutions apart at all:
  // the spawn-time context and the run-time context resolve to DIFFERENT
  // models here, so an assertion about which one wins is not vacuous.
  it("control: the run-time context and the agent-only context disagree", () => {
    const runTime = resolveRoute({
      cfg: {},
      context: { agentId: AGENT, sessionId: WORKER_KEY, taskKind: "job", scope: "coding" },
    });
    expect(`${runTime.primary?.provider}/${runTime.primary?.model}`).toBe(OPUS);
    expect(runTime.fallbacks).toEqual([SOL, TERRA]);

    const agentOnly = resolveRoute({ cfg: {}, context: { agentId: AGENT } });
    expect(`${agentOnly.primary?.provider}/${agentOnly.primary?.model}`).toBe(TERRA);
  });

  it("pins no model, so the worker's chain is the router's own answer", async () => {
    const patch = await spawnWorker({ routeRole: "coding" });

    // The capability scope IS declared on the session -- that is how the
    // worker's later runs keep the coding route (2026-07-31 contract).
    expect(patch.subagentRoutingScope).toBe("coding");

    // The wiring assertion: what the worker actually walks. Pre-fix this is
    // [terra, sol] -- the spawn's pin plus the rule's fallbacks with the pin
    // deduped -- and the anthropic primary the router chose is never tried.
    const route = routeForWorkerRun(patch);
    const primary = (patch.model as string | undefined) ?? `${route.primary?.provider}/${route.primary?.model}`;
    const chain = [primary, ...route.fallbacks.filter((ref) => ref !== primary)];
    expect(chain).toEqual([OPUS, SOL, TERRA]);

    // ...and the reason it is the router's answer: no concrete model is
    // persisted beside the scope. Same contract, same sentence: "it does not
    // pin a concrete provider or model".
    expect(patch.model).toBeUndefined();
  });

  it("a capability-less job worker also takes the router's answer", async () => {
    // taskType "general" sends no routeRole. The derived task=job context is
    // still richer than the spawn's agent-only one, so the pin would still be
    // the wrong authority.
    const patch = await spawnWorker({});
    expect(patch.model).toBeUndefined();
    expect(patch.subagentRoutingScope).toBeUndefined();
  });

  // Controls: the pin path still works for real intent, and still passes with
  // the fix reverted. If these ever go green by going inert, the assertions
  // above stop meaning anything.
  it("control: an explicit model override is still pinned", async () => {
    const patch = await spawnWorker({ model: TERRA, routeRole: "coding" });
    expect(patch.model).toBe(TERRA);
  });
});
