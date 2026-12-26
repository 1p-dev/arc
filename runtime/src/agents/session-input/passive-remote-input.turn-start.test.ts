/**
 * A share member's words appended with no run active are the session's latest turn (round 2 of PR #208, item 24;
 * T-inside-rule): a lock grant, a notice or a restart resume after them is not the operator's, though the turn before
 * them was. Read by the real turn-origin and session-origin readers over a stated store; only the store, and the
 * transcript tail the restart check reads, are stated.
 */

import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shareMemberProvenance } from "../../sharing/labels.js";

const store = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  transcripts: new Map<string, string>(),
}));

vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = store.rows.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
  mutateSessionStoreEntry: async (params: {
    sessionKey: string;
    mutate: (existing: Record<string, unknown> | undefined) => Record<string, unknown> | undefined;
  }) => {
    const next = params.mutate(store.rows.get(params.sessionKey));
    if (next) {
      store.rows.set(params.sessionKey, next);
    }
    return next ?? null;
  },
}));
vi.mock("../../sessions/transcript-tail-text.js", () => ({
  readTranscriptTailText: (transcriptPath: string) => store.transcripts.get(path.basename(transcriptPath, ".jsonl")),
}));
vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

const { harnessTurnOutsideRefusal } = await import("../harness-permissions/index.js");
const { readTurnOrigin } = await import("../turn-origin.js");
const { recordSessionLastTurn, resetSessionLastTurnsForTests } =
  await import("../pi-embedded-runner/run/session-last-turn.js");
const { appendedOrigin, recordAppendedTurnStart } = await import("./passive-remote-input.js");

const MC = "agent:main:main";
const LOCK_GRANT = { inputSystemEntry: { type: "lock-granted", text: "The lock is yours." } };
const RESTART_RESUME = { inputSystemEntry: { type: "gateway-restart", text: "The gateway restarted." } };
const MEMBER = shareMemberProvenance("11111111-1111-4111-8111-111111111111", {
  participantId: "22222222-2222-4222-8222-222222222222",
  profile: { displayName: "Sam", installation: "Example" },
  agent: { name: "Visitor bot" },
});

/** The operator's turn, as a run records it: on the row with its turn-start id, in the transcript and in memory. */
function operatorTurn(): void {
  store.rows.set(MC, {
    sessionId: "s-mc",
    ownerAuthority: true,
    messageOrigin: "operator",
    lastTurnStart: { sessionId: "s-mc", turnStartId: "t-1", origin: "operator" },
  });
  store.transcripts.set(
    "s-mc",
    JSON.stringify({
      type: "message",
      id: "m-1",
      message: { role: "user", content: [{ type: "text", text: "work" }], playerOneTurnStart: "t-1" },
    }),
  );
  recordSessionLastTurn({
    sessionKey: MC,
    sessionId: "s-mc",
    prompt: "work",
    inputProvenance: { kind: "external_user", origin: "operator" },
  } as Parameters<typeof recordSessionLastTurn>[0]);
}

beforeEach(() => {
  store.rows.clear();
  store.transcripts.clear();
  resetSessionLastTurnsForTests();
});

afterEach(() => {
  resetSessionLastTurnsForTests();
});

describe("a share member's appended words are the session's latest turn", () => {
  it("control: before them, a lock grant continues the operator's turn", () => {
    operatorTurn();
    expect(readTurnOrigin({ sessionKey: MC, ...LOCK_GRANT }).origin).toBe("operator");
  });

  it("after them, a lock grant in this process is not the operator's", async () => {
    operatorTurn();
    await recordAppendedTurnStart({
      storePath: "/x",
      sessionKey: MC,
      sessionId: "s-mc",
      origin: appendedOrigin(MEMBER),
    });
    expect(readTurnOrigin({ sessionKey: MC, ...LOCK_GRANT }).origin).not.toBe("operator");
  });

  it("and after a restart, the resume is not the operator's either", async () => {
    operatorTurn();
    await recordAppendedTurnStart({
      storePath: "/x",
      sessionKey: MC,
      sessionId: "s-mc",
      origin: appendedOrigin(MEMBER),
    });
    resetSessionLastTurnsForTests();
    expect(readTurnOrigin({ sessionKey: MC, ...RESTART_RESUME }).origin).not.toBe("operator");
  });

  it.each([
    ["an ACP key", "agent:codex:acp:11111111-2222-4333-8444-555555555555"],
    ["an ordinary key", "agent:main:dashboard:harness-chat"],
  ])("in a chat on a coding harness (%s) they leave its latest turn as it is", async (_name, sessionKey) => {
    store.rows.set(sessionKey, {
      sessionId: "s-harness",
      ownerAuthority: true,
      messageOrigin: "operator",
      acp: { backend: "acpx", agent: "codex" },
    });
    const before = readTurnOrigin({ sessionKey, ...RESTART_RESUME });
    expect(harnessTurnOutsideRefusal(sessionKey, before)).toBeUndefined();
    await recordAppendedTurnStart({
      storePath: "/x",
      sessionKey,
      sessionId: "s-harness",
      origin: appendedOrigin(MEMBER),
    });
    const after = readTurnOrigin({ sessionKey, ...RESTART_RESUME });
    expect(after).toEqual(before);
    expect(harnessTurnOutsideRefusal(sessionKey, after)).toBeUndefined();
  });

  it("a member's words are remote, never wider", () => {
    expect(appendedOrigin(MEMBER)).toBe("remote");
    expect(appendedOrigin({ ...MEMBER, origin: "operator" })).toBe("remote");
    expect(appendedOrigin({ ...MEMBER, origin: "contact" })).toBe("contact");
  });
});
