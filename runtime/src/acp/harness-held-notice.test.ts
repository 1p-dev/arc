import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_TURN_NOTICE_WINDOW_MS,
  heldHarnessTurnAudience,
  noteHarnessTurnOutput,
  resetEmptyHarnessTurnState,
  tellOfEmptyHarnessTurn,
  tellOfHeldHarnessTurn,
} from "./harness-held-notice.js";
import { HELD_NOTICE_WINDOW_MS } from "./held-notice-window.js";
import { arcMcpMissingMessage } from "./runtime/arc-mcp-missing.js";
import { resumeHeldMessage } from "./runtime/resume-held.js";

const HARNESS = "agent:arc-coder:acp:09c5c458";
const LEAD = "agent:main:aa:lead";
const PEER = "agent:main:aa:peer";
const HELD = resumeHeldMessage("workstation1-wsl is not connected now");
const fromPeer = { kind: "inter_session" as const, sourceSessionKey: PEER, sourceTool: "teammate" };

/** 25 Nov 2026, Frank: a harness that cannot resume its own session fails "and lets you know". */
describe("who hears that a harness turn failed held", () => {
  beforeEach(() => resetEmptyHarnessTurnState());

  it("is the message's sender and the harness's lead, each once, never the harness itself", () => {
    const base = { sessionKey: HARNESS, runId: "r1", entry: { spawnedBy: LEAD } as never, message: HELD };
    expect(heldHarnessTurnAudience({ ...base, inputProvenance: fromPeer })).toEqual([PEER, LEAD]);
    expect(heldHarnessTurnAudience({ ...base, inputProvenance: { ...fromPeer, sourceSessionKey: LEAD } })).toEqual([
      LEAD,
    ]);
    expect(heldHarnessTurnAudience({ ...base, entry: undefined, inputProvenance: fromPeer })).toEqual([PEER]);
  });

  it("is nobody for any other failure, or for a restart's resume, whose relay tells the lead", () => {
    const base = { sessionKey: HARNESS, runId: "r1", entry: { spawnedBy: LEAD } as never, inputProvenance: fromPeer };
    expect(heldHarnessTurnAudience({ ...base, message: "claude is not authenticated" })).toEqual([]);
    expect(heldHarnessTurnAudience({ ...base, message: HELD, systemEntryTypes: ["gateway-restart"] })).toEqual([]);
  });

  it("also notifies sender and lead when Player One's MCP did not attach, except on spawn or restart relay", () => {
    const missing = arcMcpMissingMessage({ harnessDisplayName: "Antigravity CLI", computerName: "workstation1-wsl" });
    const base = { sessionKey: HARNESS, runId: "r1", entry: { spawnedBy: LEAD } as never, message: missing };
    expect(heldHarnessTurnAudience({ ...base, inputProvenance: fromPeer })).toEqual([PEER, LEAD]);
    expect(
      heldHarnessTurnAudience({
        ...base,
        inputProvenance: { kind: "inter_session", sourceSessionKey: LEAD, sourceTool: "sessions_spawn" },
      }),
    ).toEqual([]);
    expect(
      heldHarnessTurnAudience({ ...base, inputProvenance: fromPeer, systemEntryTypes: ["gateway-restart"] }),
    ).toEqual([]);
  });

  it("tells each with a notice naming the harness and why it is held, keyed to the run", async () => {
    const deliver = vi.fn(async () => ({ deliveryId: "d", status: "queued" as const }));
    const told = await tellOfHeldHarnessTurn(
      {
        sessionKey: HARNESS,
        runId: "r1",
        entry: { spawnedBy: LEAD, label: "footers" } as never,
        inputProvenance: fromPeer,
        message: HELD,
      },
      { deliver },
    );
    expect(told).toBe(2);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: PEER,
        idempotencyKey: `harness-held:r1:${PEER}`,
        input: expect.objectContaining({
          kind: "system",
          type: "acp-progress",
          text:
            "footers did not get the message: its harness session is held because it could not be resumed. " +
            `Nothing was started fresh and its session is kept. Check its chat (${HARNESS}) for the error.`,
        }),
      }),
    );
  });
});

describe("how often a lead hears that its harness is held", () => {
  let clock = 1_000_000;
  const deliver = vi.fn(async (_params: { sessionKey: string; idempotencyKey: string; input: { text: string } }) => ({
    deliveryId: "d",
    status: "queued" as const,
  }));
  const fail = (runId: string, over: { from?: string; message?: string; harness?: string } = {}) =>
    tellOfHeldHarnessTurn(
      {
        sessionKey: over.harness ?? HARNESS,
        runId,
        entry: { spawnedBy: LEAD, label: "footers" } as never,
        // Without a sender the input is the runtime's own: a run's result, an ended wait.
        ...(over.from
          ? { inputProvenance: { ...fromPeer, sourceSessionKey: over.from } }
          : { systemEntryTypes: ["run-result"] }),
        message: over.message ?? HELD,
      },
      { deliver, now: () => clock },
    );
  const sentTo = () => deliver.mock.calls.map(([params]) => params.sessionKey);

  beforeEach(() => {
    resetEmptyHarnessTurnState();
    deliver.mockClear();
    clock = 1_000_000;
  });

  it("wakes the lead once for a burst of updates to a held harness, and again after the window", async () => {
    for (const runId of ["r1", "r2", "r3", "r4"]) {
      await fail(runId);
      clock += 5_000;
    }
    expect(sentTo()).toEqual([LEAD]);
    expect(deliver.mock.calls[0]?.[0].input.text).toContain("you hear of it again after ten minutes at the earliest");

    clock = 1_000_000 + HELD_NOTICE_WINDOW_MS;
    await fail("r5");
    expect(sentTo()).toEqual([LEAD, LEAD]);
  });

  it("tells a sender of every message of its own, the lead's included", async () => {
    await fail("r1", { from: PEER });
    await fail("r2", { from: PEER });
    expect(sentTo()).toEqual([PEER, LEAD, PEER]);

    await fail("r3", { from: LEAD });
    await fail("r4", { from: LEAD });
    expect(sentTo()).toEqual([PEER, LEAD, PEER, LEAD, LEAD]);
    // Told as a sender a moment ago, the lead needs no word of the next update.
    await fail("r5");
    expect(sentTo()).toHaveLength(5);
  });

  it("tells the lead at once when the harness worked in between, for another harness, and for another reason", async () => {
    await fail("r1");
    noteHarnessTurnOutput(HARNESS);
    await fail("r2");
    expect(sentTo()).toEqual([LEAD, LEAD]);

    await fail("r3", { harness: "agent:arc-coder:acp:other" });
    expect(sentTo()).toHaveLength(3);
    const missing = arcMcpMissingMessage({ harnessDisplayName: "Antigravity CLI", computerName: "workstation1-wsl" });
    await fail("r4", { message: missing });
    expect(sentTo()).toHaveLength(4);
  });

  it("a notice that could not be delivered does not silence the next one", async () => {
    deliver.mockRejectedValueOnce(new Error("queue closed"));
    expect(await fail("r1")).toBe(0);
    expect(await fail("r2")).toBe(1);
  });
});

/**
 * 17 Dec 2026: a wedged Kimi harness ended every turn on a teammate's message with nothing written, and each sender
 * held an "accepted" receipt for hours. Its own chat ends such a turn quietly; the sender and, after a streak,
 * the harness's lead are told.
 */
describe("who hears that a harness ended its turn on a message without a word", () => {
  const OTHER = "agent:main:aa:other";
  const entry = { label: "kimi", spawnedBy: "agent:main:aa:starter", reportsTo: LEAD } as never;
  const deliver = vi.fn(async (_params: { sessionKey: string; idempotencyKey: string; input: { text: string } }) => ({
    deliveryId: "d",
    status: "queued" as const,
  }));
  let clock = 1_000_000;
  const now = () => clock;
  const empty = (runId: string, from: string = PEER) =>
    tellOfEmptyHarnessTurn(
      {
        sessionKey: HARNESS,
        runId,
        entry,
        inputProvenance: { ...fromPeer, sourceSessionKey: from },
        stopReason: "end_turn",
        durationMs: 180_000,
      },
      { deliver, now },
    );
  const sentTo = () => deliver.mock.calls.map(([params]) => params.sessionKey);
  const texts = () => deliver.mock.calls.map(([params]) => params.input.text);

  beforeEach(() => {
    resetEmptyHarnessTurnState();
    deliver.mockClear();
    clock = 1_000_000;
  });

  it("tells the sender once, keyed to the run, naming the harness", async () => {
    expect(await empty("r1")).toEqual([PEER]);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: PEER,
        idempotencyKey: `harness-empty:r1:${PEER}`,
        input: expect.objectContaining({
          kind: "system",
          type: "acp-progress",
          text: "kimi ended its turn on your message without replying, thinking or running any step; it may not have acted on it. Check on it or send again.",
        }),
      }),
    );
  });

  it("collapses a burst to one notice per sender in ten minutes, naming the rest in the next", async () => {
    // Counted from senders the streak also counts: keep the lead out of this case by resetting between.
    await empty("r1");
    noteHarnessTurnOutput(HARNESS);
    clock += 60_000;
    await empty("r2");
    noteHarnessTurnOutput(HARNESS);
    clock += 60_000;
    await empty("r3");
    noteHarnessTurnOutput(HARNESS);
    // Another sender has its own window.
    await empty("r4", OTHER);
    noteHarnessTurnOutput(HARNESS);
    expect(sentTo()).toEqual([PEER, OTHER]);

    clock = 1_000_000 + EMPTY_TURN_NOTICE_WINDOW_MS;
    await empty("r5");
    expect(sentTo()).toEqual([PEER, OTHER, PEER]);
    expect(texts()[2]).toBe(
      "kimi ended its turn on your message and 2 more messages since without replying, thinking or running any step; it may not have acted on it. Check on it or send again.",
    );
  });

  it("tells the harness's lead where it reports now, once, after three empty turns in a row from any senders", async () => {
    await empty("r1");
    await empty("r2", OTHER);
    expect(sentTo()).toEqual([PEER, OTHER]);
    await empty("r3", OTHER);
    expect(sentTo()).toEqual([PEER, OTHER, LEAD]);
    expect(deliver).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: LEAD,
        idempotencyKey: `harness-stuck:r3:${LEAD}`,
        input: expect.objectContaining({
          text: "kimi has ended its last 3 turns without a word; it may be stuck. Check it or restart it.",
        }),
      }),
    );
    await empty("r4", OTHER);
    expect(sentTo()).toEqual([PEER, OTHER, LEAD]);
  });

  it("starts the streak again after a turn with output", async () => {
    await empty("r1");
    await empty("r2");
    noteHarnessTurnOutput(HARNESS);
    await empty("r3");
    await empty("r4");
    expect(sentTo()).not.toContain(LEAD);
    await empty("r5");
    expect(sentTo()).toContain(LEAD);
  });

  it("sends a lead that is also the sender only the stuck notice on the third empty turn", async () => {
    await empty("r1", LEAD);
    clock += EMPTY_TURN_NOTICE_WINDOW_MS;
    await empty("r2", LEAD);
    clock += EMPTY_TURN_NOTICE_WINDOW_MS;
    await empty("r3", LEAD);
    expect(sentTo()).toEqual([LEAD, LEAD, LEAD]);
    expect(deliver.mock.calls.map(([params]) => params.idempotencyKey)).toEqual([
      `harness-empty:r1:${LEAD}`,
      `harness-empty:r2:${LEAD}`,
      `harness-stuck:r3:${LEAD}`,
    ]);
  });

  it("forgets a harness's streak a day after its last empty turn, swept by another harness's turn", async () => {
    const STOPPED = "agent:arc-coder:acp:stopped";
    const onStopped = (runId: string) =>
      tellOfEmptyHarnessTurn(
        { sessionKey: STOPPED, runId, entry, inputProvenance: { ...fromPeer, sourceSessionKey: OTHER } },
        { deliver, now },
      );
    await onStopped("s1");
    await onStopped("s2");
    // A day later another harness's empty turn sweeps the stopped one's streak away.
    clock += 24 * 60 * 60_000;
    await empty("r1");
    deliver.mockClear();
    // Were its two empty turns still held, this would be its third in a row and tell the lead.
    await onStopped("s3");
    expect(sentTo()).toEqual([OTHER]);
  });

  it("never tells the harness itself, and tells nobody of a message with no sender session", async () => {
    expect(await empty("r1", HARNESS)).toEqual([]);
    expect(
      await tellOfEmptyHarnessTurn({ sessionKey: HARNESS, runId: "r2", entry: undefined }, { deliver, now }),
    ).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  });
});
