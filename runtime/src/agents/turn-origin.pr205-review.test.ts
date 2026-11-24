/**
 * PR 205 review proofs (review/pr205-proofs). Same harness as turn-origin.system-entry.test.ts.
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

beforeEach(() => {
  rows.session.clear();
  rows.lastTurn.clear();
  resetSessionLastTurnsForTests();
});

afterEach(() => {
  resetSessionLastTurnsForTests();
});

describe("review: an origin-less turn the row did not record", () => {
  // persistSessionLastTurn writes the row only for a turn that ends with a measured reply
  // (session-last-turn-store.ts:182-185), so a turn that errors or is stopped leaves the previous turn's record.
  // readLastTurnStamp then falls through from the in-memory turn (no origin) to that stale row origin.
  for (const sessionKey of [TEAMMATE, WORKER, HARNESS, OPERATOR_CHAT]) {
    it(`${sessionKey}: an earlier operator turn on the row, then an unstamped peer turn: the grant is not the operator's`, () => {
      rows.lastTurn.set(sessionKey, "operator");
      recordTurn(sessionKey, { kind: "inter_session", sourceSessionKey: TEAMMATE, sourceTool: "harness-peer" });
      const turn = readTurnOrigin({ sessionKey, ...LOCK_GRANT });
      expect(turn.origin).not.toBe("operator");
    });
  }

  it("after a restart cut the unstamped turn off, the resume does not take the earlier operator turn's origin", () => {
    // Process memory is gone and the restart entry carries no origin (gateway/active-runs.ts
    // buildGatewayInterruptionInput). The reviewer's proof documented the bug: the cut-off turn never reached the row,
    // so the resume took the earlier operator turn's origin. With the fix, every turn records its start on the row
    // (`persistSessionTurnStart`), and the row's last-turn origin (`readSessionLastTurnOrigin`, mocked here) is that
    // start's: none for the cut-off turn. turn-origin.row.test.ts proves it through the real row logic.
    const turn = readTurnOrigin({ sessionKey: TEAMMATE, ...RESTART_RESUME });
    expect(turn.origin).not.toBe("operator");
  });
});
