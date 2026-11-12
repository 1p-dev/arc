/**
 * The holder checks tell a definite no from a read that could not answer,
 * because only a definite no may end a seat key for good.
 */

import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { seatAgentStatus, SessionStoreUnavailableError, sessionStillExists } from "./holder.js";

describe("whether the holder's session still exists", () => {
  it("is yes for an entry the lookup found, without asking the strict reader", () => {
    const strict = vi.fn(() => ({ state: "missing" as const }));
    expect(sessionStillExists({ sessionId: "s" }, strict)).toBe(true);
    expect(strict).not.toHaveBeenCalled();
  });

  it("is no only when the strict reader says the row is missing", () => {
    expect(sessionStillExists(undefined, () => ({ state: "missing" }))).toBe(false);
    expect(sessionStillExists(undefined, () => ({ state: "found" }))).toBe(true);
    expect(sessionStillExists(undefined, () => ({ state: "corrupt" }))).toBe(true);
  });

  it("throws, never answers no, when the store cannot be read (busy, locked, not yet open)", () => {
    expect(() => sessionStillExists(undefined, () => ({ state: "unavailable" }))).toThrow(SessionStoreUnavailableError);
    expect(() =>
      sessionStillExists(undefined, () => {
        throw new Error("SQLITE_BUSY");
      }),
    ).toThrow("SQLITE_BUSY");
  });
});

describe("what the seat's agent is here", () => {
  const local = () => "local" as const;

  it("is main's principal on a config with no agent list (the bootstrap main)", () => {
    expect(seatAgentStatus({}, "main", local)).toBe("local");
  });

  it("is main's principal when an agent list leaves main out: main cannot be deleted", () => {
    const cfg = { agents: { list: [{ id: "worker" }] } } as PlayerOneConfig;
    expect(seatAgentStatus(cfg, "main", local)).toBe("local");
    expect(seatAgentStatus(cfg, "main", () => "sandboxed")).toBe("sandboxed");
    expect(seatAgentStatus(cfg, "worker", local)).toBe("local");
  });

  it("is unregistered for any other id no registration names, whatever its principal would read", () => {
    const cfg = { agents: { list: [{ id: "worker" }] } } as PlayerOneConfig;
    expect(seatAgentStatus(cfg, "deleted-helper", local)).toBe("unregistered");
  });
});
