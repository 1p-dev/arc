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

// Arc lane D: a position outlasts the session in it. A start whose label a
// stopped session below holds takes it (`label-takeover.ts`): planned before
// anything is created, claimed as the start's last step. The takeover's own
// rules are pinned in label-takeover.test.ts; these pin how start uses them.
describe("teammate action=start replacing a session in its position", () => {
  type Plan = Awaited<ReturnType<typeof import("./label-takeover.js").planLabelTakeover>>;

  const planned = {
    kind: "planned",
    label: "release-notes-writer",
    holderKey: "agent:worker:subagent:a2a-old",
    agentId: "worker",
    movedTo: "release-notes-writer~s-old",
    claimLabel: "release-notes-writer~new-1234abcd",
    parentKey: "agent:main:subagent:manager",
    position: {},
  } as const;

  function takeoverHarness(params: {
    plan: Plan;
    createFails?: boolean;
    handOverFails?: boolean;
    claimFails?: boolean;
    options?: Record<string, unknown>;
  }) {
    const operations: string[] = [];
    const created: Array<Record<string, unknown> | undefined> = [];
    const patches: Array<Record<string, unknown> | undefined> = [];
    const gateway = vi.fn(async (request: GatewayCall) => {
      operations.push(request.method);
      if (request.method === "sessions.patch") {
        patches.push(request.params);
      }
      if (request.method === "sessions.create") {
        created.push(request.params);
        if (params.createFails) {
          throw new Error("label already in use: release-notes-writer");
        }
      }
      return { ok: true };
    });
    const plan = vi.fn(async (_params: Record<string, unknown>) => {
      operations.push("plan");
      return params.plan;
    });
    const claim = vi.fn(async (_params: Record<string, unknown>) => {
      operations.push("claim");
      return params.claimFails
        ? { ok: false as const, message: "label already in use: release-notes-writer. Another session took it" }
        : { ok: true as const };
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
        labelTakeover: { plan: plan as never, claim: claim as never },
        applySessionHandOver: vi.fn(async () =>
          params.handOverFails ? { ok: false as const, message: "pinnedFiles: nope" } : { ok: true as const },
        ) as never,
      },
    );
    return { execute, plan, claim, operations, created, patches, deliverSessionInput };
  }

  it("creates the new session under a claiming label, takes the position as the last step, and says which session it replaced", async () => {
    const { execute, plan, operations, created } = takeoverHarness({ plan: planned });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({
      status: "accepted",
      replaced: { sessionKey: "agent:worker:subagent:a2a-old", label: "release-notes-writer~s-old" },
    });
    expect(plan.mock.calls[0]?.[0]).toMatchObject({
      label: "release-notes-writer",
      callerSessionKey: "agent:main:main",
      newSessionKey: expect.stringMatching(/^agent:worker:subagent:a2a-/),
    });
    expect(created[0]).toMatchObject({ label: "release-notes-writer~new-1234abcd" });
    // Review of lane D, finding 6: the label passes after everything else the
    // start does, so a refusal before it leaves the holder in its position.
    expect(operations.indexOf("plan")).toBeLessThan(operations.indexOf("sessions.create"));
    expect(operations.at(-1)).not.toBe("plan");
    expect(operations.indexOf("claim")).toBeGreaterThan(operations.lastIndexOf("sessions.create"));
    expect(operations.slice(operations.indexOf("claim") + 1)).not.toContain("sessions.create");
  });

  // Review of lane D, finding 3: put under the starter, the replacement moved
  // up the tree, and the holder's manager could no longer pin or stop it.
  it("creates the replacement under the holder's own manager, not under the starter", async () => {
    const { execute, created, patches } = takeoverHarness({ plan: planned });
    await execute(start({ label: "release-notes-writer" }));

    expect(created[0]).toMatchObject({ parentSessionKey: "agent:main:subagent:manager" });
    expect(patches.find((patch) => patch?.spawnedBy)).toMatchObject({ spawnedBy: "agent:main:subagent:manager" });
    expect(patches.find((patch) => patch?.appendChildSessionKey)).toMatchObject({ key: "agent:main:subagent:manager" });
  });

  it("a start that takes nothing keeps the new session under the starter", async () => {
    const { execute, created, patches } = takeoverHarness({ plan: { kind: "none" } });
    await execute(start({ label: "release-notes-writer" }));

    expect(created[0]).toMatchObject({ parentSessionKey: "agent:main:main" });
    expect(patches.find((patch) => patch?.spawnedBy)).toMatchObject({ spawnedBy: "agent:main:main" });
  });

  it.each([
    ["a tool built without its run's facts", {}, "children"],
    ["the operator's own run", { sandboxed: false, runId: "run-own" }, "descendants"],
  ])("hands the plan the starter's reach: %s", async (_case, options, reach) => {
    const { execute, plan } = takeoverHarness({ plan: { kind: "none" }, options });
    await execute(start({ label: "release-notes-writer" }));

    expect(plan.mock.calls[0]?.[0]).toMatchObject({ reach });
  });

  it("a refused plan (a holder below that has not ended) creates and delivers nothing", async () => {
    const { execute, operations, deliverSessionInput } = takeoverHarness({
      plan: { kind: "refused", message: "label already in use: release-notes-writer. stop it first" },
    });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({ status: "error", error: expect.stringContaining("stop it first") });
    expect(operations).toEqual(["plan"]);
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it("a start whose session cannot be created never claims, and deletes nothing", async () => {
    const { execute, claim, operations } = takeoverHarness({ plan: planned, createFails: true });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({ status: "error" });
    expect(claim).not.toHaveBeenCalled();
    expect(operations).not.toContain("sessions.delete");
  });

  it("a start whose hand-over is refused never claims, and its half-made session is removed", async () => {
    const { execute, claim, operations } = takeoverHarness({ plan: planned, handOverFails: true });
    const result = await execute(start({ label: "release-notes-writer", pinnedFiles: ["arc/DIRECTIVE.md"] }));

    expect(result.details).toMatchObject({ status: "error", error: "pinnedFiles: nope" });
    expect(claim).not.toHaveBeenCalled();
    expect(operations).toContain("sessions.delete");
  });

  it("a refused claim removes the new session and says why, delivering nothing", async () => {
    const { execute, operations, deliverSessionInput } = takeoverHarness({ plan: planned, claimFails: true });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringContaining("Another session took it"),
    });
    expect(operations.indexOf("sessions.delete")).toBeGreaterThan(operations.indexOf("claim"));
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it("a start that names no label plans nothing", async () => {
    const { execute, plan } = takeoverHarness({ plan: planned });
    await execute(start({}));

    expect(plan).not.toHaveBeenCalled();
  });
});
