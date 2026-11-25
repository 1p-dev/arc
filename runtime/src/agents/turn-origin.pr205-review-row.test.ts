/**
 * PR 205 review proofs, part 2: the same harness, but readSessionOrigin runs the real originOfSessionRow over a row
 * that exists and records no origin, as a helper or harness row does when the turn that spawned it had none
 * (subagent-spawn.ts:1036, acp-spawn.ts:431 record originToRecord(turn) = undefined).
 *
 * Original header: A system entry (a lock's grant, a restart's resume, a notice) inherits only an origin a turn recorded, never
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

const realRows = vi.hoisted(() => new Map<string, Record<string, unknown>>());
const rows = vi.hoisted(() => ({
  session: new Map<string, MessageOrigin>(),
  lastTurn: new Map<string, MessageOrigin>(),
}));

vi.mock("../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/session-origin.js")>();
  return {
    ...actual,
    readSessionOrigin: (sessionKey: string) => actual.originOfSessionRow(sessionKey, realRows.get(sessionKey)),
    noticeOriginForSession: (sessionKey: string | undefined) => (sessionKey ? rows.session.get(sessionKey) : undefined),
    readSessionNoticeOrigin: (sessionKey: string | undefined) =>
      sessionKey ? rows.session.get(sessionKey) : undefined,
    readSessionLastTurnOrigin: (sessionKey: string) => rows.lastTurn.get(sessionKey),
    readSessionScheduledJobs: () => ({}),
    readSessionLastTurnScheduledJobs: () => ({}),
  };
});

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
const { resolveOperatorDeviceDenial } = await import("./tools/policy/operator-devices.js");

// A teammate's session, a worker a job spawned and a coding harness: each started by an agent, so its row records no
// origin of its own.
const TEAMMATE = "agent:arc-orch:subagent:a2a-lyra";
const WORKER = "agent:coordinator:subagent:job-j1-task-t1";
const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";

/** A lock's grant: the runtime's own entry, with no stamp and not scheduled. */
const LOCK_GRANT = { inputSystemEntry: { type: "lock-granted", text: "The lock is yours." } };

beforeEach(() => {
  realRows.clear();
  rows.session.clear();
  rows.lastTurn.clear();
  resetSessionLastTurnsForTests();
});

afterEach(() => {
  resetSessionLastTurnsForTests();
});

describe("review: a helper or harness row that exists and records no origin", () => {
  for (const sessionKey of [TEAMMATE, WORKER, HARNESS]) {
    it(`${sessionKey}: no turn yet, the grant is not the operator's`, () => {
      realRows.set(sessionKey, { sessionId: "s1" });
      const turn = readTurnOrigin({ sessionKey, ...LOCK_GRANT });
      expect(turn.origin).not.toBe("operator");
    });

    it(`${sessionKey}: sessionQuestionOrigin refuses it`, () => {
      realRows.set(sessionKey, { sessionId: "s1" });
      expect(resolveOperatorDeviceDenial({ sessionKey })).toBeDefined();
    });
  }
});
