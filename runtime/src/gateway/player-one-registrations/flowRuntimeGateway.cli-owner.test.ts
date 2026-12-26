/**
 * A flow's `rt.ask_agent` marks each agent run it starts as the flow's ask, for the check on a model that runs as a
 * program here, for a run of a flow the owner or one of his agents built, whatever started the run: a webhook, an
 * email, a schedule or the owner. A run of an outside-made flow, of a flow with no recorded maker, or one an app
 * started is never marked. `flow.runtime.callAgent` never marks. The mark lasts while the attempt runs. The real
 * orchestration store over a temporary file.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CliOwnerRunDoor, cliOwnerRunDoor, resetCliOwnerRunsForTest } from "../../agents/cli-owner-runs.js";
import { createFlowBuild } from "../../flowdown/builds/registry.js";
import type { FlowRunTrigger } from "../../flowdown/lib/types.js";
import { getFlowRuntimeLocalBridgeHandlerForTests } from "../../flowdown/runtime/local-bridge.js";
import { getAskByCorrelationId, isTerminalAskStatus } from "../../flowdown/runtime/pending-asks.js";
import { createRun } from "../../flowdown/store/runs.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { callAgent } from "./flowRuntimeGateway.js";
import { registerAskVerbs } from "./runtime/asks.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), "p1-flow-cli-owner-"));
  setOrchestrationDbPathForTests(join(dir, "orchestration.db"));
  resetCliOwnerRunsForTest();
});

afterEach(() => {
  resetCliOwnerRunsForTest();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

function buildWithMaker(makerOrigin: MessageOrigin | null, flowName: string) {
  return createFlowBuild({
    workspaceId: "ws-cli-owner",
    flowName,
    flowPath: join(dir, flowName, "FLOW.md"),
    artifact: { command: "node", args: ["flow.mjs"] },
    ...(makerOrigin !== null ? { makerOrigin } : {}),
  } as Parameters<typeof createFlowBuild>[0]);
}

function runOf(params: {
  makerOrigin?: MessageOrigin | null;
  trigger: FlowRunTrigger["kind"];
  starterOrigin?: MessageOrigin;
  inputs?: Record<string, unknown>;
  flowName?: string;
}) {
  const flowName = params.flowName ?? "owner-flow";
  const build = buildWithMaker(params.makerOrigin === undefined ? "operator" : params.makerOrigin, flowName);
  return createRun({
    flowName,
    flowPath: build.flowPath,
    inputs: params.inputs ?? {},
    triggeredBy: { kind: params.trigger, ref: `ref-${params.trigger}` },
    agentId: "main",
    sessionId: `flow-session-${Math.random().toString(36).slice(2)}`,
    workspaceId: "ws-cli-owner",
    projectId: DEFAULT_PROJECT_ID,
    buildId: build.id,
    ...(params.starterOrigin ? { starterOrigin: params.starterOrigin } : {}),
  });
}

/** What the fake agent backend saw of each run it was asked to start. */
type SeenRequest = { idempotencyKey: string; door: CliOwnerRunDoor | undefined; earlierDoors: unknown[] };

function makeSubagentApi(params: { replies?: string[]; runError?: Error } = {}) {
  const seen: SeenRequest[] = [];
  const replies = [...(params.replies ?? ["Done."])];
  let lastReply = replies[0] ?? "Done.";
  const runSpy = vi.fn(async (req: { idempotencyKey: string }) => {
    seen.push({
      idempotencyKey: req.idempotencyKey,
      door: cliOwnerRunDoor(req.idempotencyKey),
      earlierDoors: seen.map((earlier) => cliOwnerRunDoor(earlier.idempotencyKey)),
    });
    if (params.runError) {
      throw params.runError;
    }
    lastReply = replies.shift() ?? lastReply;
    return { runId: `sub-run-${seen.length}` };
  });
  const api = {
    runtime: {
      subagent: {
        run: runSpy,
        waitForRun: vi.fn(async () => ({ status: "ok" })),
        getSessionMessages: vi.fn(async () => ({
          messages: [{ role: "assistant", content: [{ type: "text", text: lastReply }] }],
        })),
      },
    },
  } as unknown as PlayerOnePluginApi;
  return { api, runSpy, seen };
}

const ASK_PATH = { ownerFlowAsk: true } as const;
const CALL_PATHS = [{}, { ownerFlowAsk: false }] as const;

async function doorsSeen(
  run: { id: string },
  opts: { ownerFlowAsk?: boolean },
): Promise<{ seen: SeenRequest[]; status: string }> {
  const { api, seen } = makeSubagentApi();
  const result = (await callAgent(api, { runId: run.id, agentId: "main", prompt: "Summarise." }, opts)) as {
    status: string;
  };
  return { seen, status: result.status };
}

const FLOW_ASK: CliOwnerRunDoor = { kind: "flow-ask" };

/** The inputs a flow run started by an incoming email carries. */
const EMAIL_INPUTS = {
  trigger: { channel: "email", providerId: "channel-message-email-imap" },
  payload: { message: { channel: "email", from: "someone@example.com", subject: "Hello", text: "Hi." } },
};

/** Runs of a flow the owner or one of his agents built, by what started them. */
const OWNER_BUILT_RUNS = [
  { label: "a webhook", make: () => runOf({ trigger: "webhook" }) },
  { label: "a trigger", make: () => runOf({ trigger: "trigger" }) },
  { label: "a provider event", make: () => runOf({ trigger: "event" }) },
  { label: "an incoming email (event)", make: () => runOf({ trigger: "event", inputs: EMAIL_INPUTS }) },
  { label: "an incoming email (trigger)", make: () => runOf({ trigger: "trigger", inputs: EMAIL_INPUTS }) },
  { label: "a schedule", make: () => runOf({ trigger: "cron" }) },
  { label: "the owner, with no starter recorded", make: () => runOf({ trigger: "manual" }) },
  { label: "the owner, recorded as starter", make: () => runOf({ trigger: "manual", starterOrigin: "operator" }) },
  {
    label: "a webhook, with the owner recorded as starter",
    make: () => runOf({ trigger: "webhook", starterOrigin: "operator" }),
  },
];

/** Runs that are never marked, whatever path asks. */
const UNMARKED_RUNS = [
  {
    label: "an outside-made flow the owner started",
    make: () => runOf({ trigger: "manual", starterOrigin: "operator", makerOrigin: "contact" }),
  },
  {
    label: "an outside-made flow a webhook started",
    make: () => runOf({ trigger: "webhook", makerOrigin: "contact" }),
  },
  { label: "an app-made flow a schedule started", make: () => runOf({ trigger: "cron", makerOrigin: "api" }) },
  {
    label: "a flow with no recorded maker the owner started",
    make: () => runOf({ trigger: "manual", starterOrigin: "operator", makerOrigin: null }),
  },
  {
    label: "a flow with no recorded maker a webhook started",
    make: () => runOf({ trigger: "webhook", makerOrigin: null }),
  },
  { label: "an owner-built flow an app started", make: () => runOf({ trigger: "manual", starterOrigin: "api" }) },
  {
    label: "an owner-built flow an app started through a webhook",
    make: () => runOf({ trigger: "webhook", starterOrigin: "api" }),
  },
];

describe("callAgent on the rt.ask_agent path", () => {
  it.each(OWNER_BUILT_RUNS)(
    "marks the agent run of an owner-built flow started by $label as the flow's ask, and releases it after",
    async ({ make }) => {
      const run = make();
      const { seen, status } = await doorsSeen(run, ASK_PATH);
      expect(status).toBe("completed");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.door).toEqual(FLOW_ASK);
      expect(cliOwnerRunDoor(seen[0]?.idempotencyKey)).toBeUndefined();
    },
  );

  it.each(UNMARKED_RUNS)("marks nothing for a run of $label", async ({ make }) => {
    const run = make();
    const { seen, status } = await doorsSeen(run, ASK_PATH);
    expect(status).toBe("completed");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.door).toBeUndefined();
  });

  it("marks each attempt under its own key and releases the earlier one before the next starts", async () => {
    const run = runOf({ trigger: "webhook" });
    const { api, seen } = makeSubagentApi({ replies: ["not json", JSON.stringify({ answer: "yes" })] });

    const result = (await callAgent(
      api,
      {
        runId: run.id,
        agentId: "main",
        prompt: "Answer.",
        responseFormat: {
          type: "json_schema",
          name: "answer",
          schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
        },
        maxValidationAttempts: 2,
      },
      ASK_PATH,
    )) as { status: string };

    expect(result.status).toBe("completed");
    expect(seen).toHaveLength(2);
    expect(seen[0]?.idempotencyKey).not.toBe(seen[1]?.idempotencyKey);
    expect(seen.map((request) => request.door)).toEqual([FLOW_ASK, FLOW_ASK]);
    expect(seen[1]?.earlierDoors).toEqual([undefined]);
    for (const request of seen) {
      expect(cliOwnerRunDoor(request.idempotencyKey)).toBeUndefined();
    }
  });

  it("releases the mark when the agent run fails to start", async () => {
    const run = runOf({ trigger: "webhook" });
    const { api, seen } = makeSubagentApi({ runError: new Error("agent unavailable") });

    const result = (await callAgent(api, { runId: run.id, agentId: "main", prompt: "Summarise." }, ASK_PATH)) as {
      status: string;
    };

    expect(result.status).toBe("failed");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.door).toEqual(FLOW_ASK);
    expect(cliOwnerRunDoor(seen[0]?.idempotencyKey)).toBeUndefined();
  });
});

describe("callAgent on the flow.runtime.callAgent path", () => {
  it.each([...OWNER_BUILT_RUNS, ...UNMARKED_RUNS])("marks nothing for a run of $label", async ({ make }) => {
    const run = make();
    for (const opts of CALL_PATHS) {
      const { seen, status } = await doorsSeen(run, opts);
      expect(status).toBe("completed");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.door).toBeUndefined();
    }
  });
});

describe("rt.ask_agent", () => {
  function registeredAskAgent(api: PlayerOnePluginApi) {
    const handlers = new Map<
      string,
      (opts: { params: Record<string, unknown>; respond: (ok: boolean, payload?: unknown) => void }) => Promise<void>
    >();
    const registering = {
      ...api,
      registerGatewayMethod: (method: string, handler: never) => handlers.set(method, handler),
    } as unknown as PlayerOnePluginApi;
    registerAskVerbs(registering);
    const handler = handlers.get("flow.runtime.askAgent");
    if (!handler) {
      throw new Error("flow.runtime.askAgent is not registered");
    }
    return async (params: Record<string, unknown>) => {
      let answer: { ok: boolean; payload?: unknown } | undefined;
      await handler({ params, respond: (ok, payload) => (answer = { ok, payload }) });
      return answer;
    };
  }

  /**
   * `flow.runtime.askAgent` as the local bridge serves it, after the bridge proved the run's grant and stamped
   * `__grantValidated` (`flowdown/runtime/local-bridge.ts`), or as the gateway serves it, with whatever the caller sends.
   */
  async function askAndWait(
    run: { id: string },
    via: { door: "bridge" } | { door: "gateway"; extra?: Record<string, unknown> } = { door: "bridge" },
  ) {
    const { api, seen } = makeSubagentApi({ replies: [JSON.stringify({ answer: "yes" })] });
    const params = {
      runId: run.id,
      agent: "main",
      prompt: "Is it ready?",
      schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
    };
    let correlationId = "";
    if (via.door === "bridge") {
      registeredAskAgent(api);
      const bridged = getFlowRuntimeLocalBridgeHandlerForTests("flow.runtime.askAgent");
      if (!bridged) {
        throw new Error("flow.runtime.askAgent is not on the local bridge");
      }
      const payload = (await bridged({ ...params, __grantValidated: true })) as { correlationId?: string };
      correlationId = payload?.correlationId ?? "";
    } else {
      const answer = await registeredAskAgent(api)({ ...params, ...via.extra });
      expect(answer?.ok).toBe(true);
      correlationId = (answer?.payload as { correlationId?: string } | undefined)?.correlationId ?? "";
    }
    await vi.waitFor(() => {
      const ask = getAskByCorrelationId(correlationId);
      expect(ask && isTerminalAskStatus(ask.status)).toBe(true);
    });
    return { seen, status: getAskByCorrelationId(correlationId)?.status };
  }

  // The same run is not marked on flow.runtime.callAgent, so the mark here shows the ask path asks as the flow's ask.
  it("marks the agent run of an owner-built flow a webhook started as the flow's ask", async () => {
    const run = runOf({ trigger: "webhook" });
    const { seen, status } = await askAndWait(run);
    expect(status).toBe("completed");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.door).toEqual(FLOW_ASK);
    expect(cliOwnerRunDoor(seen[0]?.idempotencyKey)).toBeUndefined();
  });

  it.each([
    ["with no grant", {}],
    ["stating the bridge's proof itself", { __grantValidated: true }],
  ])("marks nothing for a gateway caller asking for an owner-built flow's run %s", async (_, extra) => {
    const run = runOf({ trigger: "webhook" });
    const { seen } = await askAndWait(run, { door: "gateway", extra });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.door).toBeUndefined();
  });

  it("marks nothing for the agent run of an outside-made flow a webhook started", async () => {
    const run = runOf({ trigger: "webhook", makerOrigin: "contact" });
    const { seen } = await askAndWait(run);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.door).toBeUndefined();
  });
});
