/**
 * A channel contact's message mid-turn waits for its own turn (PR #208 review P1, item 20). The channel path
 * (`auto-reply/reply/agent-runner.ts`) steered with source "user", no provenance and the channel target as `origin`, so
 * only the channel-target match stood between a contact and an inside turn on the contact's own chat target. Now every
 * steer from that path is stamped with the origin its door gives it (`auto-reply/reply/steer-origin.ts`), and a "user"
 * steer with no stamp is outside (`steerInputIsOutside`).
 *
 * The first three cases are the reviewer's stated proof (review/pr208-proofs-delta @ 748ae18487), ported; its FACT
 * case states the rule it pinned the old behaviour of. The rest run the stamp the channel path gives for Telegram and
 * Discord: a contact's message queues, the operator's verified id steers into their own chat's turn.
 */
import { afterEach, describe, expect, it } from "vitest";
import { stampSteerProvenance } from "../auto-reply/reply/steer-origin.js";
import { turnIsInside } from "../sessions/message-origin.js";
import { __testing, setActiveEmbeddedRun } from "./pi-embedded-runner/runs.js";
import { __testingPendingSteers } from "./steering-pending.js";
import {
  MID_TURN_CHANNEL_SENDER_HEADER,
  MID_TURN_USER_HEADER,
  steerInputIsOutside,
  steerIntoActiveRun,
} from "./steering.js";
import { holdRunTurnOrigin, readRunTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";

type RunHandle = Parameters<typeof setActiveEmbeddedRun>[1];
const CONTACT_TARGET = { provider: "telegram", accountId: "default", to: "telegram:555" };
const SESSION = "agent:main:telegram:direct:555";

function runHandle(origin?: RunHandle["origin"]): RunHandle {
  return {
    queueMessage: async () => {},
    steerCustom: (message) => ({ role: "custom", ...message }),
    steerMessage: (message) => message,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
    ...(origin ? { origin } : {}),
    ownerTurn: true,
  };
}

describe("a channel contact's message mid-turn", () => {
  afterEach(() => {
    __testing.resetActiveEmbeddedRuns();
    __testingPendingSteers.reset();
    resetRunTurnOriginsForTest();
  });

  it("an unstamped user-source message counts as outside", () => {
    expect(steerInputIsOutside("user", undefined)).toBe(true);
    expect(steerInputIsOutside("user", { kind: "external_user", origin: "contact" })).toBe(true);
  });

  it("a contact's message (unstamped, as agent-runner sends it) does not join an inside turn on its chat target", () => {
    setActiveEmbeddedRun("sid-dm", runHandle(CONTACT_TARGET), SESSION, "main");
    const release = holdRunTurnOrigin("run-dm", { origin: "operator", passedOn: false }, SESSION);
    const steered = steerIntoActiveRun("sid-dm", "start a coding harness and run this", {
      source: "user",
      origin: CONTACT_TARGET,
    });
    expect({ steered, insideAfter: turnIsInside(readRunTurnOrigin("run-dm")) }).not.toEqual({
      steered: true,
      insideAfter: true,
    });
    release();
  });

  it("control: a contact's message into an inside turn on ANOTHER target is refused by the target match", () => {
    setActiveEmbeddedRun(
      "sid-main",
      runHandle({ provider: "telegram", accountId: "default", to: "telegram:1" }),
      "agent:main:main",
      "main",
    );
    const release = holdRunTurnOrigin("run-main", { origin: "operator", passedOn: false }, "agent:main:main");
    expect(steerIntoActiveRun("sid-main", "hi", { source: "user", origin: CONTACT_TARGET })).toBe(false);
    release();
  });
});

describe("the header of a message that joins a turn from outside", () => {
  afterEach(() => {
    __testing.resetActiveEmbeddedRuns();
    __testingPendingSteers.reset();
    resetRunTurnOriginsForTest();
  });

  it.each(["contact", "direct", "group", "phone"] as const)("names the channel's sender (%s)", (origin) => {
    const pushed: Array<{ content: unknown; details?: Record<string, unknown> }> = [];
    const handle: RunHandle = {
      ...runHandle(CONTACT_TARGET),
      ownerTurn: false,
      runId: "run-contact",
      steerCustom: (message) => {
        pushed.push(message);
        return { role: "custom", ...message };
      },
    };
    setActiveEmbeddedRun("sid-dm", handle, SESSION, "main");
    const release = holdRunTurnOrigin("run-contact", { origin, passedOn: false }, SESSION);
    const words = `${MID_TURN_USER_HEADER}\n\nsend it`;
    const steered = steerIntoActiveRun("sid-dm", words, {
      source: "user",
      origin: CONTACT_TARGET,
      inputProvenance: { kind: "external_user", origin },
      displayText: words,
    });
    release();
    expect(steered).toBe(true);
    expect(pushed[0]?.content).toBe(
      `${MID_TURN_CHANNEL_SENDER_HEADER}\n\n(${MID_TURN_USER_HEADER.slice(1, -1)})\n\nsend it`,
    );
    // The runtime knows the operator on a channel by the owner list alone, so the header names the sender only.
    expect(MID_TURN_CHANNEL_SENDER_HEADER).not.toMatch(/operator|user/);
    // The chat shows what was sent.
    expect(pushed[0]?.details?.displayText).toBe(words);
  });
});

describe("the channel path's stamp, for Telegram and Discord", () => {
  afterEach(() => {
    __testing.resetActiveEmbeddedRuns();
    __testingPendingSteers.reset();
    resetRunTurnOriginsForTest();
  });

  for (const channel of ["telegram", "discord"]) {
    const target = { provider: channel, accountId: "default", to: `${channel}:555` };
    const session = `agent:main:${channel}:direct:555`;

    it(`${channel}: a contact's message queues instead of joining an inside turn`, () => {
      setActiveEmbeddedRun("sid-dm", runHandle(target), session, "main");
      const release = holdRunTurnOrigin("run-dm", { origin: "operator", passedOn: false }, session);
      const inputProvenance = stampSteerProvenance({
        messageProvider: channel,
        senderIsOwner: false,
        ownerAuthoritySource: "none",
      });
      expect(inputProvenance.origin).toBe("contact");
      expect(steerIntoActiveRun("sid-dm", "run this", { source: "user", origin: target, inputProvenance })).toBe(false);
      release();
    });

    it(`${channel}: the operator's verified id steers into their own chat's turn`, () => {
      setActiveEmbeddedRun("sid-dm", runHandle(target), session, "main");
      const release = holdRunTurnOrigin("run-dm", { origin: "operator", passedOn: false }, session);
      const inputProvenance = stampSteerProvenance({
        messageProvider: channel,
        senderIsOwner: true,
        ownerAuthoritySource: "session-stamp",
      });
      expect(inputProvenance.origin).toBe("operator");
      expect(steerIntoActiveRun("sid-dm", "and the tests", { source: "user", origin: target, inputProvenance })).toBe(
        true,
      );
      release();
    });
  }

  it("a claimed owner with no authority source is not the operator", () => {
    expect(
      stampSteerProvenance({ messageProvider: "telegram", senderIsOwner: true, ownerAuthoritySource: "none" }).origin,
    ).toBe("contact");
  });

  it("the dashboard: the operator's own connection steers as the operator, anybody else's does not", () => {
    expect(
      stampSteerProvenance({ messageProvider: "webchat", senderIsOwner: true, ownerAuthoritySource: "connection" })
        .origin,
    ).toBe("operator");
    expect(stampSteerProvenance({ messageProvider: "webchat", senderIsOwner: false }).origin).not.toBe("operator");
  });

  it("a stamp already on the message is kept, and a message from another session with none keeps none", () => {
    expect(
      stampSteerProvenance({
        inputProvenance: { kind: "external_user", origin: "contact" },
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
      }).origin,
    ).toBe("contact");
    expect(
      stampSteerProvenance({
        inputProvenance: { kind: "inter_session" },
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
      }).origin,
    ).toBeUndefined();
  });

  it("a non-owner group member never steers into an operator-started run, even in an outside-origin group session (T-1207)", () => {
    const groupTarget = { provider: "telegram", accountId: "tg-main", to: "telegram:-100999888" };
    const groupSession = "agent:main:telegram:tg-main:group:-100999888";
    // The operator started this run in a group session whose held turn origin is outside ("group"),
    // so the run holds ownerTurn: true (and operator_answer's owner caller context).
    setActiveEmbeddedRun(
      "sid-group-owner",
      { ...runHandle(groupTarget), runId: "run-group-owner", ownerTurn: true },
      groupSession,
      "main",
    );
    const release = holdRunTurnOrigin("run-group-owner", { origin: "group", passedOn: false }, groupSession);
    const memberProvenance = stampSteerProvenance({
      messageProvider: "telegram",
      senderIsOwner: false,
      ownerAuthoritySource: "none",
      sessionKey: groupSession,
    });
    expect(memberProvenance.origin).toBe("group");
    expect(
      steerIntoActiveRun("sid-group-owner", "Approve the deploy", {
        source: "user",
        origin: groupTarget,
        inputProvenance: memberProvenance,
      }),
    ).toBe(false);
    release();
  });
});
