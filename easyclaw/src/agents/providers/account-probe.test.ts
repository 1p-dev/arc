import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onAgentEvent, resetAgentEventsForTest } from "../../infra/agent-events.js";
import { FailoverError } from "../failover-error.js";

const mocks = vi.hoisted(() => ({
  root: "",
  runEmbeddedPiAgent: vi.fn(),
}));

vi.mock("../agent-paths.js", () => ({
  resolveOpenClawAgentDir: () => path.join(mocks.root, "agent"),
}));
vi.mock("../agent-scope.js", () => ({
  resolveDefaultAgentId: () => "main",
  resolveAgentWorkspaceDir: () => path.join(mocks.root, "workspace"),
}));
vi.mock("../workspace.js", () => ({
  resolveDefaultAgentWorkspaceDir: () => path.join(mocks.root, "workspace-fallback"),
}));
vi.mock("../../config/sessions/paths.js", () => ({
  resolveSessionTranscriptsDirForAgent: () => path.join(mocks.root, "sessions"),
  resolveSessionTranscriptPath: (sessionId: string) =>
    path.join(mocks.root, "sessions", `${sessionId}.jsonl`),
}));
vi.mock("../pi-embedded.js", () => ({
  runEmbeddedPiAgent: mocks.runEmbeddedPiAgent,
}));

import { probeProviderAccount } from "./account-probe.js";

beforeEach(() => {
  resetAgentEventsForTest();
  mocks.root = fs.mkdtempSync(path.join(os.tmpdir(), "provider-account-probe-"));
  mocks.runEmbeddedPiAgent.mockReset();
  mocks.runEmbeddedPiAgent.mockResolvedValue({});
});

afterEach(() => {
  resetAgentEventsForTest();
  fs.rmSync(mocks.root, { recursive: true, force: true });
});

describe("probeProviderAccount", () => {
  it("isolates the account and raises a too-small output allowance to the portable minimum", async () => {
    const result = await probeProviderAccount({
      config: {},
      provider: "zai",
      model: "glm-5.2",
      profileId: "zai:default",
      timeoutMs: 5_000,
      maxTokens: 8,
    });

    expect(result.status).toBe("ok");
    expect(mocks.runEmbeddedPiAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        authProfileId: "zai:default",
        authProfileProbe: true,
        disableTools: true,
        skillsSnapshot: { prompt: "", skills: [], resolvedSkills: [] },
        provider: "zai",
        model: "glm-5.2",
        streamParams: { maxTokens: 16 },
      }),
    );
  });

  it("returns the exact router reason as structured data", async () => {
    mocks.runEmbeddedPiAgent.mockRejectedValue(
      new FailoverError("429 Insufficient balance. Please recharge.", {
        reason: "billing",
        provider: "zai",
        model: "glm-5.2",
      }),
    );

    const result = await probeProviderAccount({
      config: {},
      provider: "zai",
      model: "glm-5.2",
      profileId: "zai:default",
      timeoutMs: 5_000,
      maxTokens: 8,
    });

    expect(result).toMatchObject({
      status: "billing",
      reason: "billing",
      error: "429 Insufficient balance. Please recharge.",
    });
  });

  it("closes lifecycle when a directly owned probe handles a thrown failure", async () => {
    const phases: unknown[] = [];
    const stop = onAgentEvent((event) => {
      if (event.runId.startsWith("probe-")) {
        phases.push(event.data.phase);
      }
    });
    mocks.runEmbeddedPiAgent.mockRejectedValue(
      new FailoverError("request failed", {
        reason: "rate_limit",
        provider: "zai",
        model: "glm-5.2",
      }),
    );

    await probeProviderAccount({
      config: {},
      provider: "zai",
      model: "glm-5.2",
      timeoutMs: 5_000,
      maxTokens: 16,
    });
    stop();

    expect(phases).toEqual(["error"]);
  });

  it("fails closed when the runner resolves with an error payload", async () => {
    mocks.runEmbeddedPiAgent.mockResolvedValue({
      payloads: [{ text: "LLM request timed out.", isError: true }],
      meta: { stopReason: "timeout" },
    });

    const result = await probeProviderAccount({
      config: {},
      provider: "zai",
      model: "glm-5.2",
      timeoutMs: 5_000,
      maxTokens: 8,
    });

    expect(result).toMatchObject({
      status: "timeout",
      reason: "timeout",
    });
  });
});
