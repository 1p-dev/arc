/**
 * A coding harness's turn records where it came from when its prompt is
 * delivered, and nobody outside drives one (`harness-turn-origin.ts`). The
 * hostile cases are the doors an outside message reaches a harness by: a
 * contact on a channel, a remote peer (another instance, an outside harness on
 * the MCP), a message passed on from either, and a turn with no stamp at all.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { readRunTurnOrigin, resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import type { MessageOrigin, TurnOrigin } from "../../sessions/message-origin.js";

const sessionOriginMock = vi.hoisted(() => ({
  origin: undefined as MessageOrigin | undefined,
  lastTurnRecorded: false,
  lastTurnOrigin: undefined as MessageOrigin | undefined,
  throwOnOrigin: false,
  turnStartCheck: { status: "matched" as const } as { status: "matched" | "mismatched" | "missing" | "unreadable" },
}));

vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  readSessionOrigin: () => {
    if (sessionOriginMock.throwOnOrigin) {
      throw new Error("store unreadable");
    }
    return sessionOriginMock.origin;
  },
  readSessionLastTurnRecorded: () => sessionOriginMock.lastTurnRecorded,
  readSessionLastTurnOrigin: () => sessionOriginMock.lastTurnOrigin,
}));

vi.mock("../../sessions/turn-start-transcript.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/turn-start-transcript.js")>()),
  readSessionTurnStartCheck: () => sessionOriginMock.turnStartCheck,
  readSessionPredatesTurnStarts: () => false,
}));

const {
  holdHarnessTurnOrigin,
  readHarnessBetweenTurnsOrigin,
  readHarnessTurnOrigin,
  resetHarnessTurnOriginsForTests,
  withHarnessTurnOrigin,
} = await import("./harness-turn-origin.js");

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const OPERATOR: TurnOrigin = { origin: "operator", passedOn: false };

afterEach(() => {
  sessionOriginMock.origin = undefined;
  sessionOriginMock.lastTurnRecorded = false;
  sessionOriginMock.lastTurnOrigin = undefined;
  sessionOriginMock.throwOnOrigin = false;
  sessionOriginMock.turnStartCheck = { status: "matched" };
  resetHarnessTurnOriginsForTests();
  resetRunTurnOriginsForTest();
});

describe("the origin a harness turn records", () => {
  it("is held under the turn's run while it runs, and outside once it is let go", () => {
    const release = holdHarnessTurnOrigin({ sessionKey: HARNESS, runId: "run-1", origin: OPERATOR });

    expect(readHarnessTurnOrigin(HARNESS)).toEqual({ runId: "run-1", origin: OPERATOR });
    // The run holds it too, so `teammate` start and the device rule read the same answer by run id.
    expect(readRunTurnOrigin("run-1")).toEqual(OPERATOR);

    release();
    expect(readHarnessTurnOrigin(HARNESS)).toEqual({ origin: { passedOn: true } });
    expect(readRunTurnOrigin("run-1")).toEqual({ passedOn: true });
  });

  it("is outside for a session no turn of which is running: never the operator's by default", () => {
    expect(readHarnessTurnOrigin(HARNESS)).toEqual({ origin: { passedOn: true } });
  });

  it("is the newer turn's when a newer turn takes the session, and letting the older go keeps it", () => {
    const releaseOld = holdHarnessTurnOrigin({ sessionKey: HARNESS, runId: "run-old", origin: OPERATOR });
    const contact: TurnOrigin = { origin: "contact", passedOn: false };
    holdHarnessTurnOrigin({ sessionKey: HARNESS, runId: "run-new", origin: contact });

    releaseOld();
    expect(readHarnessTurnOrigin(HARNESS)).toEqual({ runId: "run-new", origin: contact });
  });

  it("is found under the session's key in any case and spacing, as the credential names it", () => {
    holdHarnessTurnOrigin({ sessionKey: HARNESS.toUpperCase(), runId: "run-1", origin: OPERATOR });
    expect(readHarnessTurnOrigin(` ${HARNESS} `).origin).toEqual(OPERATOR);
  });

  it("is held from the turn's start to its end, around the caller's own hooks", async () => {
    const seen: string[] = [];
    const input = withHarnessTurnOrigin(
      {
        cfg: {},
        sessionKey: HARNESS,
        text: "go",
        mode: "prompt",
        requestId: "run-7",
        onTurnStart: () => {
          seen.push(`start:${readHarnessTurnOrigin(HARNESS).runId}`);
        },
        onTurnSettled: () => {
          seen.push(`settled:${readHarnessTurnOrigin(HARNESS).runId ?? "none"}`);
        },
      },
      OPERATOR,
    );

    expect(readHarnessTurnOrigin(HARNESS).runId).toBeUndefined();
    await input.onTurnStart?.();
    expect(readHarnessTurnOrigin(HARNESS)).toEqual({ runId: "run-7", origin: OPERATOR });
    await input.onTurnSettled?.({ failed: false, cancelled: false });
    expect(seen).toEqual(["start:run-7", "settled:none"]);
    expect(readHarnessTurnOrigin(HARNESS).runId).toBeUndefined();
  });

  it("holds nothing for a turn that never took the session (settled without a start)", async () => {
    const input = withHarnessTurnOrigin(
      { cfg: {}, sessionKey: HARNESS, text: "go", mode: "prompt", requestId: "run-8" },
      OPERATOR,
    );
    await input.onTurnSettled?.({ failed: false, cancelled: true });
    expect(readHarnessTurnOrigin(HARNESS).runId).toBeUndefined();
  });

  // A-1127-11: a person's own chat is held with the turn for the pool, and the row records it as the turn starts so a
  // restart's resume of it keeps the verdict; any other turn carries neither.
  it("holds and records a person's own chat, and nothing for any other turn", async () => {
    const own = withHarnessTurnOrigin(
      { cfg: {}, sessionKey: HARNESS, text: "go", mode: "prompt", requestId: "run-8" },
      OPERATOR,
      { personsOwnChat: true },
    );
    expect(own.ownChatTurn).toBe(true);
    await own.onTurnStart?.();
    expect(readHarnessTurnOrigin(HARNESS).personsOwnChat).toBe(true);
    await own.onTurnSettled?.({ failed: false, cancelled: false });
    expect(readHarnessTurnOrigin(HARNESS).personsOwnChat).toBeUndefined();
    const other = withHarnessTurnOrigin(
      { cfg: {}, sessionKey: HARNESS, text: "go", mode: "prompt", requestId: "run-9" },
      OPERATOR,
    );
    expect(other.ownChatTurn).toBeUndefined();
    await other.onTurnStart?.();
    expect(readHarnessTurnOrigin(HARNESS).personsOwnChat).toBeUndefined();
  });
});

describe("readHarnessBetweenTurnsOrigin (T-b491e53fd0ad)", () => {
  it("returns the session row origin when no turn has run yet, and fails closed when unrecorded", () => {
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ passedOn: true });

    sessionOriginMock.origin = "operator";
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "operator", passedOn: true });

    sessionOriginMock.origin = "api";
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "api", passedOn: true });

    sessionOriginMock.origin = "direct";
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "direct", passedOn: true });

    sessionOriginMock.origin = "remote";
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "remote", passedOn: true });
  });

  it("keeps api origin when combined with operator, direct, or an unrecorded row", () => {
    // api row + settled operator turn -> stays api
    sessionOriginMock.origin = "api";
    holdHarnessTurnOrigin({ sessionKey: HARNESS, runId: "r-op", origin: OPERATOR })();
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "api", passedOn: true });

    // api row + settled direct turn -> stays api (never weakened to contact)
    holdHarnessTurnOrigin({ sessionKey: HARNESS, runId: "r-dir", origin: { origin: "direct", passedOn: false } })();
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "api", passedOn: true });

    // operator row + settled api turn -> narrows to api
    resetHarnessTurnOriginsForTests();
    sessionOriginMock.origin = "operator";
    holdHarnessTurnOrigin({ sessionKey: HARNESS, runId: "r-api", origin: { origin: "api", passedOn: false } })();
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "api", passedOn: true });

    // unrecorded row + settled api turn -> stays api
    resetHarnessTurnOriginsForTests();
    sessionOriginMock.origin = undefined;
    holdHarnessTurnOrigin({ sessionKey: HARNESS, runId: "r-api2", origin: { origin: "api", passedOn: false } })();
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "api", passedOn: true });
  });

  it("keeps contact (direct) and visitor (remote) row origins even after a settled operator turn", () => {
    sessionOriginMock.origin = "direct";
    holdHarnessTurnOrigin({ sessionKey: HARNESS, runId: "r-op-on-direct", origin: OPERATOR })();
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "direct", passedOn: true });

    resetHarnessTurnOriginsForTests();
    sessionOriginMock.origin = "remote";
    holdHarnessTurnOrigin({ sessionKey: HARNESS, runId: "r-op-on-remote", origin: OPERATOR })();
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "remote", passedOn: true });
  });

  it("never widens an unrecorded row or unproven operator turn to operator", () => {
    // unrecorded row + settled operator turn -> outside
    sessionOriginMock.origin = undefined;
    holdHarnessTurnOrigin({ sessionKey: HARNESS, runId: "r-op", origin: OPERATOR })();
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ passedOn: true });

    // operator row + settled doorDefault turn -> outside
    resetHarnessTurnOriginsForTests();
    sessionOriginMock.origin = "operator";
    holdHarnessTurnOrigin({
      sessionKey: HARNESS,
      runId: "r-door",
      origin: { origin: "operator", passedOn: false, doorDefault: true },
    })();
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toMatchObject({ passedOn: true, doorDefault: true });
    expect(readHarnessBetweenTurnsOrigin(HARNESS).origin).toBeUndefined();

    // operator row + settled sessionRefused turn -> outside
    resetHarnessTurnOriginsForTests();
    sessionOriginMock.origin = "operator";
    holdHarnessTurnOrigin({
      sessionKey: HARNESS,
      runId: "r-refused",
      origin: { origin: "operator", passedOn: false, sessionRefused: true },
    })();
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toMatchObject({ passedOn: true, sessionRefused: true });
    expect(readHarnessBetweenTurnsOrigin(HARNESS).origin).toBeUndefined();
  });

  it("honours persisted lastTurnStart after a restart and fails closed on transcript mismatch or unreadable store", () => {
    // Post-restart: operator row, persisted lastTurnStart is api
    sessionOriginMock.origin = "operator";
    sessionOriginMock.lastTurnRecorded = true;
    sessionOriginMock.lastTurnOrigin = "api";
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "api", passedOn: true });

    // Post-restart: operator row, persisted operator lastTurnStart with matched transcript
    sessionOriginMock.lastTurnOrigin = "operator";
    sessionOriginMock.turnStartCheck = { status: "matched" };
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "operator", passedOn: true });

    // Post-restart: operator row, persisted operator lastTurnStart with mismatched transcript -> fails closed
    sessionOriginMock.turnStartCheck = { status: "mismatched" };
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({
      passedOn: true,
      unverifiedReason: "turn-start-mismatch",
    });

    // Unreadable store fails closed; preserves in-process api origin if known
    sessionOriginMock.throwOnOrigin = true;
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ passedOn: true, unreadable: true });
    holdHarnessTurnOrigin({
      sessionKey: HARNESS,
      runId: "r-api-unreadable",
      origin: { origin: "api", passedOn: false },
    })();
    expect(readHarnessBetweenTurnsOrigin(HARNESS)).toEqual({ origin: "api", passedOn: true, unreadable: true });
  });
});
