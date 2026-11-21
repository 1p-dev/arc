/**
 * A coding harness's turn records where it came from when its prompt is
 * delivered, and nobody outside drives one (`harness-turn-origin.ts`). The
 * hostile cases are the doors an outside message reaches a harness by: a
 * contact on a channel, a remote peer (another instance, an outside harness on
 * the MCP), a message passed on from either, and a turn with no stamp at all.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { readRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import { MCP_HARNESS_CHANNEL } from "../../sessions/remote-author.js";

vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  // The harness session's row records no origin of its own, so each turn is judged by its message.
  readSessionOrigin: () => undefined,
  readSessionLastTurnOrigin: () => undefined,
}));

const {
  harnessTurnOutsideRefusal,
  holdHarnessTurnOrigin,
  readHarnessTurnOrigin,
  resetHarnessTurnOriginsForTests,
  withHarnessTurnOrigin,
} = await import("./harness-turn-origin.js");

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const OPERATOR: TurnOrigin = { origin: "operator", passedOn: false };

afterEach(() => {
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
});

describe("nobody outside drives a harness", () => {
  const originOf = (facts: Parameters<typeof readTurnOrigin>[0]) => readTurnOrigin({ sessionKey: HARNESS, ...facts });

  it("takes the operator's own message from the dashboard", () => {
    const origin = originOf({ senderIsOwner: true, ownerAuthoritySource: "connection", messageChannel: "webchat" });
    expect(harnessTurnOutsideRefusal(HARNESS, origin)).toBeUndefined();
  });

  it("takes a message from a session whose turn was the operator's", () => {
    const origin = originOf({
      inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", origin: "operator" },
    });
    expect(harnessTurnOutsideRefusal(HARNESS, origin)).toBeUndefined();
  });

  it("takes the operator's own harness on an owner-flagged MCP key, and refuses one without the flag", () => {
    const peer = { inputProvenance: { kind: "remote_peer" as const, sourceChannel: MCP_HARNESS_CHANNEL } };
    const delegated = originOf({ ...peer, senderIsOwner: true, ownerAuthoritySource: "delegated" });
    const plain = originOf({ ...peer, senderIsOwner: false, ownerAuthoritySource: "none" });
    expect(harnessTurnOutsideRefusal(HARNESS, delegated)).toBeUndefined();
    expect(harnessTurnOutsideRefusal(HARNESS, plain)).toContain("came from somebody outside");
  });

  it.each([
    ["the local CLI, which states the owner and no authority source (an API client)", { senderIsOwner: true }],
    ["a scheduled job the operator set up", { trigger: "cron" }],
    ["an app on the API", { inputProvenance: { kind: "external_user", sourceChannel: "openai-http" } }],
  ] as const)("takes %s, as the paired-device rule does", (_name, facts) => {
    expect(harnessTurnOutsideRefusal(HARNESS, originOf(facts as Parameters<typeof readTurnOrigin>[0]))).toBeUndefined();
  });

  it.each([
    ["a contact on a channel", { senderIsOwner: false, messageChannel: "telegram" }],
    ["a remote peer (another instance, an outside harness on the MCP)", { inputProvenance: { kind: "remote_peer" } }],
    [
      "a message passed on from a contact's turn",
      { inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", origin: "contact" } },
    ],
    [
      "a message from another session with no stamp",
      { inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main" } },
    ],
  ] as const)("refuses %s", (_name, facts) => {
    const origin = originOf(facts as Parameters<typeof readTurnOrigin>[0]);
    const refusal = harnessTurnOutsideRefusal(HARNESS, origin);
    expect(refusal).toContain("came from somebody outside");
  });

  it("refuses a turn nothing stamped", () => {
    expect(harnessTurnOutsideRefusal(HARNESS, { passedOn: true })).toBeDefined();
  });
});
