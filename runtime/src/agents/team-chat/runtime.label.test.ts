import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { HaltedInput } from "../halted-inputs.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { positionAgentBelow } from "./label-takeover.js";
import { carryPositionInputs } from "./position-takeover.js";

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
  agents: { list: [{ id: "main" }, { id: "worker" }, { id: "writer" }] },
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
    mode: "take-over",
    label: "release-notes-writer",
    holderKey: "agent:worker:subagent:a2a-old",
    agentId: "worker",
    movedTo: "release-notes-writer~s-old",
    claimLabel: "release-notes-writer~new-1234abcd",
    parentKey: "agent:main:subagent:manager",
    position: {},
    endedAs: "stopped",
  } as const;

  function takeoverHarness(params: {
    plan: Plan;
    createFails?: boolean;
    handOverFails?: boolean;
    claimFails?: boolean;
    settleFails?: boolean;
    deliveryDropped?: boolean;
    /** The messages the holder's halt dropped (the claim hands them over), and those still queued for it. */
    haltedInputs?: HaltedInput[];
    queuedInputs?: HaltedInput[];
    options?: Record<string, unknown>;
    /** The sessions every store holds the label in, whether each is below the starter, or a store that fails. */
    holders?: Array<{ sessionKey: string }>;
    below?: boolean;
    holdersFail?: boolean;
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
        : {
            ok: true as const,
            todos: 2,
            wakes: [{ dueAtMs: 9, job: { name: "Timer: the deadline" } }],
            inputs: params.haltedInputs ?? [],
          };
    });
    // What the take-over finds waiting for the holder: the claim's own, then the one the queue still holds.
    const takeInputs = vi.fn((args: { halted: HaltedInput[] }) => {
      operations.push("takeInputs");
      const all = [...args.halted, ...(params.queuedInputs ?? [])];
      return {
        carry: all.filter((input) => input.input),
        notDelivered: all.filter((input) => !input.input).map(({ from, preview }) => ({ from, preview })),
      };
    });
    const carryInputs = vi.fn(
      async (args: { carry: HaltedInput[]; deliver: (p: DeliverSessionInputParams) => Promise<unknown> }) => {
        operations.push("carry");
        return carryPositionInputs(args as never);
      },
    );
    const inheritPins = vi.fn(async (_params: Record<string, unknown>) => {
      operations.push("inheritPins");
      return { carried: 3, notCarried: [{ kind: "file" as const, value: "arc/GONE.md", reason: "missing" }] };
    });
    const settle = vi.fn(
      async (args: {
        todos: number;
        pins: { carried: number; notCarried: unknown[] };
        wakes: unknown[];
        inputs?: { notDelivered: unknown[] };
      }) => {
        operations.push("settle");
        if (params.settleFails) {
          throw new Error("lock store is locked");
        }
        return {
          tookOver: { todos: args.todos, pins: args.pins.carried, timers: args.wakes.length },
          notMoved: { pins: args.pins.notCarried.length },
          ...(args.inputs?.notDelivered.length ? { notDelivered: args.inputs.notDelivered } : {}),
          locksReleased: ["deploy-mai"],
        };
      },
    );
    const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "delivery-1",
      status: "queued" as const,
    }));
    // The real rule, over the stores and the stored links this case says.
    const positionAgent = vi.fn((args: Parameters<typeof positionAgentBelow>[0]) =>
      positionAgentBelow({
        ...args,
        deps: {
          findHoldersAnywhere: () => {
            if (params.holdersFail) {
              throw new Error("database is locked");
            }
            return params.holders ?? [];
          },
          isBelow: () => params.below ?? false,
        },
      }),
    );
    // Placement is not under test here: asked, it answers with a sentence.
    const place = vi.fn(async () => ({ ok: false as const, message: "placement asked" }));
    const execute = createAgentChatRuntime(
      { agentSessionKey: "agent:main:main", config, callGateway: gateway as never, ...params.options },
      {
        deliverSessionInput,
        inheritSessionProjectId: vi.fn(() => "default"),
        labelTakeover: {
          plan: plan as never,
          claim: claim as never,
          positionAgent,
          inheritPins: inheritPins as never,
          takeInputs: takeInputs as never,
          settle: settle as never,
          carryInputs: carryInputs as never,
        },
        teams: { list: () => [], writeSessionTeam: vi.fn(async () => true), place },
        applySessionHandOver: vi.fn(async () => {
          operations.push("handOver");
          return params.handOverFails ? { ok: false as const, message: "pinnedFiles: nope" } : { ok: true as const };
        }) as never,
      },
    );
    deliverSessionInput.mockImplementation(async () => {
      operations.push("deliver");
      return { deliveryId: "delivery-1", status: params.deliveryDropped ? ("dropped" as never) : ("queued" as const) };
    });
    return {
      execute,
      plan,
      claim,
      inheritPins,
      takeInputs,
      carryInputs,
      settle,
      positionAgent,
      place,
      operations,
      created,
      patches,
      deliverSessionInput,
    };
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

  // Frank, 2026-11-17: a replacement takes over what its position's last
  // holder held, and says so: the result counts it.
  it("copies the holder's pins after the start's own, settles after the claim, before the first message, and counts it all", async () => {
    const { execute, operations, settle } = takeoverHarness({ plan: planned });
    const result = await execute(start({ label: "release-notes-writer", pinnedFiles: ["arc/DIRECTIVE.md"] }));

    expect(result.details).toMatchObject({
      status: "accepted",
      replaced: { sessionKey: "agent:worker:subagent:a2a-old", label: "release-notes-writer~s-old" },
      tookOver: { todos: 2, pins: 3, timers: 1 },
      notMoved: { pins: 1 },
      locksReleased: ["deploy-mai"],
    });
    const order = ["handOver", "inheritPins", "claim", "settle", "deliver"].map((step) => operations.indexOf(step));
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(settle.mock.calls[0]?.[0]).toMatchObject({
      plan: planned,
      todos: 2,
      pins: { carried: 3 },
      wakes: [{ dueAtMs: 9, job: { name: "Timer: the deadline" } }],
      newSessionKey: expect.stringMatching(/^agent:worker:subagent:a2a-/),
    });
  });

  // The label has passed by then: undoing the start would leave the position empty.
  it("a settle that throws leaves the start accepted, its session kept, and still counts what moved", async () => {
    const { execute, operations } = takeoverHarness({ plan: planned, settleFails: true });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({
      status: "accepted",
      tookOver: { todos: 2, pins: 3, timers: 0 },
      notMoved: { timers: 1 },
    });
    expect(operations).not.toContain("sessions.delete");
    expect(operations).toContain("deliver");
  });

  // Skills run A (2026-11-17): the operator's word to a worker that had not read it died with the worker when its
  // manager replaced it by label, and the replacement was never told.
  describe("what was written to the position and not yet read", () => {
    const operatorWord: HaltedInput = {
      idempotencyKey: "operator-1",
      queuedAt: 1,
      from: "operator",
      preview: "Turn one section into a checklist.",
      input: { text: "Turn one section into a checklist." },
    };
    const teammateWord: HaltedInput = {
      idempotencyKey: "teammate-1",
      queuedAt: 2,
      from: "agent:main:subagent:manager",
      preview: "Use plain prose.",
      input: {
        text: "Use plain prose.",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:subagent:manager",
          sourceTool: "teammate",
        },
      },
    };

    it("an operator's message the holder's halt dropped and a teammate's still queued reach the new session after its first message", async () => {
      const { execute, deliverSessionInput, operations, takeInputs, settle } = takeoverHarness({
        plan: planned,
        haltedInputs: [operatorWord],
        queuedInputs: [teammateWord],
      });
      const result = await execute(start({ label: "release-notes-writer" }));

      expect(result.details).toMatchObject({ status: "accepted", tookOver: { inputs: 2 } });
      expect(result.details).not.toHaveProperty("notDelivered");
      // The claim's own messages go to the take, which adds what the queue still holds, before the settle's entry.
      expect(takeInputs.mock.calls[0]?.[0]).toMatchObject({ plan: planned, halted: [operatorWord] });
      expect(settle.mock.calls[0]?.[0]).toMatchObject({ inputs: { carry: [operatorWord, teammateWord] } });
      const order = ["claim", "takeInputs", "settle", "deliver", "carry"].map((step) => operations.indexOf(step));
      expect(order).toEqual(order.toSorted((a, b) => a - b));
      expect(order.every((index) => index >= 0)).toBe(true);
      // The brief first, then each message as its sender wrote it, to the new session, oldest first.
      const [brief, operatorCopy, teammateCopy] = deliverSessionInput.mock.calls.map(([params]) => params);
      expect(brief?.input).toMatchObject({ kind: "user", text: "Write the release notes." });
      expect(operatorCopy).toMatchObject({
        sessionKey: brief?.sessionKey,
        idempotencyKey: `position-carried:${brief?.sessionKey}:operator-1`,
        input: { kind: "user", text: "Turn one section into a checklist." },
      });
      expect(operatorCopy?.input).not.toHaveProperty("inputProvenance");
      expect(teammateCopy).toMatchObject({
        sessionKey: brief?.sessionKey,
        input: {
          kind: "user",
          text: "Use plain prose.",
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:subagent:manager" },
        },
      });
    });

    it("a message that cannot move to another session is named by its sender and first words, and the rest still go", async () => {
      const withAttachment: HaltedInput = {
        idempotencyKey: "voice-1",
        queuedAt: 1,
        from: "operator",
        preview: "Listen to this recording.",
      };
      const { execute, deliverSessionInput } = takeoverHarness({
        plan: planned,
        haltedInputs: [withAttachment, teammateWord],
      });
      const result = await execute(start({ label: "release-notes-writer" }));

      expect(result.details).toMatchObject({
        status: "accepted",
        tookOver: { inputs: 1 },
        notDelivered: [{ from: "operator", preview: "Listen to this recording." }],
      });
      expect(deliverSessionInput).toHaveBeenCalledTimes(2);
    });

    it("a delivery that fails is named in the result, and the start is still accepted", async () => {
      const { execute, deliverSessionInput } = takeoverHarness({
        plan: planned,
        haltedInputs: [operatorWord, teammateWord],
      });
      // The first message goes; every one after it is refused.
      let calls = 0;
      deliverSessionInput.mockImplementation(async () => {
        calls += 1;
        if (calls > 1) {
          throw new Error("queue is full");
        }
        return { deliveryId: "delivery-1", status: "queued" as const };
      });
      const result = await execute(start({ label: "release-notes-writer" }));

      expect(result.details).toMatchObject({
        status: "accepted",
        notDelivered: [
          { from: "operator", preview: "Turn one section into a checklist." },
          { from: "agent:main:subagent:manager", preview: "Use plain prose." },
        ],
      });
      expect((result.details as { tookOver?: { inputs?: number } }).tookOver).not.toHaveProperty("inputs");
    });

    // The claim took them off the old holder, so a start whose first message fails still names them: no copy is left.
    it("a first message that fails names the messages that were to follow it", async () => {
      const { execute, deliverSessionInput } = takeoverHarness({
        plan: planned,
        haltedInputs: [operatorWord, teammateWord],
      });
      deliverSessionInput.mockRejectedValueOnce(new Error("queue is down"));
      const result = await execute(start({ label: "release-notes-writer" }));

      expect(result.details).toMatchObject({
        status: "error",
        error: "queue is down",
        notDelivered: [
          { from: "operator", preview: "Turn one section into a checklist." },
          { from: "agent:main:subagent:manager", preview: "Use plain prose." },
        ],
      });
      expect(deliverSessionInput).toHaveBeenCalledTimes(1);
    });

    it("a start that takes over nothing has no messages to carry", async () => {
      const { execute, carryInputs } = takeoverHarness({ plan: planned });
      await execute(start({ label: "release-notes-writer" }));

      expect(carryInputs).not.toHaveBeenCalled();
    });
  });

  // Protocol test 5b: an ended session of an earlier chat outside the tree
  // held the label. It gives the label up, and the start takes nothing else.
  it("a release frees the label for a start under the starter, copies and settles nothing, and says so", async () => {
    const release = {
      ...planned,
      mode: "release" as const,
      parentKey: "agent:main:main",
      movedTo: "release-notes-writer (ended 2026-11-03 ~s-old)",
    };
    const { execute, inheritPins, settle, created } = takeoverHarness({ plan: release });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({
      status: "accepted",
      labelReleased: { sessionKey: planned.holderKey, label: "release-notes-writer (ended 2026-11-03 ~s-old)" },
    });
    expect(result.details).not.toHaveProperty("replaced");
    expect(result.details).not.toHaveProperty("tookOver");
    expect(created[0]).toMatchObject({ parentSessionKey: "agent:main:main" });
    expect(inheritPins).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it("a refusal over a held label names the session holding it, never the new session that was not kept", async () => {
    const { execute } = takeoverHarness({
      plan: {
        kind: "refused",
        holderKey: "agent:worker:subagent:a2a-other",
        message:
          "label already in use: release-notes-writer. agent:worker:subagent:a2a-other holds it, outside your tree, and has not ended; choose another label.",
      },
    });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({
      status: "error",
      sessionKey: "agent:worker:subagent:a2a-other",
      heldBy: "agent:worker:subagent:a2a-other",
    });
  });

  it("a start whose session was kept names it when its first message could not be delivered", async () => {
    const { execute } = takeoverHarness({ plan: planned, deliveryDropped: true });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({
      status: "error",
      sessionKey: expect.stringMatching(/^agent:worker:subagent:a2a-/),
    });
  });

  it("a start refused for another reason names no session: the new one was removed", async () => {
    const { execute } = takeoverHarness({ plan: planned, claimFails: true });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({ status: "error" });
    expect(result.details).not.toHaveProperty("sessionKey");
  });

  it("a start that took over nothing counts nothing and settles nothing", async () => {
    const { execute, inheritPins, settle } = takeoverHarness({ plan: { kind: "none" } });
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).not.toHaveProperty("tookOver");
    expect(inheritPins).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  // Hostile: an old holder still running or idle is refused, never stopped or emptied by the start.
  it("a refused plan copies nothing and settles nothing", async () => {
    const { execute, inheritPins, settle, claim } = takeoverHarness({
      plan: { kind: "refused", message: "label already in use: release-notes-writer. is idle, not stopped" },
    });
    await execute(start({ label: "release-notes-writer" }));

    expect(inheritPins).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it("a refused claim settles nothing: its copied pins went with the removed session", async () => {
    const { execute, settle, operations } = takeoverHarness({ plan: planned, claimFails: true });
    await execute(start({ label: "release-notes-writer" }));

    expect(operations).toContain("inheritPins");
    expect(operations).toContain("sessions.delete");
    expect(settle).not.toHaveBeenCalled();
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

  // A label is unique only within its agent's store, so a replacement placed
  // on another agent would make a second session with the label, and a send by
  // that label would find two. A start that gives a label a session below
  // holds, and names no agent, is for that session's agent.
  describe("with no agent named", () => {
    const OWN_RUN = { sandboxed: false, runId: "run-own" };
    const HOLDER = { sessionKey: "agent:worker:subagent:a2a-old" };
    const noAgent = (extra: Record<string, unknown> = {}) =>
      start({ agentId: undefined, label: "release-notes-writer", ...extra });

    it("and the label held below the caller, starts the holder's agent, which takes the position over", async () => {
      const { execute, plan, place, created } = takeoverHarness({
        plan: planned,
        options: OWN_RUN,
        holders: [HOLDER],
        below: true,
      });
      const result = await execute(noAgent());

      expect(result.details).toMatchObject({
        status: "accepted",
        replaced: { sessionKey: HOLDER.sessionKey, label: "release-notes-writer~s-old" },
      });
      expect(created[0]).toMatchObject({ agentId: "worker", label: "release-notes-writer~new-1234abcd" });
      expect(plan.mock.calls[0]?.[0]).toMatchObject({ newSessionKey: expect.stringMatching(/^agent:worker:/) });
      expect(place).not.toHaveBeenCalled();
    });

    it("tells the starter that the chat runs on Arc when that agent's first model is set to a coding harness", async () => {
      setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
      try {
        writeRoutingTable({
          rules: [
            {
              id: "agent-worker",
              when: [{ provider: "agent", value: "worker" }],
              use: { models: ["anthropic/claude-opus-4-6[harness=claude]"] },
            },
          ],
        });
        const setup = { plan: planned, options: OWN_RUN, holders: [HOLDER], below: true };
        expect((await takeoverHarness(setup).execute(noAgent())).details).toMatchObject({
          status: "accepted",
          warning: expect.stringMatching(
            /^The new chat runs on Arc, though worker's first model is set to Claude Code: /,
          ),
        });
        const named = await takeoverHarness(setup).execute(noAgent({ agentId: "worker" }));
        expect(named.details).not.toHaveProperty("warning");
      } finally {
        closeRoutingStore();
        setRoutingDbPathForTests(null);
      }
    });

    it.each([
      ["the label is held only outside the caller's subtree", { holders: [HOLDER], below: false, options: OWN_RUN }],
      ["the caller's reach is narrowed", { holders: [HOLDER], below: true, options: {} }],
      [
        "the holder's agent cannot be started here",
        { holders: [{ sessionKey: "agent:claude:acp:a2a-old" }], below: true, options: OWN_RUN },
      ],
    ])("places the work as today when %s", async (_case, setup) => {
      const { execute, plan, place, created } = takeoverHarness({ plan: planned, ...setup });
      const result = await execute(noAgent());

      expect(place).toHaveBeenCalledTimes(1);
      expect(result.details).toMatchObject({ status: "error", error: "placement asked" });
      expect(plan).not.toHaveBeenCalled();
      expect(created).toEqual([]);
    });

    it("beside among, is refused with a sentence, since the label decides the agent", async () => {
      const { execute, place, created } = takeoverHarness({
        plan: planned,
        options: OWN_RUN,
        holders: [HOLDER],
        below: true,
      });
      const result = await execute(noAgent({ among: "any" }));

      expect(result.details).toMatchObject({
        status: "error",
        error: expect.stringMatching(/holds the label release-notes-writer.*leave among out/),
      });
      expect(place).not.toHaveBeenCalled();
      expect(created).toEqual([]);
    });

    it("with a store that cannot be read, is refused and places nothing, never reading it as free", async () => {
      const { execute, place, created } = takeoverHarness({ plan: planned, options: OWN_RUN, holdersFail: true });
      const result = await execute(noAgent());

      expect(result.details).toMatchObject({
        status: "error",
        error: expect.stringMatching(/^Who holds the label release-notes-writer could not be read/),
      });
      expect(place).not.toHaveBeenCalled();
      expect(created).toEqual([]);
    });
  });

  // Frank, 2026-11-17: a replacement may be another agent. The plan, asked for
  // the named agent's new session, takes the position across the two agents'
  // stores (label-takeover.test.ts); placement and the holder's agent are not asked.
  it("a start naming an agent other than the holder's starts that agent, and asks the plan for its session", async () => {
    const { execute, plan, place, positionAgent, created } = takeoverHarness({
      plan: { kind: "none" },
      options: { sandboxed: false, runId: "run-own" },
      holders: [{ sessionKey: "agent:worker:subagent:a2a-old" }],
      below: true,
    });
    const result = await execute(start({ agentId: "writer", label: "release-notes-writer" }));

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(created[0]).toMatchObject({ agentId: "writer", label: "release-notes-writer" });
    expect(plan.mock.calls[0]?.[0]).toMatchObject({ newSessionKey: expect.stringMatching(/^agent:writer:/) });
    expect(positionAgent).not.toHaveBeenCalled();
    expect(place).not.toHaveBeenCalled();
  });
});
