import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const DISCORD_THREAD_CLOSE_STORE_PATH = path.join(
  os.tmpdir(),
  `player-one-discord-thread-close-sessions-${randomUUID()}.json`,
);

const hoisted = vi.hoisted(() => {
  const listSessionKeysMatching = vi.fn();
  const updateSessionStoreKeys = vi.fn();
  const resolveStorePath = vi.fn();
  return { listSessionKeysMatching, updateSessionStoreKeys, resolveStorePath };
});

vi.mock("player-one/plugin-sdk/config-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/config-runtime")>();
  return {
    ...actual,
    listSessionKeysMatching: hoisted.listSessionKeysMatching,
    updateSessionStoreKeys: hoisted.updateSessionStoreKeys,
    resolveStorePath: hoisted.resolveStorePath,
  };
});

let closeDiscordThreadSessions: typeof import("./thread-session-close.js").closeDiscordThreadSessions;

/**
 * SQL `LIKE` against a key, so the double narrows the way SQLite does.
 *
 * The double could simply hand back every key and let the regex filter -- the
 * regex IS the authority, by design -- but then a broken pattern would pass this
 * suite and fail only on a tenant. `%` is any run of characters, `_` any single
 * one, and `\` escapes either.
 */
function likeMatches(pattern: string, key: string): boolean {
  let regex = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i += 1;
      regex += (pattern[i] ?? "").replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    } else if (ch === "%") {
      regex += ".*";
    } else if (ch === "_") {
      regex += ".";
    } else {
      regex += (ch ?? "").replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    }
  }
  return new RegExp(`^${regex}$`, "i").test(key);
}

function setupStore(store: Record<string, { updatedAt: number }>) {
  hoisted.listSessionKeysMatching.mockImplementation((_storePath: string, patterns: string[]) =>
    Object.keys(store).filter((key) => patterns.some((pattern) => likeMatches(pattern, key))),
  );
  hoisted.updateSessionStoreKeys.mockImplementation(
    async (params: { sessionKeys: readonly string[]; mutate: (s: typeof store) => unknown }) => {
      // The bounded map the real writer hands over: only the requested keys, and
      // the SAME entry objects, so a mutation lands on the caller's fixture.
      const bounded: typeof store = {};
      for (const key of params.sessionKeys) {
        const entry = store[key];
        if (entry) {
          bounded[key] = entry;
        }
      }
      return await params.mutate(bounded);
    },
  );
}

const THREAD_ID = "999";
const OTHER_ID = "111";

const MATCHED_KEY = `agent:main:discord:channel:${THREAD_ID}`;
const UNMATCHED_KEY = `agent:main:discord:channel:${OTHER_ID}`;

describe("closeDiscordThreadSessions", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ closeDiscordThreadSessions } = await import("./thread-session-close.js"));
    hoisted.listSessionKeysMatching.mockClear();
    hoisted.updateSessionStoreKeys.mockClear();
    hoisted.resolveStorePath.mockClear();
    hoisted.resolveStorePath.mockReturnValue(DISCORD_THREAD_CLOSE_STORE_PATH);
  });

  it("resets updatedAt to 0 for sessions whose key contains the threadId", async () => {
    const store = {
      [MATCHED_KEY]: { updatedAt: 1_700_000_000_000 },
      [UNMATCHED_KEY]: { updatedAt: 1_700_000_000_001 },
    };
    setupStore(store);

    const count = await closeDiscordThreadSessions({
      cfg: {},
      accountId: "default",
      threadId: THREAD_ID,
    });

    expect(count).toBe(1);
    expect(store[MATCHED_KEY].updatedAt).toBe(0);
    expect(store[UNMATCHED_KEY].updatedAt).toBe(1_700_000_000_001);
  });

  it("returns 0 and leaves store unchanged when no session matches", async () => {
    const store = {
      [UNMATCHED_KEY]: { updatedAt: 1_700_000_000_001 },
    };
    setupStore(store);

    const count = await closeDiscordThreadSessions({
      cfg: {},
      accountId: "default",
      threadId: THREAD_ID,
    });

    expect(count).toBe(0);
    expect(store[UNMATCHED_KEY].updatedAt).toBe(1_700_000_000_001);
  });

  it("resets all matching sessions when multiple keys contain the threadId", async () => {
    const keyA = `agent:main:discord:channel:${THREAD_ID}`;
    const keyB = `agent:work:discord:channel:${THREAD_ID}`;
    const keyC = `agent:main:discord:channel:${OTHER_ID}`;
    const store = {
      [keyA]: { updatedAt: 1_000 },
      [keyB]: { updatedAt: 2_000 },
      [keyC]: { updatedAt: 3_000 },
    };
    setupStore(store);

    const count = await closeDiscordThreadSessions({
      cfg: {},
      accountId: "default",
      threadId: THREAD_ID,
    });

    expect(count).toBe(2);
    expect(store[keyA].updatedAt).toBe(0);
    expect(store[keyB].updatedAt).toBe(0);
    expect(store[keyC].updatedAt).toBe(3_000);
  });

  it("does not match a key that contains the threadId as a substring of a longer snowflake", async () => {
    const longerSnowflake = `${THREAD_ID}00`;
    const noMatchKey = `agent:main:discord:channel:${longerSnowflake}`;
    const store = {
      [noMatchKey]: { updatedAt: 9_999 },
    };
    setupStore(store);

    const count = await closeDiscordThreadSessions({
      cfg: {},
      accountId: "default",
      threadId: THREAD_ID,
    });

    expect(count).toBe(0);
    expect(store[noMatchKey].updatedAt).toBe(9_999);
  });

  it("matching is case-insensitive for the session key", async () => {
    const uppercaseKey = `agent:main:discord:channel:${THREAD_ID.toUpperCase()}`;
    const store = {
      [uppercaseKey]: { updatedAt: 5_000 },
    };
    setupStore(store);

    const count = await closeDiscordThreadSessions({
      cfg: {},
      accountId: "default",
      threadId: THREAD_ID.toLowerCase(),
    });

    expect(count).toBe(1);
    expect(store[uppercaseKey].updatedAt).toBe(0);
  });

  it("returns 0 immediately when threadId is empty without touching the store", async () => {
    const count = await closeDiscordThreadSessions({
      cfg: {},
      accountId: "default",
      threadId: "   ",
    });

    expect(count).toBe(0);
    expect(hoisted.updateSessionStoreKeys).not.toHaveBeenCalled();
  });

  it("does not recount sessions that were already reset", async () => {
    const store = {
      [MATCHED_KEY]: { updatedAt: 0 },
      [UNMATCHED_KEY]: { updatedAt: 1_700_000_000_001 },
    };
    setupStore(store);

    const count = await closeDiscordThreadSessions({
      cfg: {},
      accountId: "default",
      threadId: THREAD_ID,
    });

    expect(count).toBe(0);
    expect(store[MATCHED_KEY].updatedAt).toBe(0);
    expect(store[UNMATCHED_KEY].updatedAt).toBe(1_700_000_000_001);
  });

  it("resolves the store path using cfg.session.store and accountId", async () => {
    const store = {};
    setupStore(store);

    await closeDiscordThreadSessions({
      cfg: { session: { store: "/custom/path/sessions.json" } },
      accountId: "my-bot",
      threadId: THREAD_ID,
    });

    expect(hoisted.resolveStorePath).toHaveBeenCalledWith("/custom/path/sessions.json", {
      agentId: "my-bot",
    });
  });
});
