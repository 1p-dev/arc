import { beforeEach, describe, expect, it, vi } from "vitest";
import { CURRENT_PLAYER_ONE_SESSION_VERSION, type SessionEntry } from "../config/sessions/types.js";

// A legacy chat (no Player One session version on its entry) is stamped with the
// current version where it is read: the entry in hand at once, and the store
// once, off the caller's path, through the locked point update. The stored
// entry is stamped only while it is the same generation and still unversioned.

const state = vi.hoisted(() => ({
  stored: {} as Record<string, SessionEntry>,
  writes: 0,
  calls: 0,
  /** Holds the store's locked update back, to put another write in front of it. */
  gate: Promise.resolve(),
}));

vi.mock("../config/sessions/store.runtime.js", () => ({
  mutateSessionStoreEntry: async (params: {
    sessionKey: string;
    mutate: (entry: SessionEntry | undefined) => SessionEntry | undefined;
  }) => {
    state.calls += 1;
    await state.gate;
    const next = params.mutate(state.stored[params.sessionKey]);
    if (next) {
      state.writes += 1;
      state.stored[params.sessionKey] = next;
    }
    return state.stored[params.sessionKey] ?? null;
  },
}));

const { hasPlayerOneSessionVersion, upgradeLegacySessionVersion } = await import("./legacy-session-version.js");
const { settleOffPathEntryWrites } = await import("./off-path-entry-writes.js");

const STORE = "/tmp/legacy-session-version/sessions.json";

function legacy(sessionId = "session-legacy"): SessionEntry {
  return { sessionId, updatedAt: 1 } as SessionEntry;
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

beforeEach(() => {
  state.stored = {};
  state.writes = 0;
  state.calls = 0;
  state.gate = Promise.resolve();
});

describe("upgrading a legacy chat to the current Player One session version", () => {
  it("stamps the entry in hand at once and the stored entry once", async () => {
    const key = "agent:main:aa:legacy";
    state.stored[key] = legacy();
    const entry = structuredClone(state.stored[key]);

    expect(upgradeLegacySessionVersion({ entry, storePath: STORE, sessionKey: key })).toBe(true);
    expect(entry.playerOneSessionVersion).toBe(CURRENT_PLAYER_ONE_SESSION_VERSION);

    await vi.waitFor(() => expect(state.stored[key].playerOneSessionVersion).toBe(CURRENT_PLAYER_ONE_SESSION_VERSION));
    expect(state.writes).toBe(1);
    expect(state.stored[key].sessionId).toBe("session-legacy");
  });

  it("leaves a versioned chat as it is, with no store call", async () => {
    const key = "agent:main:aa:current";
    const entry = { ...legacy(), playerOneSessionVersion: 1 } as SessionEntry;
    state.stored[key] = structuredClone(entry);

    expect(upgradeLegacySessionVersion({ entry, storePath: STORE, sessionKey: key })).toBe(false);
    await settle();
    expect(state.calls).toBe(0);
    expect(entry.playerOneSessionVersion).toBe(1);
  });

  it("persists once when a chat is opened several times at once", async () => {
    const key = "agent:main:aa:concurrent";
    state.stored[key] = legacy();
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const opened = [0, 1, 2, 3].map(() => structuredClone(state.stored[key]));
    for (const entry of opened) {
      expect(upgradeLegacySessionVersion({ entry, storePath: STORE, sessionKey: key })).toBe(true);
      expect(entry.playerOneSessionVersion).toBe(CURRENT_PLAYER_ONE_SESSION_VERSION);
    }
    release();

    await vi.waitFor(() => expect(state.stored[key].playerOneSessionVersion).toBe(CURRENT_PLAYER_ONE_SESSION_VERSION));
    await settle();
    expect(state.calls).toBe(1);
    expect(state.writes).toBe(1);

    // Opened again once the write landed: the stored entry is versioned, so no second write.
    const reopened = structuredClone(state.stored[key]);
    expect(upgradeLegacySessionVersion({ entry: reopened, storePath: STORE, sessionKey: key })).toBe(false);
    await settle();
    expect(state.writes).toBe(1);
  });

  it("finds nothing to do when another writer stamped the chat first", async () => {
    const key = "agent:main:aa:raced";
    state.stored[key] = legacy();
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entry = structuredClone(state.stored[key]);
    upgradeLegacySessionVersion({ entry, storePath: STORE, sessionKey: key });
    // A turn's own write (auto-reply/reply/session.ts) stamps it before the point update runs.
    state.stored[key] = { ...state.stored[key], playerOneSessionVersion: 1, updatedAt: 2 } as SessionEntry;
    release();

    await settle();
    expect(state.writes).toBe(0);
    expect(state.stored[key].updatedAt).toBe(2);
  });

  it("leaves a new generation alone when the chat was reset in between", async () => {
    const key = "agent:main:aa:reset";
    state.stored[key] = legacy("session-old");
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    upgradeLegacySessionVersion({ entry: structuredClone(state.stored[key]), storePath: STORE, sessionKey: key });
    state.stored[key] = legacy("session-new");
    release();

    await settle();
    expect(state.writes).toBe(0);
    expect(state.stored[key].playerOneSessionVersion).toBeUndefined();
  });

  it("leaves a store write that code removing the store can wait for", async () => {
    // The gateway chat test removed its history fixture while this write was
    // still to come, and the write's store lock failed the removal with
    // ENOTEMPTY (v4.0.1 tag battery).
    const key = "agent:main:aa:owned";
    state.stored[key] = legacy();
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    upgradeLegacySessionVersion({ entry: structuredClone(state.stored[key]), storePath: STORE, sessionKey: key });

    let settled = false;
    const settling = settleOffPathEntryWrites().then(() => {
      settled = true;
    });
    await settle();
    expect(settled).toBe(false);
    release();
    await settling;
    // Nothing is left to land once the wait is over.
    expect(state.writes).toBe(1);
    expect(state.stored[key].playerOneSessionVersion).toBe(CURRENT_PLAYER_ONE_SESSION_VERSION);
  });

  it("does not create an entry the store no longer holds", async () => {
    const key = "agent:main:aa:deleted";
    upgradeLegacySessionVersion({ entry: legacy(), storePath: STORE, sessionKey: key });
    await settle();
    expect(state.writes).toBe(0);
    expect(state.stored[key]).toBeUndefined();
  });

  it("stamps only in memory without a store to write to, and ignores an entry with no session", async () => {
    const entry = legacy();
    expect(upgradeLegacySessionVersion({ entry })).toBe(true);
    expect(entry.playerOneSessionVersion).toBe(CURRENT_PLAYER_ONE_SESSION_VERSION);
    expect(upgradeLegacySessionVersion({ entry: undefined, storePath: STORE, sessionKey: "k" })).toBe(false);
    const idle = { updatedAt: 1 } as SessionEntry;
    expect(upgradeLegacySessionVersion({ entry: idle, storePath: STORE, sessionKey: "k" })).toBe(false);
    expect(idle.playerOneSessionVersion).toBeUndefined();
    await settle();
    expect(state.calls).toBe(0);
  });

  it("treats a malformed version as absent", () => {
    expect(hasPlayerOneSessionVersion({ playerOneSessionVersion: 1 })).toBe(true);
    expect(hasPlayerOneSessionVersion({})).toBe(false);
    expect(hasPlayerOneSessionVersion(undefined)).toBe(false);
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(hasPlayerOneSessionVersion({ playerOneSessionVersion: bad })).toBe(false);
    }
  });
});
