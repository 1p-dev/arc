import { beforeEach, describe, expect, it, vi } from "vitest";
import { onAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";

const mocks = vi.hoisted(() => ({
  runEmbeddedPiAgent: vi.fn(),
}));

vi.mock("../agents/agent-scope.js", () => ({
  resolveDefaultAgentId: () => "main",
  resolveAgentWorkspaceDir: () => "workspace",
  resolveAgentDir: () => "agent",
  resolveAgentEffectiveModelPrimary: () => "openai/gpt-test",
}));
vi.mock("../agents/pi-embedded.js", () => ({
  runEmbeddedPiAgent: mocks.runEmbeddedPiAgent,
}));
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ error: vi.fn() }),
}));

import { generateSlugViaLLM } from "./llm-slug-generator.js";

beforeEach(() => {
  resetAgentEventsForTest();
  mocks.runEmbeddedPiAgent.mockReset();
});

describe("generateSlugViaLLM lifecycle", () => {
  it("closes lifecycle when its directly owned embedded run throws", async () => {
    const phases: unknown[] = [];
    const stop = onAgentEvent((event) => {
      if (event.runId.startsWith("slug-gen-")) {
        phases.push(event.data.phase);
      }
    });
    mocks.runEmbeddedPiAgent.mockRejectedValue(new Error("provider failed"));

    await expect(generateSlugViaLLM({ sessionContent: "hello", cfg: {} })).resolves.toBeNull();
    stop();

    expect(phases).toEqual(["error"]);
    expect(mocks.runEmbeddedPiAgent).toHaveBeenCalledWith(
      expect.objectContaining({ onAgentEvent: expect.any(Function) }),
    );
  });
});
