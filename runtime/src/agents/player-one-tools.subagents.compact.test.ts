import { afterEach, describe, expect, it, vi } from "vitest";
import "./player-one-tools.subagents.test-harness.js";
import type { SessionPin } from "../sessions/session-pins.js";
import { createPlayerOneCompactionScheduler } from "./compaction-scheduler.js";
import {
  agentCompactionHoldsSeam,
  registerRunAgentCompaction,
  requestAgentCompaction,
  resetRunAgentCompactionHandlersForTests,
} from "./pi-embedded-runner/run/agent-compaction-seam.js";

const pinStoreMock = vi.hoisted(() => ({
  pinsBySession: new Map<string, { pins?: SessionPin[]; loadedSkills?: string[] }>(),
}));
vi.mock("./pins/pins-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pins/pins-store.js")>()),
  readPinTargetEntry: (sessionKey: string) => pinStoreMock.pinsBySession.get(sessionKey),
}));

const { createSubagentsTool } = await import("./tools/subagents-tool.js");

// `oc_subagents` action `compact`: an agent starts a compaction of its own
// session, and only its own (private-repo/1p/plans/compaction/sections/01-ownership.md).

const CALLER = "agent:main:dashboard:writer";
const OTHER = "agent:main:dashboard:reviewer";

async function compact(
  agentSessionKey: string,
  run: { runId?: string } = { runId: "run-own" },
  extraArgs: Record<string, unknown> = {},
) {
  const tool = createSubagentsTool({ agentSessionKey, sandboxed: false, ...run });
  const result = await tool.execute("call-1", { action: "compact", ...extraArgs });
  return (result as { details: Record<string, unknown> }).details;
}

afterEach(() => {
  resetRunAgentCompactionHandlersForTests();
  pinStoreMock.pinsBySession.clear();
});

describe("oc_subagents action compact", () => {
  it("asks the calling session's own running turn, and no other session's", async () => {
    const own = vi.fn(() => ({ accepted: true as const }));
    const other = vi.fn(() => ({ accepted: true as const }));
    registerRunAgentCompaction([CALLER], own);
    registerRunAgentCompaction([OTHER], other);

    const details = await compact(CALLER);

    expect(own).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    expect(details).toMatchObject({ status: "ok", action: "compact", sessionKey: CALLER });
    expect(String(details.text)).toContain("before your next model call");
  });

  it("names why nothing was compacted when no turn of the session can take it", async () => {
    expect(await compact(CALLER)).toMatchObject({ status: "error", action: "compact", reason: "no_live_run" });

    registerRunAgentCompaction([CALLER], () => ({ accepted: false, reason: "unavailable" }));
    expect(await compact(CALLER)).toMatchObject({ status: "error", action: "compact", reason: "unavailable" });
  });

  it("a finished attempt's handler is gone, and a later attempt's is never removed by it", async () => {
    const earlier = registerRunAgentCompaction([CALLER], () => ({ accepted: true }));
    const later = vi.fn(() => ({ accepted: true as const }));
    registerRunAgentCompaction([CALLER], later);
    earlier();
    expect(await compact(CALLER)).toMatchObject({ status: "ok" });
    expect(later).toHaveBeenCalledOnce();
  });

  it("refuses without its run's facts: the HTTP tools route names no turn of its own", async () => {
    const own = vi.fn(() => ({ accepted: true as const }));
    registerRunAgentCompaction([CALLER], own);
    expect(await compact(CALLER, {})).toMatchObject({ status: "error", reason: "no_live_run" });
    expect(own).not.toHaveBeenCalled();
  });

  it("refuses once when pre-compaction pins are unconfirmed, then compacts once confirmedPins covers them all", async () => {
    const own = vi.fn(() => ({ accepted: true as const }));
    registerRunAgentCompaction([CALLER], own);
    pinStoreMock.pinsBySession.set(CALLER, {
      loadedSkills: ["arc-operator-chat"],
      pins: [
        {
          id: "file:1111aaaa",
          kind: "file",
          value: "arc/checklist.md",
          triggers: ["pre-compaction"],
          by: { operator: true },
          at: 1,
        },
        {
          id: "skill:arc-operator-chat",
          kind: "skill",
          value: "arc-operator-chat",
          triggers: ["pre-compaction"],
          by: { operator: true },
          at: 2,
        },
        {
          id: "text:2222bbbb",
          kind: "text",
          value: "Ordinary note without a trigger.",
          by: { operator: true },
          at: 3,
        },
      ],
    });

    const first = await compact(CALLER);
    expect(first).toMatchObject({
      status: "error",
      action: "compact",
      reason: "unconfirmed_pins",
      requiredConfirmedPins: ["file:1111aaaa", "skill:arc-operator-chat"],
    });
    expect(String(first.error)).toContain("arc/checklist.md");
    expect(String(first.error)).toContain("arc-operator-chat");
    expect(own).not.toHaveBeenCalled();

    const partial = await compact(CALLER, { runId: "run-own" }, { confirmedPins: ["file:1111aaaa"] });
    expect(partial).toMatchObject({
      status: "error",
      reason: "unconfirmed_pins",
      unconfirmedPins: [{ id: "skill:arc-operator-chat", kind: "skill", label: "arc-operator-chat" }],
    });
    expect(own).not.toHaveBeenCalled();

    const confirmed = await compact(
      CALLER,
      { runId: "run-own" },
      { confirmedPins: ["file:1111aaaa", "skill:arc-operator-chat"] },
    );
    expect(confirmed).toMatchObject({
      status: "ok",
      action: "compact",
      sessionKey: CALLER,
      confirmedPins: ["file:1111aaaa", "skill:arc-operator-chat"],
    });
    expect(own).toHaveBeenCalledOnce();
    expect(own).toHaveBeenCalledWith("agent_requested", ["file:1111aaaa", "skill:arc-operator-chat"]);
  });

  it("compacts without confirmedPins when the session only has ordinary pins", async () => {
    const own = vi.fn(() => ({ accepted: true as const }));
    registerRunAgentCompaction([CALLER], own);
    pinStoreMock.pinsBySession.set(CALLER, {
      pins: [
        {
          id: "file:3333cccc",
          kind: "file",
          value: "notes/context.md",
          by: { operator: true },
          at: 1,
        },
      ],
    });

    const result = await compact(CALLER);
    expect(result).toMatchObject({ status: "ok", action: "compact", sessionKey: CALLER });
    expect(result.confirmedPins).toBeUndefined();
    expect(own).toHaveBeenCalledOnce();
    expect(own).toHaveBeenCalledWith("agent_requested", undefined);
  });
});

describe("one seam, one change: a compaction and a model switch asked in one batch", () => {
  const boundaries = {
    contextWindowTokens: 200_000,
    warningBoundaryTokens: 195_000,
    compactionTriggerTokens: 200_000,
    reasons: [],
  };

  it("a compaction asked while a switch is pending is refused, and the tool says it did not run", async () => {
    const scheduler = createPlayerOneCompactionScheduler({ boundaries });
    expect(requestAgentCompaction({ switchPending: true, scheduler, boundaries })).toEqual({
      accepted: false,
      reason: "model_switch_pending",
    });
    expect(scheduler.getPendingRequest()).toBeUndefined();
    registerRunAgentCompaction([CALLER], () => requestAgentCompaction({ switchPending: true, scheduler, boundaries }));
    const details = await compact(CALLER);
    expect(details).toMatchObject({ status: "error", reason: "model_switch_pending" });
    expect(String(details.error)).toContain("nothing was compacted");
  });

  it("a switch offered after the agent's compaction waits for the next run, so the compaction runs", () => {
    const scheduler = createPlayerOneCompactionScheduler({ boundaries });
    expect(agentCompactionHoldsSeam(scheduler)).toBe(false);
    expect(requestAgentCompaction({ switchPending: false, scheduler, boundaries })).toEqual({ accepted: true });
    expect(agentCompactionHoldsSeam(scheduler)).toBe(true);
    // The output floor's own compaction does not hold back a switch: the new
    // model compacts for its own window (attempt.ts, the switch seam).
    const floor = createPlayerOneCompactionScheduler({ boundaries });
    floor.requestImmediateCompaction("output_allowance_exhausted");
    expect(agentCompactionHoldsSeam(floor)).toBe(false);
  });

  it("where Player One does not run the compaction (the library's own mode) it is unavailable", () => {
    expect(requestAgentCompaction({ switchPending: false, scheduler: undefined, boundaries })).toEqual({
      accepted: false,
      reason: "unavailable",
    });
  });

  it("carries confirmedPins onto the pending scheduler request", () => {
    const scheduler = createPlayerOneCompactionScheduler({ boundaries });
    expect(
      requestAgentCompaction({
        switchPending: false,
        scheduler,
        boundaries,
        cause: "agent_requested",
        confirmedPins: ["file:1111aaaa", "skill:arc-operator-chat"],
      }),
    ).toEqual({ accepted: true });
    expect(scheduler.getPendingRequest()?.confirmedPins).toEqual(["file:1111aaaa", "skill:arc-operator-chat"]);
  });
});
