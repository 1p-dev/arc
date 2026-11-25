/**
 * Nobody outside drives a coding harness (`drive.ts`,
 * `harnessTurnOutsideRefusal`). The hostile cases are the doors an outside
 * message reaches a harness by: a contact on a channel, a remote peer (another
 * instance, an outside harness on the MCP), a message passed on from either,
 * and a turn with no stamp at all.
 */

import { describe, expect, it, vi } from "vitest";
import { MCP_HARNESS_CHANNEL } from "../../sessions/remote-author.js";
import { readTurnOrigin } from "../turn-origin.js";

vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  // The harness session's row records no origin of its own, so each turn is judged by its message.
  readSessionOrigin: () => undefined,
  readSessionLastTurnOrigin: () => undefined,
}));

const { harnessTurnOutsideRefusal } = await import("./drive.js");

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";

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
    [
      "a scheduled job the operator made, which carries the operator's standing",
      {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "cron:job-1",
          origin: "operator",
        },
      },
    ],
  ] as const)("takes %s", (_name, facts) => {
    expect(harnessTurnOutsideRefusal(HARNESS, originOf(facts as Parameters<typeof readTurnOrigin>[0]))).toBeUndefined();
  });

  // T-inside-rule: an API client and an app arriving directly are outside, the bare local CLI (owner, no authority
  // source) included.
  it.each([
    ["the local CLI, which states the owner and no authority source (an API client)", { senderIsOwner: true }],
    ["an app on the API", { inputProvenance: { kind: "external_user", sourceChannel: "openai-http" } }],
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

  // The orchestrator's ruling on review finding L10: a job's turn may drive a harness only on its maker's standing.
  it("refuses a scheduled job's turn that records no maker", () => {
    const refusal = harnessTurnOutsideRefusal(HARNESS, originOf({ trigger: "cron" }));
    expect(refusal).toContain("came from somebody outside");
    expect(harnessTurnOutsideRefusal(HARNESS, { origin: "cron", passedOn: false })).toBeDefined();
  });

  it("refuses a scheduled job a contact made", () => {
    const origin = originOf({
      inputProvenance: { kind: "inter_session", sourceSessionKey: "cron:job-2", origin: "contact" },
    });
    expect(harnessTurnOutsideRefusal(HARNESS, origin)).toContain("came from somebody outside");
  });

  it("refuses a turn nothing stamped", () => {
    expect(harnessTurnOutsideRefusal(HARNESS, { passedOn: true })).toBeDefined();
  });
});
