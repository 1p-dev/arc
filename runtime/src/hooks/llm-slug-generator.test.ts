import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel } from "../../test/helpers/models.js";
import { onAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";

const mocks = vi.hoisted(() => ({
  runEmbeddedPiAgent: vi.fn(),
  // The router's default for the agent: a fixture model, or none (no provider connected).
  defaultModel: undefined as { provider: string; model: string } | undefined,
}));

vi.mock("../agents/agent-scope.js", () => ({
  resolveDefaultAgentId: () => "main",
  resolveAgentWorkspaceDir: () => "workspace",
  resolveAgentDir: () => "agent",
}));
vi.mock("../agents/model-selection.js", () => ({
  resolveDefaultModelForAgent: () => mocks.defaultModel,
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
  const model = fixtureModel("api-flagship");
  mocks.defaultModel = { provider: model.provider, model: model.id };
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

  it("asks nothing when the router has no model (no provider connected)", async () => {
    mocks.defaultModel = undefined;

    await expect(generateSlugViaLLM({ sessionContent: "hello", cfg: {} })).resolves.toBeNull();

    expect(mocks.runEmbeddedPiAgent).not.toHaveBeenCalled();
  });

  it("runs on the router's default model for the agent", async () => {
    const model = fixtureModel("api-flagship");
    mocks.runEmbeddedPiAgent.mockResolvedValue({ payloads: [{ text: "vendor-pitch" }] });

    await expect(generateSlugViaLLM({ sessionContent: "hello", cfg: {} })).resolves.toBe("vendor-pitch");

    expect(mocks.runEmbeddedPiAgent).toHaveBeenCalledWith(
      expect.objectContaining({ provider: model.provider, model: model.id }),
    );
  });
});
