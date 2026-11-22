import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_HARNESS, CODEX_HARNESS, type HarnessDefinition } from "../../canon/harnesses/index.js";
import type { AcpRuntimeEvent } from "../runtime/types.js";
import {
  HARNESS_OWN_TURN_MAX_EVENTS,
  HARNESS_SILENT_PEER_ROWS_PER_MINUTE,
  type HarnessOwnTurnEnd,
  HarnessOwnTurns,
} from "./own-turn.js";

/**
 * What a harness says between Arc's prompts (`own-turn.ts`): a turn of its own, recorded from the first thing it does
 * to its end, so Arc never has a turn it does not show (Frank, 21 Nov).
 */

type OwnRecord = { events: AcpRuntimeEvent[]; end?: HarnessOwnTurnEnd };

function watch(params: { definition?: HarnessDefinition; sessionOfProcess?: (pid: number) => string | undefined }) {
  const records: OwnRecord[] = [];
  const turns = new HarnessOwnTurns({
    sessionKey: "agent:claude:acp:one",
    definition: params.definition ?? CLAUDE_HARNESS,
    quietMs: 1_000,
    record: () => {
      const record: OwnRecord = { events: [] };
      records.push(record);
      return { event: (event) => record.events.push(event), end: (end) => (record.end = end) };
    },
    ...(params.sessionOfProcess ? { sessionOfProcess: params.sessionOfProcess } : {}),
  });
  return { turns, records };
}

const text = (value: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });
const result = (origin?: Record<string, unknown>) => ({
  sessionUpdate: "usage_update",
  used: 1,
  size: 2,
  cost: { amount: 0.01, currency: "USD" },
  ...(origin ? { _meta: { "_claude/origin": origin } } : {}),
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("a turn a harness starts on its own", () => {
  it("starts at its first text or step, never at a status alone", () => {
    const { turns, records } = watch({});
    turns.heard({ sessionUpdate: "session_info_update", title: "New title" });
    turns.heard({ sessionUpdate: "available_commands_update", availableCommands: [] });
    expect(records).toEqual([]);

    turns.heard({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Run tests",
      kind: "execute",
      status: "pending",
    });
    turns.heard(text("Done."));
    expect(records).toHaveLength(1);
    expect(records[0]?.events.map((event) => event.type)).toEqual(["tool_call", "text_delta"]);
  });

  it("ends at its result, and says the peer whose message started it, with the Arc chat its process belongs to", () => {
    const { turns, records } = watch({
      sessionOfProcess: (pid) => (pid === 4242 ? "agent:claude:acp:two" : undefined),
    });
    turns.heard(text("Hello back!"));
    turns.heard(result({ kind: "peer", from: "claude-e8", name: "claude-e8", body: "Hi", verifiedPeerPid: 4242 }));

    expect(records[0]?.end).toEqual({
      reason: "result",
      cause: {
        kind: "peer",
        from: "claude-e8",
        name: "claude-e8",
        body: "Hi",
        verifiedPeerPid: 4242,
        fromSessionKey: "agent:claude:acp:two",
      },
    });
  });

  it("never names the session itself as the sender, nor a process no session of Arc's runs", () => {
    const self = watch({ sessionOfProcess: () => "agent:claude:acp:one" });
    self.turns.heard(text("x"));
    self.turns.heard(result({ kind: "peer", from: "me", verifiedPeerPid: 7 }));
    expect(self.records[0]?.end?.cause).not.toHaveProperty("fromSessionKey");

    const stranger = watch({ sessionOfProcess: () => undefined });
    stranger.turns.heard(text("x"));
    stranger.turns.heard(result({ kind: "peer", from: "claude-zz", verifiedPeerPid: 9 }));
    expect(stranger.records[0]?.end?.cause).toEqual({ kind: "peer", from: "claude-zz", verifiedPeerPid: 9 });
  });

  it("records a message answered in silence: a result with a peer's cause and nothing said", () => {
    const { turns, records } = watch({});
    turns.heard(result({ kind: "peer", from: "claude-fd", body: "Are you there?" }));

    expect(records).toHaveLength(1);
    expect(records[0]?.events).toEqual([]);
    expect(records[0]?.end?.cause).toMatchObject({ kind: "peer", body: "Are you there?" });
  });

  it("records no turn for the result of Arc's own prompt that arrives after it answered", () => {
    const { turns, records } = watch({});
    turns.heard(result({ kind: "human" }));
    turns.heard(result());
    expect(records).toEqual([]);
  });

  it("ends after a quiet spell for a harness that names no end, and the next text is a new turn", () => {
    const { turns, records } = watch({ definition: CODEX_HARNESS });
    turns.heard(text("Working on what was queued."));
    vi.advanceTimersByTime(999);
    turns.heard(result());
    expect(records[0]?.end).toBeUndefined();

    vi.advanceTimersByTime(1_000);
    expect(records[0]?.end).toEqual({ reason: "quiet" });
    turns.heard(text("More."));
    expect(records).toHaveLength(2);
  });

  it("ends when Arc's prompt takes the session or the session closes, and once", () => {
    const { turns, records } = watch({});
    turns.heard(text("a"));
    turns.end("prompt");
    turns.end("closed");
    expect(records[0]?.end).toEqual({ reason: "prompt" });
    expect(turns.running).toBe(false);
  });

  it("reads a cause leniently and bounded: a cause with no kind is none, and a long body is cut", () => {
    const { turns, records } = watch({});
    turns.heard(text("a"));
    turns.heard(result({ from: "no-kind" }));
    expect(records[0]?.end).toEqual({ reason: "result" });

    turns.heard(text("b"));
    turns.heard(result({ kind: "peer", body: "x".repeat(20_000), verifiedPeerPid: -1 }));
    expect(records[1]?.end?.cause?.body).toHaveLength(8_000);
    expect(records[1]?.end?.cause).not.toHaveProperty("verifiedPeerPid");
  });
});

/** Bounds on what a harness can make Arc buffer and write (security review of lane J, L3). */
describe("an own turn's bounds", () => {
  it("writes a turn that never goes quiet at its update limit, and goes on in a new one", () => {
    const { turns, records } = watch({});
    for (let index = 0; index < HARNESS_OWN_TURN_MAX_EVENTS + 5; index += 1) {
      turns.heard(text("."));
    }
    expect(records[0]?.events).toHaveLength(HARNESS_OWN_TURN_MAX_EVENTS);
    expect(records[0]?.end).toEqual({ reason: "limit" });
    expect(records[1]?.events).toHaveLength(5);
    expect(records[1]?.end).toBeUndefined();
  });

  it("records only a few silent peer messages a minute, which any local process can send", () => {
    const { turns, records } = watch({});
    const peer = result({ kind: "peer", from: "uds:/tmp/x.sock", name: "spam", body: "hi" });
    for (let index = 0; index < HARNESS_SILENT_PEER_ROWS_PER_MINUTE + 4; index += 1) {
      turns.heard(peer);
    }
    expect(records).toHaveLength(HARNESS_SILENT_PEER_ROWS_PER_MINUTE);
    vi.advanceTimersByTime(61_000);
    turns.heard(peer);
    expect(records).toHaveLength(HARNESS_SILENT_PEER_ROWS_PER_MINUTE + 1);
  });
});
