import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { createRun, listEvents } from "../../runtime/src/flowdown/store/runs.js";
import { requestFlowRunHealing } from "../../runtime/src/flowdown/runtime/healing.js";
import {
  clearFlowRuntimeHealingFallbackForTests,
  clearFlowRuntimeHealingHostForTests,
  getFlowRuntimeHealingFallbackBackend,
  getFlowRuntimeHealingHost,
  registerFlowRuntimeHealingHost,
} from "../../runtime/src/flowdown/runtime/healing-host.js";
import { installFlowRuntimeHealingLoopbackFallback } from "../../runtime/src/gateway/loopback/healing-fallback-install.js";
import { createPluginSubagentBackend } from "../../runtime/src/gateway/loopback/subagent-backend.js";

/**
 * The healing pass has two subagent backends. The in-process one is the plugin
 * runtime's, registered on the healing host slot at boot. The other is the
 * LOOPBACK runtime: a WebSocket client dialling 127.0.0.1 and driving `agent`,
 * `agent.wait` and `sessions.get` as an operator, used when the in-process one
 * cannot run because the caller holds no runtime request scope.
 *
 * That second path was invisible in the suites: every healing test drove the
 * in-process backend, and the only loopback coverage was of the backend factory
 * in isolation (`runtime/src/gateway/loopback/loopback.test.ts`), never of
 * healing choosing it. These pins fix WHEN it engages, WHAT it does with the
 * request, and what happens when it is not there -- written against the static
 * import, so the same file proves the registered fallback behaves identically.
 *
 * Only the loopback client's `connectGatewayClient` is doubled: the URL and
 * token resolution, the RPC shapes, the runId validation and the close are all
 * the real backend's.
 */

type LoopbackConnect = { url: string; token?: string; requestTimeoutMs: number };

const loopback = vi.hoisted(() => ({
  connects: [] as LoopbackConnect[],
  requests: [] as Array<{ method: string; params: Record<string, unknown> }>,
  closes: 0,
  connectError: null as Error | null,
  respond: (_method: string) => ({}) as unknown,
}));

vi.mock("../../runtime/src/gateway/loopback/client.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../runtime/src/gateway/loopback/client.js")
  >();
  return {
    ...actual,
    connectGatewayClient: async (params: LoopbackConnect) => {
      loopback.connects.push(params);
      if (loopback.connectError) throw loopback.connectError;
      return {
        request: async (method: string, requestParams: Record<string, unknown> = {}) => {
          loopback.requests.push({ method, params: requestParams });
          return loopback.respond(method);
        },
        close: () => {
          loopback.closes += 1;
        },
      };
    },
  };
});

/** The two messages production actually throws, plus the phrase both share. */
const SCOPELESS = {
  pluginRuntime: "Plugin runtime subagent methods are only available during a gateway request.",
  dispatch:
    "Plugin subagent dispatch requires a gateway request scope (method: agent). No scope set and no fallback context available.",
} as const;

const ENV_KEYS = [
  "PLAYER_ONE_GATEWAY_PORT",
  "PLAYER_ONE_GATEWAY_TOKEN",
  "FLOWDOWN_AGENT_GATEWAY_TOKEN",
  "FLOWDOWN_AGENT_GATEWAY_WS_URL",
] as const;

let tmpDir: string;
let savedEnv: Record<string, string | undefined>;

function defaultRespond(assistantText = "decision: no_change\nreason: nothing to repair") {
  return (method: string) => {
    if (method === "agent") return { runId: "loopback_run_1" };
    if (method === "agent.wait") return { status: "ok" };
    if (method === "sessions.get") {
      return {
        messages: [
          { role: "user", content: [{ type: "text", text: "Flowdown runtime healing analysis requested." }] },
          { role: "assistant", content: [{ type: "text", text: assistantText }] },
        ],
      };
    }
    return {};
  };
}

beforeEach(() => {
  clearFlowRuntimeHealingHostForTests();
  // The runtime's boot does this with a side-effect import; the slot outlives a
  // `vi.resetModules`, so the suite clears and re-registers per case instead.
  clearFlowRuntimeHealingFallbackForTests();
  installFlowRuntimeHealingLoopbackFallback();
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  loopback.connects.length = 0;
  loopback.requests.length = 0;
  loopback.closes = 0;
  loopback.connectError = null;
  loopback.respond = defaultRespond();
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "healing-loopback-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
});

afterEach(() => {
  clearFlowRuntimeHealingHostForTests();
  clearFlowRuntimeHealingFallbackForTests();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function createTestRun() {
  return createRun({
    flowName: "healing-loopback-test",
    flowPath: "/tmp/healing-loopback-test/FLOW.md",
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
    workspaceId: "ws_test",
    projectId: "project_test",
  });
}

/**
 * Register the host exactly as boot does -- the real `createPluginSubagentBackend`
 * over a fake plugin api -- so the in-process half of every case is the adapter
 * production uses and not a stand-in for it.
 */
function registerHost(options: { runThrows?: Error } = {}) {
  const runs: Array<Record<string, unknown>> = [];
  const api = {
    logger: { warn: () => {}, info: () => {} },
    runtime: {
      subagent: {
        run: async (request: Record<string, unknown>) => {
          if (options.runThrows) throw options.runThrows;
          runs.push(request);
          return { runId: `in_process_run_${runs.length}` };
        },
        waitForRun: async () => ({ status: "ok" as const }),
        getSessionMessages: async () => ({
          messages: [{ role: "assistant", content: [{ type: "text", text: "decision: no_change" }] }],
        }),
      },
    },
  };
  const warnings: string[] = [];
  registerFlowRuntimeHealingHost({
    createSubagentBackend: () => createPluginSubagentBackend(api as never),
    notifyOperator: async () => {},
    warn: (message: string) => warnings.push(message),
  });
  return { runs, warnings };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

function kinds(runId: string): string[] {
  return listEvents({ runId }).map((event) => event.kind);
}

function payloadOf(runId: string, kind: string): Record<string, unknown> {
  const event = listEvents({ runId }).find((e) => e.kind === kind);
  if (!event) throw new Error(`no ${kind} event`);
  return (event.payload ?? {}) as Record<string, unknown>;
}

describe("healing falls back to the loopback gateway when it has no request scope", () => {
  it("hands the identical healing request to a loopback client dialling 127.0.0.1", async () => {
    const run = createTestRun();
    registerHost({ runThrows: new Error(SCOPELESS.pluginRuntime) });

    await requestFlowRunHealing({ runId: run.id, reason: "artifact_failed", error: "exit 2" });
    await waitFor(() => kinds(run.id).includes("healing_completed"), "healing_completed");

    // One client, loopback, on the default gateway port: the k8s incident this
    // client exists for was a caller that dialled the public URL instead.
    expect(loopback.connects).toHaveLength(1);
    expect(loopback.connects[0].url).toBe("ws://127.0.0.1:18789");
    const submitted = loopback.requests.find((r) => r.method === "agent");
    expect(submitted?.params).toMatchObject({
      sessionKey: `flow-healing:${run.id}`,
      // deliver:false survives the swap: the healing session key is synthetic
      // and Player One's outbound resolver throws on a multi-channel install.
      deliver: false,
    });
    expect(String(submitted?.params.message)).toContain("Flowdown runtime healing analysis requested.");
    expect(String(submitted?.params.idempotencyKey)).toContain(`flow-healing:${run.id}:`);
    expect(kinds(run.id)).toEqual(["healing_requested", "healing_completed"]);
  });

  it("observes the outcome through the same loopback backend and records the decision it stated", async () => {
    const run = createTestRun();
    registerHost({ runThrows: new Error(SCOPELESS.dispatch) });
    loopback.respond = defaultRespond("Analysis complete.\n- decision: fix_artifact\n- reason: generated SQL is wrong");

    await requestFlowRunHealing({ runId: run.id, reason: "runtime_error_log", error: "boom" });
    await waitFor(() => kinds(run.id).includes("healing_completed"), "healing_completed");

    expect(loopback.requests.map((r) => r.method)).toEqual(["agent", "agent.wait", "sessions.get"]);
    expect(loopback.requests[1].params).toMatchObject({ runId: "loopback_run_1" });
    expect(loopback.requests[2].params).toMatchObject({ key: `flow-healing:${run.id}` });
    const payload = payloadOf(run.id, "healing_completed");
    expect(payload).toMatchObject({ decision: "fix_artifact", agentRunId: "loopback_run_1" });
    expect(String(payload.summary)).toContain("generated SQL is wrong");
  });

  it("closes the loopback client once the outcome is on the trail", async () => {
    const run = createTestRun();
    registerHost({ runThrows: new Error(SCOPELESS.pluginRuntime) });

    await requestFlowRunHealing({ runId: run.id, reason: "artifact_failed" });
    await waitFor(() => kinds(run.id).includes("healing_completed"), "healing_completed");
    await waitFor(() => loopback.closes === 1, "the loopback client to close");

    expect(loopback.closes).toBe(1);
  });

  it("engages for every scope-shaped message production throws", async () => {
    for (const message of [SCOPELESS.pluginRuntime, SCOPELESS.dispatch]) {
      loopback.connects.length = 0;
      loopback.requests.length = 0;
      clearFlowRuntimeHealingHostForTests();
      const run = createTestRun();
      registerHost({ runThrows: new Error(message) });

      await requestFlowRunHealing({ runId: run.id, reason: "artifact_failed" });
      await waitFor(() => kinds(run.id).includes("healing_completed"), `healing_completed for ${message}`);

      expect(loopback.connects, message).toHaveLength(1);
    }
  });

  it("records healing_request_failed, and dials nothing twice, when the loopback cannot connect", async () => {
    const run = createTestRun();
    registerHost({ runThrows: new Error(SCOPELESS.pluginRuntime) });
    loopback.connectError = new Error("loopback gateway client connect timed out");

    await requestFlowRunHealing({ runId: run.id, reason: "artifact_failed" });
    await sleep(100);

    expect(kinds(run.id)).toEqual(["healing_requested", "healing_request_failed"]);
    expect(String(payloadOf(run.id, "healing_request_failed").error)).toContain("connect timed out");
    expect(loopback.connects).toHaveLength(1);
  });
});

describe("the loopback fallback stays out of the way", () => {
  /** The control that the counter above counts: a healthy in-process backend dials nothing. */
  it("opens no loopback client when the in-process backend runs", async () => {
    const run = createTestRun();
    const { runs } = registerHost();

    await requestFlowRunHealing({ runId: run.id, reason: "runtime_error_log", error: "boom" });
    await waitFor(() => kinds(run.id).includes("healing_completed"), "healing_completed");

    expect(loopback.connects).toEqual([]);
    expect(runs).toHaveLength(1);
    expect(payloadOf(run.id, "healing_completed")).toMatchObject({ agentRunId: "in_process_run_1" });
  });

  it("opens no loopback client for a failure that is not a missing request scope", async () => {
    const run = createTestRun();
    registerHost({ runThrows: new Error("subagent runtime unavailable: no agent configured") });

    await requestFlowRunHealing({ runId: run.id, reason: "runtime_error_log", error: "boom" });
    await sleep(100);

    expect(loopback.connects).toEqual([]);
    expect(kinds(run.id)).toEqual(["healing_requested", "healing_request_failed"]);
    expect(String(payloadOf(run.id, "healing_request_failed").error)).toContain("no agent configured");
  });

  /**
   * Neither backend. `healing_unavailable` is decided on the host slot before
   * any backend is built, so the loopback is never a substitute for a missing
   * host -- it is a substitute for a host whose backend has no scope.
   */
  it("opens no loopback client when nothing registered a host, and says healing_unavailable", async () => {
    const run = createTestRun();
    clearFlowRuntimeHealingHostForTests();

    await requestFlowRunHealing({ runId: run.id, reason: "runtime_error_log", error: "boom" });
    await sleep(50);

    expect(loopback.connects).toEqual([]);
    expect(kinds(run.id)).toEqual(["healing_unavailable"]);
    expect(String(payloadOf(run.id, "healing_unavailable").message)).toMatch(
      /no healing pass was attempted/iu,
    );
  });
});

describe("registering the loopback fallback", () => {
  /**
   * The fallback is a second field on the slot, not a rival host. A registered
   * fallback leaves the host slot empty, so a run with no in-process backend
   * still refuses by name instead of quietly healing over a WebSocket -- and
   * the in-process backend cannot be displaced by boot order, which is the
   * failure a first-call-wins host slot would have had.
   */
  it("does not put a host on the slot", () => {
    clearFlowRuntimeHealingHostForTests();
    clearFlowRuntimeHealingFallbackForTests();

    installFlowRuntimeHealingLoopbackFallback();

    expect(getFlowRuntimeHealingFallbackBackend()).toBeDefined();
    expect(getFlowRuntimeHealingHost()).toBeUndefined();
  });

  it("leaves a registered host alone, in either order", () => {
    clearFlowRuntimeHealingHostForTests();
    clearFlowRuntimeHealingFallbackForTests();
    const { runs } = registerHost();
    const host = getFlowRuntimeHealingHost();

    installFlowRuntimeHealingLoopbackFallback();

    expect(getFlowRuntimeHealingHost()).toBe(host);
    expect(runs).toHaveLength(0);
  });

  /**
   * `register()` runs several times per boot and the runtime boot can be
   * re-entered in one process; a repeat registration is a no-op, never a throw.
   * Deploy 63 is why: a slot that refused its second registration failed the
   * plugin's `register()` and exited the runtime.
   */
  it("keeps the first fallback when it is registered again, without throwing", () => {
    clearFlowRuntimeHealingFallbackForTests();
    installFlowRuntimeHealingLoopbackFallback();
    const first = getFlowRuntimeHealingFallbackBackend();

    expect(() => installFlowRuntimeHealingLoopbackFallback()).not.toThrow();

    expect(getFlowRuntimeHealingFallbackBackend()).toBe(first);
  });

  /**
   * [BEHAVIOUR] The one difference from the static import. With no fallback
   * registered a scope error is not retried anywhere: the request fails and
   * says so, carrying the scope message rather than a connect error from a
   * loopback nobody asked for. Production registers the fallback at runtime
   * boot, so this is the shape of a host that has one and a process that does
   * not -- a test, or a runtime built without its own boot module.
   */
  it("fails the request with the scope error when no fallback is registered", async () => {
    clearFlowRuntimeHealingFallbackForTests();
    const run = createTestRun();
    registerHost({ runThrows: new Error(SCOPELESS.pluginRuntime) });

    await requestFlowRunHealing({ runId: run.id, reason: "artifact_failed" });
    await sleep(100);

    expect(loopback.connects).toEqual([]);
    expect(kinds(run.id)).toEqual(["healing_requested", "healing_request_failed"]);
    expect(String(payloadOf(run.id, "healing_request_failed").error)).toContain(
      "only available during a gateway request",
    );
  });
});
