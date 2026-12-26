import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArcRunRefusedError } from "../../agents/harness-permissions/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  clearFastTestEnv,
  isCliProviderMock,
  loadRunCronIsolatedAgentTurn,
  mockRunCronFallbackPassthrough,
  resetRunCronIsolatedAgentTurnHarness,
  resolveDeliveryTargetMock,
  restoreFastTestEnv,
  runCliAgentMock,
  runEmbeddedPiAgentMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

function makeParams(onActed = vi.fn()) {
  return {
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    deps: {} as never,
    job: {
      id: "settings-run",
      name: "Send invoices",
      schedule: { kind: "at", at: "2026-11-27T00:26:25.000Z" },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "send the invoices" },
      delivery: { mode: "none" },
      agentId: "main",
    } as never,
    message: "send the invoices",
    sessionKey: "cron:settings-run",
    onActed,
  };
}

type EmbeddedParams = { onAgentEvent?: (event: { stream: string; data: Record<string, unknown> }) => void };

describe("runCronIsolatedAgentTurn when the agent's settings cannot be read", () => {
  let previousFastTestEnv: string | undefined;
  let dir = "";
  const settingsUnreadable = () => setPlayerOneDbPathForTests(path.join(dir, "not-a-database"));

  beforeEach(() => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    mockRunCronFallbackPassthrough();
    resolveDeliveryTargetMock.mockResolvedValue({ channel: "webchat", to: undefined, accountId: undefined });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-run-settings-"));
    fs.mkdirSync(path.join(dir, "not-a-database"));
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
  });

  afterEach(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
    restoreFastTestEnv(previousFastTestEnv);
  });

  it("starts nothing and says that is why", async () => {
    settingsUnreadable();
    const result = await runCronIsolatedAgentTurn(makeParams());
    expect(result).toMatchObject({ status: "error", errorKind: "agent-settings-unreadable" });
    expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
  });

  const runnerRefusal = () =>
    new ArcRunRefusedError({
      allowed: false,
      code: "harness_settings_unreadable",
      agentId: "main",
      error: "Could not read main's harness settings.",
      readFailed: true,
    });

  // The settings can be read again by the time the refusal is looked at: it is still the reason.
  it.each([
    ["refuses the run before it starts", runnerRefusal],
    ["refuses every model of the walk", () => new Error("All models failed (2)", { cause: runnerRefusal() })],
  ])("says so too when the runner %s", async (_, refusal) => {
    runEmbeddedPiAgentMock.mockImplementation(async () => {
      throw refusal();
    });
    const onActed = vi.fn();
    const result = await runCronIsolatedAgentTurn(makeParams(onActed));
    expect(result).toMatchObject({ status: "error", errorKind: "agent-settings-unreadable" });
    expect(onActed).not.toHaveBeenCalled();
  });

  it("does not count a command-line backend's run as acting when it is refused as it starts", async () => {
    isCliProviderMock.mockReturnValue(true);
    runWithModelFallbackMock.mockImplementation(async ({ provider, model, run }) => {
      settingsUnreadable();
      return { result: await run(provider, model), provider, model, attempts: [] };
    });
    const onActed = vi.fn();
    const result = await runCronIsolatedAgentTurn(makeParams(onActed));
    expect(result).toMatchObject({ status: "error", errorKind: "agent-settings-unreadable" });
    expect(runCliAgentMock).not.toHaveBeenCalled();
    expect(onActed).not.toHaveBeenCalled();
  });

  it("control: a run that had started and then failed is an ordinary failure", async () => {
    runEmbeddedPiAgentMock.mockImplementation(async (params: EmbeddedParams) => {
      params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
      throw new Error("the model stopped answering", { cause: runnerRefusal() });
    });
    const result = await runCronIsolatedAgentTurn(makeParams());
    expect(result.status).toBe("error");
    expect(result.errorKind).toBeUndefined();
    expect(result.error).toContain("the model stopped answering");
  });
});
