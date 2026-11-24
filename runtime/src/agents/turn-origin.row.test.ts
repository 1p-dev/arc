/**
 * A system entry reads the last turn and the session's origin from the REAL row logic (`sessions/session-origin.ts`),
 * with only the store itself stated here (PR #205 round 2, T-f68c23bbb670-p1).
 *
 * - The row's `lastTurn` is written only for a turn that ends with a measured reply, so after an origin-less turn that
 *   errored or was stopped it still holds the turn before. After a gateway restart the process remembers nothing, and
 *   the row alone decides. Every turn now records its origin on the row as it starts (`lastTurnStart`), and a row
 *   that cannot show its last turn's start gives none.
 * - A helper's or harness's row, or any row an agent created (`spawnedBy`, whatever its key), with no origin of its
 *   own has none: never the operator's by default.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock("../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = store.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
}));

// The transcript's tail, by transcript id: the latest turn's start id is read from it (`sessions/turn-start-transcript.ts`).
const transcripts = vi.hoisted(() => new Map<string, string>());
vi.mock("../sessions/transcript-tail-text.js", () => ({
  readTranscriptTailText: (transcriptPath: string) =>
    transcripts.get(
      transcriptPath
        .split("/")
        .pop()
        ?.replace(/\.jsonl$/, "") ?? "",
    ),
}));

vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));

vi.mock("../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey: string) => sessionKey,
}));

vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));

const { readTurnOrigin } = await import("./turn-origin.js");
const { resetSessionLastTurnsForTests } = await import("./pi-embedded-runner/run/session-last-turn.js");
const { deviceDenialForOrigin, resolveOperatorDeviceDenial } = await import("./tools/policy/operator-devices.js");

const TEAMMATE = "agent:arc-orch:subagent:a2a-lyra";
const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
// A session `teammate` start created under a key it named (`agent:<id>:aa:<uuid>`), which reads like an ordinary chat.
const NAMED_KEY = "agent:arc-orch:aa:22222222-2222-4222-8222-222222222222";
const OPERATOR_CHAT = "agent:main:main";

/** The row's `lastTurn` for an operator turn that ended with a measured reply (`toStoredSessionLastTurn`). */
const OPERATOR_LAST_TURN = {
  sessionId: "s1",
  turn: { inputProvenance: { kind: "external_user", origin: "operator" } },
};

const RESTART_RESUME = { inputSystemEntry: { type: "restart-resume", text: "The gateway restarted." } };
const LOCK_GRANT = { inputSystemEntry: { type: "lock-granted", text: "The lock is yours." } };

function expectNotOperator(sessionKey: string, entry: Record<string, unknown>): void {
  const turn = readTurnOrigin({ sessionKey, ...entry });
  expect(turn.origin).not.toBe("operator");
  expect(deviceDenialForOrigin(turn)).toBeDefined();
}

beforeEach(() => {
  store.clear();
  transcripts.clear();
  resetSessionLastTurnsForTests();
});

afterEach(() => {
  resetSessionLastTurnsForTests();
});

describe("after a gateway restart, the row alone decides what a system entry continues", () => {
  for (const [how, sessionKey] of [
    ["errored", TEAMMATE],
    ["was stopped", HARNESS],
    ["errored", OPERATOR_CHAT],
  ] as const) {
    it(`an origin-less turn that ${how}, after an operator turn, leaves the resume with no origin (${sessionKey})`, () => {
      // The operator's turn ended with a reply and wrote `lastTurn`; the next turn had no origin, started (and wrote
      // its start) and then ended with no measured reply, so `lastTurn` still names the operator's.
      store.set(sessionKey, {
        sessionId: "s1",
        messageOrigin: "operator",
        lastTurn: OPERATOR_LAST_TURN,
        lastTurnStart: { sessionId: "s1" },
      });
      expectNotOperator(sessionKey, RESTART_RESUME);
      expectNotOperator(sessionKey, LOCK_GRANT);
    });
  }

  it("a row whose last turn's start is not on record gives no origin (it cannot show its last turn is the latest)", () => {
    store.set(TEAMMATE, { sessionId: "s1", messageOrigin: "operator", lastTurn: OPERATOR_LAST_TURN });
    expectNotOperator(TEAMMATE, RESTART_RESUME);
  });

  it("a start recorded for an earlier transcript is not this one's", () => {
    store.set(TEAMMATE, {
      sessionId: "s2",
      messageOrigin: "operator",
      lastTurnStart: { sessionId: "s1", origin: "operator" },
    });
    expectNotOperator(TEAMMATE, RESTART_RESUME);
  });

  it("control: the operator's own chat continues the operator's turn after a restart", () => {
    store.set(OPERATOR_CHAT, {
      sessionId: "s1",
      lastTurn: OPERATOR_LAST_TURN,
      lastTurnStart: { sessionId: "s1", turnStartId: "t1", origin: "operator" },
    });
    // Its transcript's latest turn is that start's (T-inside-rule: the row's start counts only then).
    transcripts.set(
      "s1",
      JSON.stringify({ type: "message", message: { role: "user", content: "hi", playerOneTurnStart: "t1" } }),
    );
    expect(readTurnOrigin({ sessionKey: OPERATOR_CHAT, ...RESTART_RESUME })).toMatchObject({
      origin: "operator",
      passedOn: false,
    });
  });
});

describe("a row an agent created, with no origin of its own, has none", () => {
  it.each([
    ["a helper", TEAMMATE, {}],
    ["a coding harness", HARNESS, {}],
    ["a session teammate start made under a key it named", NAMED_KEY, { spawnedBy: TEAMMATE }],
  ])(
    "%s: its first system entry is not the operator's, and it is not answered as the operator's",
    (_what, key, extra) => {
      store.set(key, { sessionId: "s1", ...extra });
      expectNotOperator(key, LOCK_GRANT);
      expect(resolveOperatorDeviceDenial({ sessionKey: key })).toBeDefined();
    },
  );

  it("control: a helper the operator's turn started keeps the operator's origin", () => {
    store.set(TEAMMATE, { sessionId: "s1", messageOrigin: "operator" });
    expect(readTurnOrigin({ sessionKey: TEAMMATE, ...LOCK_GRANT }).origin).toBe("operator");
    expect(resolveOperatorDeviceDenial({ sessionKey: TEAMMATE })).toBeUndefined();
  });

  it("control: the operator's own chat with no turn yet takes its door's origin, which the inside rule refuses", () => {
    store.set(OPERATOR_CHAT, { sessionId: "s1" });
    const turn = readTurnOrigin({ sessionKey: OPERATOR_CHAT, ...LOCK_GRANT });
    expect(turn.origin).toBe("operator");
    // The session question takes no door's origin either (trust, 08:18).
    expect(resolveOperatorDeviceDenial({ sessionKey: OPERATOR_CHAT })).toBeDefined();
    expect(resolveOperatorDeviceDenial({ sessionKey: OPERATOR_CHAT, origin: turn, byInsideRule: true })).toBeDefined();
  });
});
