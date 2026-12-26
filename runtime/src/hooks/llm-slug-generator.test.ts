import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel } from "../../test/helpers/models.js";
import { createProjectPoolFixture } from "../../test/helpers/project-pools.js";
import { onAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";

const mocks = vi.hoisted(() => ({
  runEmbeddedPiAgent: vi.fn(),
  // The router's model for the job: a fixture model, or none (no provider connected).
  defaultModel: undefined as { provider: string; model: string } | undefined,
  // The level its route entry carries, when it carries one.
  thinking: undefined as string | undefined,
  profileId: undefined as string | undefined,
  allowedProfileIds: undefined as string[] | undefined,
  resolveModelForJob: vi.fn(),
}));

vi.mock("../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-scope.js")>()),
  resolveDefaultAgentId: () => "main",
  resolveAgentWorkspaceDir: () => "workspace",
  resolveAgentDir: () => "agent",
}));
vi.mock("../agents/model-selection.js", () => ({
  resolveModelForJob: (params: unknown) => {
    mocks.resolveModelForJob(params);
    return mocks.defaultModel
      ? {
          ref: mocks.defaultModel,
          ...(mocks.thinking ? { thinking: mocks.thinking } : {}),
          ...(mocks.profileId ? { profileId: mocks.profileId } : {}),
          ...(mocks.allowedProfileIds ? { allowedProfileIds: mocks.allowedProfileIds } : {}),
        }
      : undefined;
  },
}));
vi.mock("../agents/pi-embedded.js", () => ({
  runEmbeddedPiAgent: mocks.runEmbeddedPiAgent,
}));
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { getPlayerOneDb } from "../player-one-db/database.js";
import { setSessionProjectId } from "../projects/store.js";
import { generateSlugViaLLM } from "./llm-slug-generator.js";

beforeEach(() => {
  resetAgentEventsForTest();
  mocks.runEmbeddedPiAgent.mockReset();
  mocks.resolveModelForJob.mockReset();
  mocks.thinking = undefined;
  mocks.profileId = undefined;
  mocks.allowedProfileIds = undefined;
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

  it("runs on the cheap model the router picks for the job, on its own temporary session", async () => {
    const model = fixtureModel("api-flagship");
    mocks.runEmbeddedPiAgent.mockResolvedValue({ payloads: [{ text: "vendor-pitch" }] });

    await expect(generateSlugViaLLM({ sessionContent: "hello", cfg: {} })).resolves.toBe("vendor-pitch");

    expect(mocks.resolveModelForJob).toHaveBeenCalledWith({
      cfg: {},
      agentId: "main",
      need: "cheap",
      attended: false,
      resolvedPool: { poolId: "default", source: "default" },
    });
    expect(mocks.runEmbeddedPiAgent).toHaveBeenCalledWith(
      expect.objectContaining({ provider: model.provider, model: model.id, sessionKey: "temp:slug-generator" }),
    );
    expect(mocks.runEmbeddedPiAgent.mock.calls[0]?.[0]).not.toHaveProperty("thinkLevel");
  });

  it("runs at the level the pick's route entry carries", async () => {
    mocks.thinking = "low";
    mocks.runEmbeddedPiAgent.mockResolvedValue({ payloads: [{ text: "vendor-pitch" }] });

    await generateSlugViaLLM({ sessionContent: "hello", cfg: {} });

    expect(mocks.runEmbeddedPiAgent).toHaveBeenCalledWith(expect.objectContaining({ thinkLevel: "low" }));
  });

  it("forwards payer-affinity profileId and allowedProfileIds from resolveModelForJob", async () => {
    mocks.profileId = "anthropic:via:cliproxy:a1";
    mocks.allowedProfileIds = ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"];
    mocks.runEmbeddedPiAgent.mockResolvedValue({ payloads: [{ text: "payer-slug" }] });

    await expect(generateSlugViaLLM({ sessionContent: "hello", cfg: {} })).resolves.toBe("payer-slug");

    expect(mocks.runEmbeddedPiAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        authProfileId: "anthropic:via:cliproxy:a1",
        authProfileIdSource: "auto",
        allowedProfileIds: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      }),
    );
  });

  it("asks nothing when the pools the chat's project allows cannot be read", async () => {
    const pools = createProjectPoolFixture();
    pools.setUp();
    try {
      const sessionKey = "agent:main:slug-chat";
      setSessionProjectId(sessionKey, pools.pooledProjectId);
      getPlayerOneDb()
        .prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?")
        .run("[", pools.pooledProjectId);

      await expect(generateSlugViaLLM({ sessionContent: "hello", cfg: {}, sessionKey })).resolves.toBeNull();

      expect(mocks.resolveModelForJob).not.toHaveBeenCalled();
      expect(mocks.runEmbeddedPiAgent).not.toHaveBeenCalled();
    } finally {
      pools.tearDown();
    }
  });

  it("asks nothing when the chat's project cannot be read", async () => {
    const pools = createProjectPoolFixture();
    pools.setUp();
    try {
      const sessionKey = "agent:main:slug-chat";
      setSessionProjectId(sessionKey, pools.pooledProjectId);
      getPlayerOneDb().exec("DROP TABLE session_projects");

      await expect(generateSlugViaLLM({ sessionContent: "hello", cfg: {}, sessionKey })).resolves.toBeNull();

      expect(mocks.resolveModelForJob).not.toHaveBeenCalled();
      expect(mocks.runEmbeddedPiAgent).not.toHaveBeenCalled();
    } finally {
      pools.tearDown();
    }
  });

  it("threads poolId into resolveModelForJob and runEmbeddedPiAgent alongside allowedProfileIds", async () => {
    mocks.profileId = "anthropic:via:cliproxy:b1";
    mocks.allowedProfileIds = ["anthropic:via:cliproxy:b1"];
    mocks.runEmbeddedPiAgent.mockResolvedValue({ payloads: [{ text: "pooled-slug" }] });

    await expect(
      generateSlugViaLLM({
        sessionContent: "hello",
        cfg: {},
        agentId: "main",
        sessionRow: { poolId: "pool-client-b", poolAssignedBy: "operator" },
      }),
    ).resolves.toBe("pooled-slug");

    expect(mocks.resolveModelForJob).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "main",
        need: "cheap",
        attended: false,
        poolId: "pool-client-b",
        // As resolved, with its source, so the job never judges the operator's pick again: in a project with no
        // pool settings a bare pool other than Default Pool would be ignored there.
        resolvedPool: { poolId: "pool-client-b", source: "session_explicit" },
      }),
    );
    expect(mocks.runEmbeddedPiAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: "pool-client-b",
        allowedProfileIds: ["anthropic:via:cliproxy:b1"],
      }),
    );
  });
});
