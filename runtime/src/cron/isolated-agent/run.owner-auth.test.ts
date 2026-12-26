import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../../agents/test-helpers/fast-coding-tools.js";
import { resolveAttemptPromptOptions } from "../../agents/pi-embedded-runner/run/attempt-prompt-isolation.js";
import { createPlayerOneCodingTools } from "../../agents/pi-tools.js";
import { isOwnerOnlyToolName } from "../../agents/tools/policy/owner-only.js";
import { gateToolLoad } from "../../agents/tools/policy/tools-load-gate.js";
import { inputProvenanceAllowsCommands, type InputProvenance } from "../../sessions/input-provenance.js";
import {
  clearFastTestEnv,
  compactEmbeddedPiSessionMock,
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

  it("passes senderIsOwner=true to operator-scheduled isolated cron agent runs", async () => {
    const operatorJob = {
      ...(makeJob() as object),
      payload: { kind: "agentTurn", message: "check owner tools", origin: "operator" },
    } as never;
    await runCronIsolatedAgentTurn({ ...makeParams(), job: operatorJob });

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    const senderIsOwner = runEmbeddedPiAgentMock.mock.calls[0]?.[0]?.senderIsOwner;
    expect(senderIsOwner).toBe(true);

    const toolNames = createPlayerOneCodingTools({ senderIsOwner }).map((tool) => tool.name);
    expect(toolNames).toContain("oc_cron");
    expect(toolNames).toContain("gateway");
  });

  it("hands the account the route names to the compaction before a model", async () => {
    const routeAccount = { profileId: "anthropic:named", onRemoved: () => {} };
    runWithModelFallbackMock.mockImplementationOnce(async ({ provider, model, run, beforeUndersizedCandidate }) => {
      await beforeUndersizedCandidate?.({
        provider,
        model,
        allowedProfileIds: ["anthropic:named"],
        routeAccount,
        contextWindowTokens: 32_000,
      });
      return { result: await run(provider, model), provider, model, attempts: [] };
    });

    await runCronIsolatedAgentTurn(makeParams());

    expect(compactEmbeddedPiSessionMock.mock.calls[0]?.[0]).toMatchObject({ routeAccount });
  });

  it("drops senderIsOwner on cron jobs with explicit outside origin='cron' (T-1211 F1)", async () => {
    const outsideCronJob = {
      ...(makeJob() as object),
      payload: { kind: "agentTurn", message: "imported unapproved job", origin: "cron" },
    } as never;

    runWithModelFallbackMock.mockImplementationOnce(async ({ provider, model, run, beforeUndersizedCandidate }) => {
      await beforeUndersizedCandidate?.({ provider, model, contextWindowTokens: 32_000 });
      const result = await run(provider, model);
      return { result, provider, model, attempts: [] };
    });

    await runCronIsolatedAgentTurn({
      ...makeParams(),
      job: outsideCronJob,
      sessionKey: "cron:imported-outside",
    });

    const runCall = runEmbeddedPiAgentMock.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
      messageOrigin?: string;
    };
    const compactCall = compactEmbeddedPiSessionMock.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
    };
    expect(runCall?.messageOrigin).toBe("cron");
    expect(runCall?.senderIsOwner).toBe(false);
    expect(compactCall?.senderIsOwner).toBe(false);

    const toolNames = createPlayerOneCodingTools({ senderIsOwner: runCall?.senderIsOwner }).map((tool) => tool.name);
    expect(toolNames).not.toContain("oc_cron");
    expect(toolNames).not.toContain("gateway");

    const loadGate = gateToolLoad({
      names: ["oc_cron", "gateway", "webhook", "read"],
      agentId: "main",
      allowlist: null,
      isOwner: runCall?.senderIsOwner === true,
      isOwnerOnly: isOwnerOnlyToolName,
    });
    expect(loadGate.ownerOnly).toEqual(["oc_cron", "gateway", "webhook"]);
    expect(loadGate.permitted).toEqual(["read"]);
  });

  it("drops senderIsOwner on unstamped cron jobs with no recorded maker (T-1211 F1)", async () => {
    runWithModelFallbackMock.mockImplementationOnce(async ({ provider, model, run, beforeUndersizedCandidate }) => {
      await beforeUndersizedCandidate?.({ provider, model, contextWindowTokens: 32_000 });
      const result = await run(provider, model);
      return { result, provider, model, attempts: [] };
    });

    await runCronIsolatedAgentTurn(makeParams());

    const runCall = runEmbeddedPiAgentMock.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
      messageOrigin?: string;
    };
    const compactCall = compactEmbeddedPiSessionMock.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
    };
    expect(runCall?.messageOrigin).toBe("cron");
    expect(runCall?.senderIsOwner).toBe(false);
    expect(compactCall?.senderIsOwner).toBe(false);

    const toolNames = createPlayerOneCodingTools({ senderIsOwner: runCall?.senderIsOwner }).map((tool) => tool.name);
    expect(toolNames).not.toContain("oc_cron");
    expect(toolNames).not.toContain("gateway");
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
    expect(call?.senderIsOwner).toBe(false);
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

  it("drops senderIsOwner on hook turns (direct, mapping, gmail preset, registry webhook) for both run and fallback compaction, and strips owner-only tools (T-1211)", async () => {
    const hookCases = [
      {
        label: "direct /hooks/agent",
        params: {
          ...makeParams(),
          sessionKey: "hook:direct-1",
          messageOrigin: "hook" as const,
          job: {
            ...(makeJob() as object),
            payload: { kind: "agentTurn", message: "direct webhook", externalContentSource: "webhook" },
          } as never,
        },
      },
      {
        label: "mapping hook",
        params: {
          ...makeParams(),
          sessionKey: "agent:main:hook:mapping-alerts",
          messageOrigin: "hook" as const,
          hookSourceId: "mapping:alerts",
          job: {
            ...(makeJob() as object),
            payload: { kind: "agentTurn", message: "mapped alert", externalContentSource: "webhook" },
          } as never,
        },
      },
      {
        label: "gmail preset hook",
        params: {
          ...makeParams(),
          sessionKey: "hook:gmail:msg-1",
          messageOrigin: "hook" as const,
          job: {
            ...(makeJob() as object),
            payload: { kind: "agentTurn", message: "incoming mail", externalContentSource: "gmail" },
          } as never,
        },
      },
      {
        label: "registry webhook",
        params: {
          ...makeParams(),
          sessionKey: "agent:main:hook:whk-1",
          messageOrigin: "hook" as const,
          hookSourceId: "webhook:whk_4ee1697683f520874409db9f",
          job: {
            ...(makeJob() as object),
            payload: { kind: "agentTurn", message: "registry webhook", externalContentSource: "webhook" },
          } as never,
        },
      },
    ];

    for (const testCase of hookCases) {
      runEmbeddedPiAgentMock.mockClear();
      compactEmbeddedPiSessionMock.mockClear();
      runWithModelFallbackMock.mockImplementationOnce(async ({ provider, model, run, beforeUndersizedCandidate }) => {
        await beforeUndersizedCandidate?.({ provider, model, contextWindowTokens: 32_000 });
        const result = await run(provider, model);
        return { result, provider, model, attempts: [] };
      });

      await runCronIsolatedAgentTurn(testCase.params);

      expect(runEmbeddedPiAgentMock, `${testCase.label}: run`).toHaveBeenCalledTimes(1);
      expect(compactEmbeddedPiSessionMock, `${testCase.label}: compact`).toHaveBeenCalledTimes(1);
      const runCall = runEmbeddedPiAgentMock.mock.calls[0]?.[0] as {
        senderIsOwner?: boolean;
        messageOrigin?: string;
        bashElevated?: unknown;
      };
      const compactCall = compactEmbeddedPiSessionMock.mock.calls[0]?.[0] as {
        senderIsOwner?: boolean;
      };
      expect(runCall?.senderIsOwner, `${testCase.label}: run senderIsOwner`).toBe(false);
      expect(compactCall?.senderIsOwner, `${testCase.label}: compact senderIsOwner`).toBe(false);
      expect(runCall?.messageOrigin, `${testCase.label}: messageOrigin`).toBe("hook");
      expect(runCall?.bashElevated, `${testCase.label}: bashElevated`).toBeUndefined();

      const toolNames = createPlayerOneCodingTools({ senderIsOwner: runCall?.senderIsOwner }).map((tool) => tool.name);
      expect(toolNames, `${testCase.label}: oc_cron stripped`).not.toContain("oc_cron");
      expect(toolNames, `${testCase.label}: gateway stripped`).not.toContain("gateway");

      const loadGate = gateToolLoad({
        names: ["oc_cron", "gateway", "webhook", "read"],
        agentId: "main",
        allowlist: null,
        isOwner: runCall?.senderIsOwner === true,
        isOwnerOnly: isOwnerOnlyToolName,
      });
      expect(loadGate.ownerOnly, `${testCase.label}: tools_load ownerOnly`).toEqual(["oc_cron", "gateway", "webhook"]);
      expect(loadGate.permitted, `${testCase.label}: tools_load permitted`).toEqual(["read"]);
    }
  });

  it("keeps senderIsOwner=true on operator-scheduled cron jobs (run and fallback compaction) while dropping it on contact-made cron jobs (T-1211)", async () => {
    const operatorJob = {
      ...(makeJob() as object),
      payload: { kind: "agentTurn", message: "daily report", origin: "operator" },
    } as never;

    runWithModelFallbackMock.mockImplementationOnce(async ({ provider, model, run, beforeUndersizedCandidate }) => {
      await beforeUndersizedCandidate?.({ provider, model, contextWindowTokens: 32_000 });
      const result = await run(provider, model);
      return { result, provider, model, attempts: [] };
    });

    await runCronIsolatedAgentTurn({
      ...makeParams(),
      job: operatorJob,
      sessionKey: "cron:operator-daily",
    });

    const opRun = runEmbeddedPiAgentMock.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
      messageOrigin?: string;
    };
    const opCompact = compactEmbeddedPiSessionMock.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
    };
    expect(opRun?.messageOrigin).toBe("operator");
    expect(opRun?.senderIsOwner).toBe(true);
    expect(opCompact?.senderIsOwner).toBe(true);
    const opToolNames = createPlayerOneCodingTools({ senderIsOwner: opRun?.senderIsOwner }).map((tool) => tool.name);
    expect(opToolNames).toContain("oc_cron");
    expect(opToolNames).toContain("gateway");

    runEmbeddedPiAgentMock.mockClear();
    compactEmbeddedPiSessionMock.mockClear();
    const contactJob = {
      ...(makeJob() as object),
      payload: { kind: "agentTurn", message: "contact scheduled", origin: "contact" },
    } as never;

    runWithModelFallbackMock.mockImplementationOnce(async ({ provider, model, run, beforeUndersizedCandidate }) => {
      await beforeUndersizedCandidate?.({ provider, model, contextWindowTokens: 32_000 });
      const result = await run(provider, model);
      return { result, provider, model, attempts: [] };
    });

    await runCronIsolatedAgentTurn({
      ...makeParams(),
      job: contactJob,
      sessionKey: "cron:contact-job",
    });

    const contactRun = runEmbeddedPiAgentMock.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
      messageOrigin?: string;
    };
    const contactCompact = compactEmbeddedPiSessionMock.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
    };
    expect(contactRun?.messageOrigin).toBe("contact");
    expect(contactRun?.senderIsOwner).toBe(false);
    expect(contactCompact?.senderIsOwner).toBe(false);
  });

  it("drops senderIsOwner on operator-origin cron jobs when ownerAuthorityWithheld is true", async () => {
    const withheldJob = {
      ...(makeJob() as object),
      payload: {
        kind: "agentTurn",
        message: "scheduled from harness notice turn",
        origin: "operator",
        ownerAuthorityWithheld: true,
      },
    } as never;

    runWithModelFallbackMock.mockImplementationOnce(async ({ provider, model, run, beforeUndersizedCandidate }) => {
      await beforeUndersizedCandidate?.({ provider, model, contextWindowTokens: 32_000 });
      const result = await run(provider, model);
      return { result, provider, model, attempts: [] };
    });

    await runCronIsolatedAgentTurn({
      ...makeParams(),
      job: withheldJob,
      sessionKey: "cron:notice-withheld",
    });

    const runCall = runEmbeddedPiAgentMock.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
      messageOrigin?: string;
      ownerAuthorityWithheld?: boolean;
    };
    const compactCall = compactEmbeddedPiSessionMock.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
    };
    expect(runCall?.messageOrigin).toBe("operator");
    expect(runCall?.senderIsOwner).toBe(false);
    expect(runCall?.ownerAuthorityWithheld).toBe(true);
    expect(compactCall?.senderIsOwner).toBe(false);

    const toolNames = createPlayerOneCodingTools({ senderIsOwner: runCall?.senderIsOwner }).map((tool) => tool.name);
    expect(toolNames).not.toContain("oc_cron");
    expect(toolNames).not.toContain("gateway");
    const loadGate = gateToolLoad({
      names: ["oc_cron", "gateway", "webhook", "read"],
      agentId: "main",
      allowlist: null,
      isOwner: runCall?.senderIsOwner === true,
      isOwnerOnly: isOwnerOnlyToolName,
    });
    expect(loadGate.ownerOnly).toEqual(["oc_cron", "gateway", "webhook"]);
    expect(loadGate.permitted).toEqual(["read"]);
  });

  it("marks scheduled turnContext outside=true for shared group sessions and keeps local cron sessions inside", async () => {
    const cronJob = {
      ...(makeJob() as object),
      payload: { kind: "agentTurn", message: "scheduled check", origin: "cron" },
    } as never;

    await runCronIsolatedAgentTurn({
      ...makeParams(),
      job: cronJob,
      sessionKey: "telegram:group:12345",
    });

    const groupFallbackCall = runWithModelFallbackMock.mock.calls[0]?.[0] as {
      turnContext?: { unattended?: boolean; outside?: boolean };
    };
    expect(groupFallbackCall?.turnContext).toMatchObject({ unattended: true, outside: true });

    await runCronIsolatedAgentTurn({
      ...makeParams(),
      job: cronJob,
      sessionKey: "cron:local-owner",
    });

    const localFallbackCall = runWithModelFallbackMock.mock.calls[1]?.[0] as {
      turnContext?: { unattended?: boolean; outside?: boolean };
    };
    expect(localFallbackCall?.turnContext).toMatchObject({ unattended: true, outside: false });
  });
});
