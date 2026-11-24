/**
 * A system entry (a lock's grant, a restart's resume, a notice) inherits only an origin a turn recorded, never
 * "operator" by fallback (P1, 24 Nov 2026; T-f68c23bbb670-p1).
 *
 * On main, `resolveTurnOrigin` gave an unstamped, non-scheduled system entry `lastTurnOrigin ?? sessionOrigin ??
 * systemEntryOrigin(entry)`. In a session an agent started, whose row records no origin and whose last turn had none,
 * that is "operator", not passed on: it passed `isInsideOrigin`, `originReachesOperatorDevices` and the harness
 * door's driving origins. `sessionQuestionOrigin` read a row with no origin as the operator's in the same way.
 *
 * Each case below runs a turn through the run's own last-turn record (`recordSessionLastTurn`), then a system entry
 * in the same session, as the runtime does.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageOrigin } from "../sessions/message-origin.js";

const rows = vi.hoisted(() => ({
  session: new Map<string, MessageOrigin>(),
  lastTurn: new Map<string, MessageOrigin>(),
}));

vi.mock("../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/session-origin.js")>();
  return {
    ...actual,
    readSessionOrigin: (sessionKey: string) => rows.session.get(sessionKey),
    noticeOriginForSession: (sessionKey: string | undefined) => (sessionKey ? rows.session.get(sessionKey) : undefined),
    readSessionNoticeOrigin: (sessionKey: string | undefined) =>
      sessionKey ? rows.session.get(sessionKey) : undefined,
    readSessionLastTurnOrigin: (sessionKey: string) => rows.lastTurn.get(sessionKey),
    readSessionScheduledJobs: () => ({}),
    readSessionLastTurnScheduledJobs: () => ({}),
  };
});

// These tests state the row's last turn through the readers above; that it is the transcript's latest turn is part of
// what they state (`sessions/turn-start-transcript.ts`, `turn-origin.turn-start-id.test.ts` covers the check itself).
vi.mock("../sessions/turn-start-transcript.js", () => ({ readSessionTurnStartIsLatest: () => true }));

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
const { recordSessionLastTurn, resetSessionLastTurnsForTests } =
  await import("./pi-embedded-runner/run/session-last-turn.js");
const { deviceDenialForOrigin, resolveOperatorDeviceDenial } = await import("./tools/policy/operator-devices.js");
const { isInsideOrigin } = await import("../sessions/message-origin.js");

// A teammate's session, a worker a job spawned and a coding harness: each started by an agent, so its row records no
// origin of its own.
const TEAMMATE = "agent:arc-orch:subagent:a2a-lyra";
const WORKER = "agent:coordinator:subagent:job-j1-task-t1";
const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const OPERATOR_CHAT = "agent:main:main";

/** A lock's grant: the runtime's own entry, with no stamp and not scheduled. */
const LOCK_GRANT = { inputSystemEntry: { type: "lock-granted", text: "The lock is yours." } };
/** A restart's resume. */
const RESTART_RESUME = { inputSystemEntry: { type: "restart-resume", text: "The gateway restarted." } };

function recordTurn(sessionKey: string, inputProvenance: Record<string, unknown>): void {
  recordSessionLastTurn({ sessionKey, prompt: "work", inputProvenance } as unknown as Parameters<
    typeof recordSessionLastTurn
  >[0]);
}

function expectOutside(sessionKey: string): void {
  for (const entry of [LOCK_GRANT, RESTART_RESUME]) {
    const turn = readTurnOrigin({ sessionKey, ...entry });
    expect(turn.origin).not.toBe("operator");
    expect(isInsideOrigin(turn.origin)).toBe(false);
    // No paired computer, and no harness drive: the door's driving origins are operator, hook and api.
    expect(deviceDenialForOrigin(turn)).toBeDefined();
    expect(["operator", "hook", "api"]).not.toContain(turn.origin);
  }
}

beforeEach(() => {
  rows.session.clear();
  rows.lastTurn.clear();
  resetSessionLastTurnsForTests();
});

afterEach(() => {
  resetSessionLastTurnsForTests();
});

describe("a system entry after a turn with no origin, in a session an agent started", () => {
  it("an unstamped teammate turn's continuation is not the operator's", () => {
    recordTurn(TEAMMATE, { kind: "inter_session", sourceSessionKey: "agent:main:main", sourceTool: "teammate" });
    expectOutside(TEAMMATE);
  });

  it("a worker task_spawn_worker started: its continuation is not the operator's", () => {
    recordTurn(WORKER, {
      kind: "inter_session",
      sourceSessionKey: "agent:coordinator:main",
      sourceTool: "task_spawn_worker",
    });
    expectOutside(WORKER);
  });

  it("a harness's own peer message: its continuation is not the operator's", () => {
    recordTurn(HARNESS, { kind: "inter_session", sourceSessionKey: TEAMMATE, sourceTool: "harness-peer" });
    expectOutside(HARNESS);
  });

  it("an app credential's declared turn: its continuation reaches no harness and no paired computer", () => {
    // What an app could send `agent` before the gateway refused it: a message from another session with no origin.
    recordTurn(TEAMMATE, { kind: "inter_session", sourceSessionKey: "agent:main:main", sourceTool: "teammate" });
    expectOutside(TEAMMATE);
  });

  it("a session an agent started, with no turn recorded yet, gets no operator origin from its door", () => {
    expectOutside(TEAMMATE);
  });
});

describe("the operator's own chat is unchanged", () => {
  it("continues the operator's own turn as the operator's", () => {
    recordTurn(OPERATOR_CHAT, { kind: "external_user", sourceChannel: "webchat", origin: "operator" });
    expect(readTurnOrigin({ sessionKey: OPERATOR_CHAT, ...LOCK_GRANT })).toMatchObject({
      origin: "operator",
      passedOn: false,
    });
  });

  it("continues a turn its row records as the operator's, after a restart", () => {
    rows.lastTurn.set(OPERATOR_CHAT, "operator");
    expect(readTurnOrigin({ sessionKey: OPERATOR_CHAT, ...RESTART_RESUME }).origin).toBe("operator");
  });

  // Pins and the tools offered take the door's origin as before; the inside rule does not (T-inside-rule).
  it("takes the operator's origin by its door when it has no turn yet, marked as the door's", () => {
    const turn = readTurnOrigin({ sessionKey: OPERATOR_CHAT, ...LOCK_GRANT });
    expect(turn.origin).toBe("operator");
    expect(turn.doorDefault).toBe(true);
    // And the door's origin is never the message's: the run stamps that, and the session's record of its latest turn
    // would read it later as a plain, recorded operator turn (the #208 second look, item 9).
    expect(turn.messageOrigin).toBeUndefined();
  });
});

describe("a question about a session with no turn named (sessionQuestionOrigin)", () => {
  it("refuses a session an agent started whose row records no origin", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: TEAMMATE })).toBeDefined();
    expect(resolveOperatorDeviceDenial({ sessionKey: HARNESS })).toBeDefined();
  });

  // T-inside-rule (trust, 08:18): a row that records no origin is outside, whatever its door.
  it("answers only for a session its row records as the operator's", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: OPERATOR_CHAT })).toBeDefined();
    rows.session.set(TEAMMATE, "operator");
    expect(resolveOperatorDeviceDenial({ sessionKey: TEAMMATE })).toBeUndefined();
  });
});
