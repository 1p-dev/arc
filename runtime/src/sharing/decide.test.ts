import { describe, expect, it } from "vitest";
import { classifyShareUpdate, decideExpiry, nextPushAt, shareStateAt } from "./decide.js";
import { SHARE_ASK_LOCAL_EXPIRY_MS, SHARE_PUSH_BACKOFF_BASE_MS, SHARE_PUSH_BACKOFF_MAX_MS } from "./types.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_000_000_000_000;

const CURRENT = {
  expiresAt: NOW + 10 * DAY,
  name: "Agreement",
  showPresence: true,
  documents: [
    { filename: "a.md", state: "on" as const },
    { filename: "b.md", state: "off" as const },
  ],
};

describe("a share's state at an instant", () => {
  it("reads a live share past its expiry as expired before the sweep", () => {
    expect(shareStateAt({ state: "active", expiresAt: NOW - 1 }, NOW)).toBe("expired");
    expect(shareStateAt({ state: "active", expiresAt: NOW + 1 }, NOW)).toBe("active");
    expect(shareStateAt({ state: "active", expiresAt: null }, NOW)).toBe("active");
    expect(shareStateAt({ state: "ended", expiresAt: NOW - 1 }, NOW)).toBe("ended");
  });
});

describe("one classifier says whether an update widens", () => {
  it.each([
    ["turning a document on", { documents: [{ filename: "b.md", state: "on" as const }] }, "widening"],
    ["adding a tab", { addTabs: [{ tabId: "t" }] }, "widening"],
    ["extending the expiry", { expiresInDays: 30 }, "widening"],
    ["clearing the expiry", { expiresInDays: null }, "widening"],
    ["renaming", { name: "Board pack" }, "widening"],
    ["presence on when it is already on", { showPresence: true }, "none"],
    ["turning a document off", { documents: [{ filename: "a.md", state: "off" as const }] }, "narrowing"],
    ["bringing the expiry forward", { expiresInDays: 1 }, "narrowing"],
    ["turning presence off", { showPresence: false }, "narrowing"],
    ["an agent-kind arm until fold classifies it", { agent: { maxTurns: 1 } }, "widening"],
    ["a mixed patch", { expiresInDays: 1, documents: [{ filename: "b.md", state: "on" as const }] }, "widening"],
    ["an unknown document", { documents: [{ filename: "zzz.md", state: "on" as const }] }, "none"],
  ] as const)("%s is %s", (_label, patch, expected) => {
    expect(classifyShareUpdate(CURRENT, patch, NOW)).toBe(expected);
  });

  it("turning presence on is widening when it was off", () => {
    expect(classifyShareUpdate({ ...CURRENT, showPresence: false }, { showPresence: true }, NOW)).toBe("widening");
  });
});

describe("owed pushes back off", () => {
  it("starts at ten minutes, doubles, and caps at one a day", () => {
    expect(nextPushAt(0, NOW)).toBe(NOW + SHARE_PUSH_BACKOFF_BASE_MS);
    expect(nextPushAt(1, NOW)).toBe(NOW + 2 * SHARE_PUSH_BACKOFF_BASE_MS);
    expect(nextPushAt(50, NOW)).toBe(NOW + SHARE_PUSH_BACKOFF_MAX_MS);
  });
});

describe("the expiry sweep's decision", () => {
  it("expires owned and held shares past their expiry and asks left unanswered past the window", () => {
    const decision = decideExpiry(
      [
        { localId: "owned", role: "owner", state: "active", expiresAt: NOW - 1, createdAt: 0 },
        { localId: "held", role: "member", state: "active", expiresAt: NOW - 1, createdAt: 0 },
        { localId: "fresh", role: "owner", state: "active", expiresAt: NOW + 1, createdAt: 0 },
        {
          localId: "old-ask",
          role: "member",
          state: "asked",
          expiresAt: null,
          createdAt: NOW - SHARE_ASK_LOCAL_EXPIRY_MS,
        },
        { localId: "new-ask", role: "member", state: "asked", expiresAt: null, createdAt: NOW - 1 },
        { localId: "ended", role: "owner", state: "ended", expiresAt: NOW - 1, createdAt: 0 },
      ],
      NOW,
    );
    expect(decision).toEqual({ expireOwned: ["owned"], expireMember: ["held"], expireAsked: ["old-ask"] });
  });

  it("decides nothing on a clock that is not a number", () => {
    expect(
      decideExpiry([{ localId: "x", role: "owner", state: "active", expiresAt: 0, createdAt: 0 }], Number.NaN),
    ).toEqual({ expireOwned: [], expireMember: [], expireAsked: [] });
  });
});
