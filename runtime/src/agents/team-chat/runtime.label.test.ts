import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";

/**
 * Arc: a position is a teammate label, and a session is given it in the call
 * that creates it. `teammate` start takes `label` as the new session's label;
 * one another session holds refuses the start before a row exists.
 */

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-label-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const config = {
  agents: { list: [{ id: "main" }, { id: "worker" }] },
  tools: { sessions: { visibility: "all" } },
  session: { agentToAgent: { maxPingPongTurns: 7 } },
} as PlayerOneConfig;

type GatewayCall = { method: string; params?: Record<string, unknown> };

function harness(takenLabel?: string) {
  const gateway = vi.fn(async (request: GatewayCall) => {
    if (request.method === "sessions.create" && takenLabel && request.params?.label === takenLabel) {
      throw new Error(`label already in use: ${takenLabel}`);
    }
    return { ok: true };
  });
  const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const execute = createAgentChatRuntime(
    { agentSessionKey: "agent:main:main", config, callGateway: gateway as never },
    { deliverSessionInput, inheritSessionProjectId: vi.fn(() => "default") },
  );
  const created = () =>
    gateway.mock.calls.map(([request]) => request).filter((request) => request.method === "sessions.create");
  return { execute, created, deliverSessionInput, gateway };
}

const start = (extra: Record<string, unknown>) => ({
  action: "start",
  agentId: "worker",
  title: "Release notes",
  message: "Write the release notes.",
  ...extra,
});

describe("teammate action=start gives the new session the label it names", () => {
  it("creates the session under that label", async () => {
    const { execute, created } = harness();
    const result = await execute(start({ label: "  release-notes-writer  " }));

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(created()).toHaveLength(1);
    expect(created()[0].params).toMatchObject({ label: "release-notes-writer", agentId: "worker" });
  });

  it("keeps the generated label when none is named", async () => {
    const { execute, created } = harness();
    await execute(start({}));

    expect(String(created()[0].params?.label)).toMatch(/^team-chat-main-[0-9a-f]{8}$/);
  });

  it("is refused, creating and delivering nothing, when another session holds the label", async () => {
    const { execute, deliverSessionInput, gateway } = harness("release-notes-writer");
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({ status: "error" });
    expect(String((result.details as { error?: unknown }).error)).toContain("label already in use");
    expect(deliverSessionInput).not.toHaveBeenCalled();
    expect(gateway.mock.calls.some(([request]) => request.method === "sessions.patch")).toBe(false);
  });
});

// Arc lane D: a position outlasts the session in it. A start whose label an
// ended session below holds takes it (`label-takeover.ts`), inside the start's
// rollback. The takeover's own rules are pinned in label-takeover.test.ts;
// these pin how start uses its answer.
describe("teammate action=start replacing a session in its position", () => {
  type Takeover = Awaited<ReturnType<typeof import("./label-takeover.js").takeOverEndedLabel>>;

  function takeoverHarness(params: {
    takeover: Takeover;
    createFails?: boolean;
    handOverFails?: boolean;
    options?: Record<string, unknown>;
  }) {
    const operations: string[] = [];
    const gateway = vi.fn(async (request: GatewayCall) => {
      operations.push(request.method);
      if (request.method === "sessions.create" && params.createFails) {
        throw new Error("label already in use: release-notes-writer");
      }
      return { ok: true };
    });
    const restore = vi.fn(async () => {
      operations.push("restore");
    });
    const takeOverLabel = vi.fn(async (_params: Record<string, unknown>) => {
      operations.push("takeover");
      return params.takeover.kind === "taken" ? { ...params.takeover, restore } : params.takeover;
    });
    const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "delivery-1",
      status: "queued" as const,
    }));
    const execute = createAgentChatRuntime(
      { agentSessionKey: "agent:main:main", config, callGateway: gateway as never, ...params.options },
      {
        deliverSessionInput,
        inheritSessionProjectId: vi.fn(() => "default"),
        takeOverLabel: takeOverLabel as never,
        applySessionHandOver: vi.fn(async () =>
          params.handOverFails ? { ok: false as const, message: "pinnedFiles: nope" } : { ok: true as const },
        ) as never,
      },
    );
    return { execute, takeOverLabel, restore, operations, deliverSessionInput };
  }

  const taken = {
    kind: "taken",
    holderKey: "agent:worker:subagent:a2a-old",
    label: "release-notes-writer",
    movedTo: "release-notes-writer~s-old",
    restore: async () => {},
  } as const;

  it("takes the label, creates the new session under it, and says which session it replaced", async () => {
    const { execute, takeOverLabel, restore, operations } = takeoverHarness({ takeover: taken });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({
      status: "accepted",
      replaced: { sessionKey: "agent:worker:subagent:a2a-old", label: "release-notes-writer~s-old" },
    });
    expect(takeOverLabel.mock.calls[0]?.[0]).toMatchObject({
      label: "release-notes-writer",
      callerSessionKey: "agent:main:main",
      newSessionKey: expect.stringMatching(/^agent:worker:subagent:a2a-/),
    });
    // The label is moved aside before the new session is created under it.
    expect(operations.indexOf("takeover")).toBeLessThan(operations.indexOf("sessions.create"));
    expect(operations.indexOf("takeover")).toBeGreaterThan(-1);
    expect(restore).not.toHaveBeenCalled();
  });

  it.each([
    ["a tool built without its run's facts", {}, "children"],
    ["the operator's own run", { sandboxed: false, runId: "run-own" }, "descendants"],
  ])("hands the takeover the starter's reach: %s", async (_case, options, reach) => {
    const { execute, takeOverLabel } = takeoverHarness({ takeover: { kind: "none" }, options });
    await execute(start({ label: "release-notes-writer" }));

    expect(takeOverLabel.mock.calls[0]?.[0]).toMatchObject({ reach });
  });

  it("a refused takeover (a holder below that has not ended) creates and delivers nothing", async () => {
    const { execute, operations, deliverSessionInput } = takeoverHarness({
      takeover: { kind: "refused", message: "label already in use: release-notes-writer. stop it first" },
    });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({ status: "error", error: expect.stringContaining("stop it first") });
    expect(operations).toEqual(["takeover"]);
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it("gives the label back when the new session cannot be created", async () => {
    const { execute, restore, operations } = takeoverHarness({ takeover: taken, createFails: true });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({ status: "error" });
    expect(restore).toHaveBeenCalledOnce();
    // Nothing was created, so nothing is deleted.
    expect(operations).not.toContain("sessions.delete");
  });

  it("gives the label back after the half-made session is removed when its hand-over is refused", async () => {
    const { execute, restore, operations } = takeoverHarness({ takeover: taken, handOverFails: true });
    const result = await execute(start({ label: "release-notes-writer", pinnedFiles: ["arc/DIRECTIVE.md"] }));

    expect(result.details).toMatchObject({ status: "error", error: "pinnedFiles: nope" });
    expect(restore).toHaveBeenCalledOnce();
    expect(operations.indexOf("restore")).toBeGreaterThan(operations.indexOf("sessions.delete"));
  });

  it("a start that names no label takes nothing", async () => {
    const { execute, takeOverLabel } = takeoverHarness({ takeover: taken });
    await execute(start({}));

    expect(takeOverLabel).not.toHaveBeenCalled();
  });
});
