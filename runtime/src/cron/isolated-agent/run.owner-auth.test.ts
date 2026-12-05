import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../../agents/test-helpers/fast-coding-tools.js";
import { resolveAttemptPromptOptions } from "../../agents/pi-embedded-runner/run/attempt-prompt-isolation.js";
import { createPlayerOneCodingTools } from "../../agents/pi-tools.js";
import { inputProvenanceAllowsCommands, type InputProvenance } from "../../sessions/input-provenance.js";
import {
  clearFastTestEnv,
  ensureAgentWorkspaceMock,
  loadRunCronIsolatedAgentTurn,
  resetRunCronIsolatedAgentTurnHarness,
  resolveDeliveryTargetMock,
  resolveCronSessionMock,
  restoreFastTestEnv,
  runEmbeddedPiAgentMock,
  runWithModelFallbackMock,
  upsertSessionStoreEntryMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

function makeJob(agentId = "main") {
  return {
    id: "owner-auth",
    name: "Owner Auth",
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    payload: { kind: "agentTurn", message: "check owner tools" },
    delivery: { mode: "none" },
    agentId,
  } as never;
}

function makeParams() {
  return {
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    deps: {} as never,
    job: makeJob(),
    message: "check owner tools",
    sessionKey: "cron:owner-auth",
  };
}

describe("runCronIsolatedAgentTurn owner auth", () => {
  let previousFastTestEnv: string | undefined;

  beforeEach(() => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    resolveDeliveryTargetMock.mockResolvedValue({
      channel: "telegram",
      to: "123",
      accountId: undefined,
      error: undefined,
    });
    runWithModelFallbackMock.mockImplementation(async ({ provider, model, run }) => {
      const result = await run(provider, model);
      return { result, provider, model, attempts: [] };
    });
  });

  afterEach(() => {
    restoreFastTestEnv(previousFastTestEnv);
  });

  it("passes senderIsOwner=true to isolated cron agent runs", async () => {
    await runCronIsolatedAgentTurn(makeParams());

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    const senderIsOwner = runEmbeddedPiAgentMock.mock.calls[0]?.[0]?.senderIsOwner;
    expect(senderIsOwner).toBe(true);

    const toolNames = createPlayerOneCodingTools({ senderIsOwner }).map((tool) => tool.name);
    expect(toolNames).toContain("oc_cron");
    expect(toolNames).toContain("gateway");
  });

  it("rejects a stale job for an unregistered agent before any run starts", async () => {
    const result = await runCronIsolatedAgentTurn({
      ...makeParams(),
      cfg: { agents: { list: [{ id: "main" }] } },
      agentId: "main",
      job: makeJob("ghost"),
    });

    expect(result).toEqual({
      status: "error",
      error: 'cron isolated run unknown agent id "ghost"',
    });
    expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
    expect(ensureAgentWorkspaceMock).not.toHaveBeenCalled();
    expect(resolveCronSessionMock).not.toHaveBeenCalled();
    expect(upsertSessionStoreEntryMock).not.toHaveBeenCalled();
    expect(runWithModelFallbackMock).not.toHaveBeenCalled();
  });

  it("rejects an invalid persisted agent id before any run starts", async () => {
    const result = await runCronIsolatedAgentTurn({
      ...makeParams(),
      job: makeJob("../../"),
    });

    expect(result).toEqual({
      status: "error",
      error: 'cron isolated run invalid agent id "../../"',
    });
    expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
    expect(ensureAgentWorkspaceMock).not.toHaveBeenCalled();
    expect(resolveCronSessionMock).not.toHaveBeenCalled();
    expect(upsertSessionStoreEntryMock).not.toHaveBeenCalled();
  });

  it("keeps Engram behind its coordinator admission", async () => {
    const result = await runCronIsolatedAgentTurn({
      ...makeParams(),
      cfg: { agents: { list: [{ id: "main" }, { id: "engram" }] } },
      agentId: "main",
      job: makeJob("engram"),
    });

    expect(result).toEqual({
      status: "error",
      error: "engram_coordinator_admission_required",
    });
    expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
  });

  it("does not schedule work through the passthrough HTTP relay", async () => {
    const result = await runCronIsolatedAgentTurn({
      ...makeParams(),
      cfg: { agents: { list: [{ id: "main" }, { id: "passthrough" }] } },
      job: makeJob("passthrough"),
    });

    expect(result).toEqual({
      status: "error",
      error: 'cron isolated run unknown agent id "passthrough"',
    });
    expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
  });

  it("combines the cron abort with the fallback candidate timeout signal", async () => {
    const caller = new AbortController();
    const candidate = new AbortController();
    runWithModelFallbackMock.mockImplementationOnce(async ({ provider, model, run }) => {
      const result = await run(provider, model, { signal: candidate.signal });
      return { result, provider, model, attempts: [] };
    });

    await runCronIsolatedAgentTurn({ ...makeParams(), abortSignal: caller.signal });
    const embeddedSignal = runEmbeddedPiAgentMock.mock.calls[0]?.[0]?.abortSignal as AbortSignal | undefined;
    candidate.abort("candidate_timeout");

    expect(embeddedSignal).toBeDefined();
    expect(embeddedSignal).not.toBe(caller.signal);
    expect(embeddedSignal?.aborted).toBe(true);
    expect(embeddedSignal?.reason).toBe("candidate_timeout");
    expect(caller.signal.aborted).toBe(false);
  });

  it("stamps internal_system provenance on isolated cron runs so Pi slash expansion stays off (T-1205 P2)", async () => {
    const operatorJob = {
      ...(makeJob() as object),
      payload: { kind: "agentTurn", message: "/skill:secret run this", origin: "operator" },
    } as never;

    await runCronIsolatedAgentTurn({
      ...makeParams(),
      job: operatorJob,
      message: "/skill:secret run this",
    });

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    const call = runEmbeddedPiAgentMock.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
      messageOrigin?: string;
      inputProvenance?: InputProvenance;
    };
    expect(call?.senderIsOwner).toBe(true);
    expect(call?.messageOrigin).toBe("operator");
    expect(call?.inputProvenance).toEqual({
      kind: "internal_system",
      sourceChannel: "cron",
      sourceTool: "cron.isolated_agent",
      origin: "operator",
    });
    expect(inputProvenanceAllowsCommands(call?.inputProvenance)).toBe(false);
    expect(resolveAttemptPromptOptions({ inputProvenance: call?.inputProvenance, images: [] })).toEqual({
      expandPromptTemplates: false,
    });
  });

  it("stamps internal_system hook provenance on webhook isolated runs so Pi slash expansion stays off (T-1205 P2)", async () => {
    await runCronIsolatedAgentTurn({
      ...makeParams(),
      message: "/skill:secret from webhook",
      messageOrigin: "hook",
    });

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    const call = runEmbeddedPiAgentMock.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
      messageOrigin?: string;
      inputProvenance?: InputProvenance;
    };
    expect(call?.messageOrigin).toBe("hook");
    expect(call?.inputProvenance).toEqual({
      kind: "internal_system",
      sourceChannel: "hook",
      sourceTool: "gateway.hooks.agent",
      origin: "hook",
    });
    expect(inputProvenanceAllowsCommands(call?.inputProvenance)).toBe(false);
    expect(resolveAttemptPromptOptions({ inputProvenance: call?.inputProvenance, images: [] })).toEqual({
      expandPromptTemplates: false,
    });
  });
});
