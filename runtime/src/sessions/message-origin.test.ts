import { describe, expect, it } from "vitest";
import {
  moreOutsideOrigin,
  originToRecord,
  resolveEntryOrigin,
  resolveTurnOrigin,
  type MessageEntryFacts,
  type MessageOrigin,
  type TurnOriginFacts,
  turnIsInside,
  turnProvenanceStamp,
} from "./message-origin.js";

// Every message carries one origin, set where it enters and never rewritten
// by a later hop (private-repo/1p/plans/session-compaction-strategies/
// decisions/2026-nov/07-agents.md). A turn's origin is the stamp of the
// message that started it, and both the inside-turn rule and the device
// denial read it.

const OPERATOR_DOOR: MessageEntryFacts = { senderIsOwner: true, ownerAuthoritySource: "connection" };

function turn(over: Partial<TurnOriginFacts>): TurnOriginFacts {
  return { fromAnotherSession: false, systemEntry: false, entry: {}, ...over };
}

describe("a message's origin, where it enters", () => {
  it.each<[string, MessageEntryFacts, MessageOrigin]>([
    ["the operator, by their own door", OPERATOR_DOOR, "operator"],
    ["a session stamp's owner", { senderIsOwner: true, ownerAuthoritySource: "session-stamp" }, "operator"],
    ["a channel sender who is not the owner", { senderIsOwner: false, externalChannel: true }, "contact"],
    ["a phone caller who is not the operator", { senderIsOwner: false, telephonyTurn: true }, "phone"],
    ["a scheduled job", { trigger: "cron", senderIsOwner: true }, "cron"],
    ["an app on the API", { ...OPERATOR_DOOR, provenanceKind: "external_user", httpApi: true }, "api"],
    ["a client that is not the owner", { senderIsOwner: false }, "api"],
    ["the owner flag with no resolver behind it", { senderIsOwner: true }, "api"],
    ["another instance", { provenanceKind: "remote_peer", senderIsOwner: false }, "remote"],
    [
      "the operator's own harness under a live owner switch",
      { provenanceKind: "remote_peer", senderIsOwner: true, ownerAuthoritySource: "delegated" },
      "operator",
    ],
  ])("%s", (_case, facts, origin) => {
    expect(resolveEntryOrigin(facts)).toBe(origin);
  });
});

describe("a turn's origin", () => {
  it("is the stamp a message from another session carries, never recomputed from where it lands", () => {
    expect(
      resolveTurnOrigin(turn({ messageOrigin: "contact", fromAnotherSession: true, entry: OPERATOR_DOOR })),
    ).toEqual({ origin: "contact", passedOn: true });
  });

  it("is outside for a message from another session that carries none", () => {
    expect(resolveTurnOrigin(turn({ fromAnotherSession: true, entry: OPERATOR_DOOR }))).toEqual({ passedOn: true });
  });

  it("stays inside down an operator's chain", () => {
    expect(
      resolveTurnOrigin(turn({ sessionOrigin: "operator", messageOrigin: "operator", fromAnotherSession: true })),
    ).toEqual({ origin: "operator", passedOn: true });
  });

  it("keeps a session an outside turn started outside, whoever's message starts its later turns", () => {
    for (const messageOrigin of ["operator", "cron", undefined] as const) {
      expect(resolveTurnOrigin(turn({ sessionOrigin: "contact", messageOrigin, fromAnotherSession: true }))).toEqual({
        origin: "contact",
        passedOn: true,
      });
    }
    expect(resolveTurnOrigin(turn({ sessionOrigin: "remote", systemEntry: true }))).toEqual({
      origin: "remote",
      passedOn: true,
    });
  });

  it("keeps a job an outside turn created outside, whoever runs it", () => {
    expect(
      resolveTurnOrigin(
        turn({ sessionOrigin: "operator", jobOrigin: "hook", messageOrigin: "operator", fromAnotherSession: true }),
      ),
    ).toEqual({ origin: "hook", passedOn: true });
  });

  it("gives the runtime's own entry the session's origin, else its door's", () => {
    expect(resolveTurnOrigin(turn({ sessionOrigin: "operator", systemEntry: true }))).toEqual({
      origin: "operator",
      passedOn: false,
    });
    // The door's origin is marked as the door's (T-inside-rule): pins and tools read it as before, the inside rule
    // (`turnIsInside`) refuses it.
    expect(resolveTurnOrigin(turn({ systemEntry: true, entry: { senderIsOwner: false } }))).toEqual({
      origin: "operator",
      passedOn: false,
      doorDefault: true,
    });
    expect(
      resolveTurnOrigin(turn({ systemEntry: true, entry: { senderIsOwner: false, externalChannel: true } })),
    ).toEqual({ origin: "contact", passedOn: false, doorDefault: true });
  });

  it("gives the runtime's own entry with no stamp the session's last turn's origin, and a scheduled one none", () => {
    expect(
      resolveTurnOrigin(turn({ systemEntry: true, lastTurnOrigin: "contact", sessionOrigin: "operator" })),
    ).toEqual({ origin: "contact", passedOn: false });
    expect(resolveTurnOrigin(turn({ systemEntry: true, scheduledEntry: true, lastTurnOrigin: "operator" }))).toEqual({
      passedOn: true,
    });
    expect(resolveTurnOrigin(turn({ systemEntry: true, messageOrigin: "hook", lastTurnOrigin: "operator" }))).toEqual({
      origin: "hook",
      passedOn: false,
    });
  });

  it("is outside when the session or job record cannot be read", () => {
    expect(resolveTurnOrigin(turn({ unreadable: true, messageOrigin: "operator", entry: OPERATOR_DOOR }))).toEqual({
      passedOn: true,
    });
  });

  it("chooses the more outside of two origins", () => {
    expect(moreOutsideOrigin("operator", "contact")).toBe("contact");
    expect(moreOutsideOrigin("hook", "operator")).toBe("hook");
    expect(moreOutsideOrigin("api", "remote")).toBe("remote");
    expect(moreOutsideOrigin("contact", undefined)).toBeUndefined();
    expect(moreOutsideOrigin("cron", "hook")).toBe("cron");
  });

  it("records nothing for a turn with no origin, and the origin of any other", () => {
    expect(originToRecord({ passedOn: true })).toBeUndefined();
    expect(originToRecord({ origin: "operator", passedOn: false })).toBe("operator");
  });
});

describe("an unknown turn never becomes inside one hop on", () => {
  const marked = [
    { origin: "operator", passedOn: false, doorDefault: true },
    { origin: "operator", passedOn: false, unreadable: true },
  ] as const;

  for (const turn of marked) {
    const mark = "doorDefault" in turn ? "doorDefault" : "unreadable";
    it(`a ${mark} operator turn stamps and records no origin, so the next turn is outside`, () => {
      expect(turnIsInside(turn)).toBe(false);
      expect(turnProvenanceStamp(turn).origin).toBeUndefined();
      expect(originToRecord(turn)).toBeUndefined();
      const next = resolveTurnOrigin({
        messageOrigin: turnProvenanceStamp(turn).origin,
        fromAnotherSession: true,
        systemEntry: false,
        entry: { provenanceKind: "inter_session" },
      });
      expect(turnIsInside(next)).toBe(false);
    });
  }

  it("an outside origin with a mark is kept, and an unmarked operator turn passes the operator's on", () => {
    expect(turnProvenanceStamp({ origin: "contact", passedOn: false, doorDefault: true }).origin).toBe("contact");
    expect(turnProvenanceStamp({ origin: "cron", passedOn: false, sessionRefused: true }).origin).toBeUndefined();
    expect(turnProvenanceStamp({ origin: "cron", passedOn: false, unreadable: true }).origin).toBeUndefined();
    expect(turnProvenanceStamp({ origin: "cron", passedOn: false, doorDefault: true }).origin).toBeUndefined();
    expect(
      turnProvenanceStamp({ origin: "cron", passedOn: false, unverifiedReason: "no-turn-start" }).origin,
    ).toBeUndefined();
    expect(turnProvenanceStamp({ origin: "cron", passedOn: false }).origin).toBe("cron");
    expect(turnProvenanceStamp({ origin: "operator", passedOn: false }).origin).toBe("operator");
    expect(originToRecord({ origin: "operator", passedOn: false })).toBe("operator");
  });
});
