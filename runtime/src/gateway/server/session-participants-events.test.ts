import { afterEach, describe, expect, it } from "vitest";
import { emitSessionParticipantsChanged } from "../../sessions/participant-events.js";
import { SESSION_PARTICIPANTS_CHANGED_EVENT, wireSessionParticipantsEvents } from "./session-participants-events.js";

/**
 * A room's participants changed: the pages that have that chat open hear it,
 * and no other connection does.
 */

const ROOM = "agent:general:a2a:0123456789abcdef";
const OTHER = "agent:general:a2a:fedcba9876543210";

let stop: () => void = () => {};

afterEach(() => {
  stop();
});

describe("session.participants.changed", () => {
  it("goes to the chat's own subscribers with the key only, and to nobody for a chat nobody has open", () => {
    const subscribers = new Map<string, ReadonlySet<string>>([[ROOM, new Set(["conn-a", "conn-b"])]]);
    const sent: Array<{ event: string; payload: unknown; connIds: string[] }> = [];
    stop = wireSessionParticipantsEvents({
      subscribersOf: (sessionKey) => subscribers.get(sessionKey) ?? new Set<string>(),
      broadcastToConnIds: (event, payload, connIds) => sent.push({ event, payload, connIds: [...connIds] }),
    });

    emitSessionParticipantsChanged({ sessionKey: ROOM });
    emitSessionParticipantsChanged({ sessionKey: OTHER });

    expect(sent).toEqual([
      { event: SESSION_PARTICIPANTS_CHANGED_EVENT, payload: { sessionKey: ROOM }, connIds: ["conn-a", "conn-b"] },
    ]);
    expect(SESSION_PARTICIPANTS_CHANGED_EVENT).toBe("session.participants.changed");
  });

  it("stops when the gateway closes", () => {
    const sent: unknown[] = [];
    stop = wireSessionParticipantsEvents({
      subscribersOf: () => new Set(["conn-a"]),
      broadcastToConnIds: (event) => sent.push(event),
    });
    stop();
    emitSessionParticipantsChanged({ sessionKey: ROOM });
    expect(sent).toEqual([]);
  });
});
