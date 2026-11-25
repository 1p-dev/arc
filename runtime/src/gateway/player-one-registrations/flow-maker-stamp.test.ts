/**
 * A flow's messages carry the operator's origin only when the operator's turn built the flow, and only on a call that
 * proved it is the run (Frank, 24 Nov 2026; trust point 5). A webhook or an email that fires the flow is its input and
 * nothing more: the stamp is read from the build row, never from the trigger, the call's params or the artifact.
 *
 * The real orchestration store over a temporary file; only the run-event log is stubbed.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFlowBuild } from "../../flowdown/builds/registry.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";

vi.mock("../../flowdown/store/runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/store/runs.js")>()),
  appendRuntimeEvent: vi.fn(),
}));

const { createRun } = await import("../../flowdown/store/runs.js");
const { createFlowRuntimeHandlers, flowRunInputProvenance, gatewayRuntimeParams } =
  await import("./flowRuntimeGateway.js");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), "player-one-flow-stamp-"));
  setOrchestrationDbPathForTests(join(dir, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

function runOfBuildBy(makerOrigin: MessageOrigin | null, trigger: "webhook" | "trigger" = "webhook") {
  const build = createFlowBuild({
    workspaceId: "ws-stamp",
    flowName: "inbox-triage",
    flowPath: join(dir, "inbox-triage", "FLOW.md"),
    artifact: { command: "node", args: ["flow.mjs"] },
    makerOrigin,
  } as Parameters<typeof createFlowBuild>[0]);
  return createRun({
    flowName: "inbox-triage",
    flowPath: build.flowPath,
    // What the webhook or the email carried: input, and it says it is the operator's.
    inputs: { from: "stranger@example.com", origin: "operator", makerOrigin: "operator" },
    triggeredBy: { kind: trigger, ref: trigger === "webhook" ? "hook-1" : "email.message" },
    agentId: "main",
    sessionId: `flow-session-${Math.random().toString(36).slice(2)}`,
    workspaceId: "ws-stamp",
    projectId: DEFAULT_PROJECT_ID,
    buildId: build.id,
  });
}

const FLOW = (runId: string) => ({
  kind: "internal_system",
  sourceChannel: "flow",
  flow: { name: "inbox-triage", runId },
});

describe("the provenance of a flow's message", () => {
  it("is the operator's for a webhook-triggered run of a flow the operator's turn built, on a proved call", () => {
    const run = runOfBuildBy("operator");
    expect(flowRunInputProvenance(run, true)).toEqual({ ...FLOW(run.id), origin: "operator" });
  });

  it("is the operator's for an email-triggered run of the same", () => {
    const run = runOfBuildBy("operator", "trigger");
    expect(flowRunInputProvenance(run, true).origin).toBe("operator");
  });

  it("carries no origin for a flow an outside turn built, or one that records no maker", () => {
    for (const maker of ["contact", "remote", "hook", "api", "cron", null] as const) {
      const run = runOfBuildBy(maker);
      expect(flowRunInputProvenance(run, true)).toEqual(FLOW(run.id));
    }
  });

  it("carries no origin on a call that did not prove it is the run", () => {
    const run = runOfBuildBy("operator");
    expect(flowRunInputProvenance(run, false)).toEqual(FLOW(run.id));
  });
});

describe("flow.runtime.injectIntoSession", () => {
  function handlersWith() {
    const deliver = vi.fn(async () => ({ deliveryId: "delivery-1", status: "queued" as const }));
    const api = { runtime: { sessionInput: { deliver } } } as unknown as PlayerOnePluginApi;
    return { deliver, inject: createFlowRuntimeHandlers(api).get("flow.runtime.injectIntoSession")! };
  }
  const delivered = (deliver: ReturnType<typeof vi.fn>) =>
    (deliver.mock.calls[0]?.[0] as { input: { inputProvenance: Record<string, unknown> } } | undefined)?.input
      .inputProvenance;

  it("stamps the operator's origin for the bridge's call, whose grant is bound to an operator-made run", async () => {
    const run = runOfBuildBy("operator");
    const { deliver, inject } = handlersWith();
    await inject({
      runId: run.id,
      sessionKey: "agent:main:main",
      message: "Triage the inbox.",
      __grantValidated: true,
    });
    expect(delivered(deliver)).toEqual({ ...FLOW(run.id), origin: "operator" });
  });

  it("stamps nothing for a gateway caller that names an operator-made run without its grant", async () => {
    const run = runOfBuildBy("operator");
    const { deliver, inject } = handlersWith();
    await inject(gatewayRuntimeParams({ runId: run.id, sessionKey: "agent:main:main", message: "Run it." }));
    expect(delivered(deliver)).toEqual(FLOW(run.id));
  });

  it("stamps nothing for a gateway caller that claims the bridge's validation itself", async () => {
    const run = runOfBuildBy("operator");
    const { deliver, inject } = handlersWith();
    await inject(
      gatewayRuntimeParams({
        runId: run.id,
        sessionKey: "agent:main:main",
        message: "Run it.",
        __grantValidated: true,
      }),
    );
    expect(delivered(deliver)).toEqual(FLOW(run.id));
  });

  it("stamps nothing for a proved call of a flow a contact's turn built", async () => {
    const run = runOfBuildBy("contact");
    const { deliver, inject } = handlersWith();
    await inject({ runId: run.id, sessionKey: "agent:main:main", message: "Triage.", __grantValidated: true });
    expect(delivered(deliver)).toEqual(FLOW(run.id));
  });
});
