import { beforeEach, describe, expect, it, vi } from "vitest";

const resolveSessionEntryByKey = vi.fn();

// Partial: config/config.js is a barrel over a dozen submodules, so a factory
// that lists only loadConfig drops every other export for whichever sibling
// shares this fork -- the unit-fast lane runs --isolate=false. See
// test/wholesale-module-mocks.test.ts.
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => ({ session: { store: "/tmp/sessions.json" } }),
}));
vi.mock("../config/sessions/paths.js", () => ({
  resolveStorePath: (store?: string) => store ?? "/tmp/sessions.json",
}));
vi.mock("../config/sessions/store.js", () => ({
  resolveSessionEntryByKey: (storePath: string, sessionKey: string) =>
    resolveSessionEntryByKey(storePath, sessionKey),
}));

const { __resetRootSessionKeyCacheForTests, resolveRootSessionKey } = await import(
  "./root-session-key.js"
);

const CHAT = "agent:main:chat-a";
const CHILD = "agent:main:subagent:11111111-1111-1111-1111-111111111111";
const GRANDCHILD = "agent:main:subagent:22222222-2222-2222-2222-222222222222";

function stubSpawns(spawnedByByKey: Record<string, string>) {
  resolveSessionEntryByKey.mockImplementation((_storePath: string, sessionKey: string) => {
    const spawnedBy = spawnedByByKey[sessionKey];
    return spawnedBy ? { key: sessionKey, entry: { spawnedBy } } : undefined;
  });
}

beforeEach(() => {
  __resetRootSessionKeyCacheForTests();
  resolveSessionEntryByKey.mockReset();
});

describe("resolveRootSessionKey", () => {
  it("leaves an ordinary chat alone without reading the session store", () => {
    stubSpawns({});
    expect(resolveRootSessionKey(CHAT)).toBe(CHAT);
    expect(resolveSessionEntryByKey).not.toHaveBeenCalled();
  });

  it("resolves a sub-agent to the chat that spawned it", () => {
    stubSpawns({ [CHILD]: CHAT });
    expect(resolveRootSessionKey(CHILD)).toBe(CHAT);
  });

  it("walks nested sub-agents back to the chat", () => {
    stubSpawns({ [GRANDCHILD]: CHILD, [CHILD]: CHAT });
    expect(resolveRootSessionKey(GRANDCHILD)).toBe(CHAT);
  });

  it("caches a resolved ancestry instead of re-reading the store", () => {
    stubSpawns({ [CHILD]: CHAT });
    expect(resolveRootSessionKey(CHILD)).toBe(CHAT);
    const callsAfterFirst = resolveSessionEntryByKey.mock.calls.length;
    expect(resolveRootSessionKey(CHILD)).toBe(CHAT);
    expect(resolveSessionEntryByKey.mock.calls.length).toBe(callsAfterFirst);
  });

  it("treats an unknown parent as its own chat, and retries once the store catches up", () => {
    stubSpawns({});
    // A sub-agent's store entry may not be written when its first call lands.
    expect(resolveRootSessionKey(CHILD)).toBe(CHILD);
    stubSpawns({ [CHILD]: CHAT });
    expect(resolveRootSessionKey(CHILD)).toBe(CHAT);
  });

  it("stops on a spawn cycle rather than walking forever", () => {
    stubSpawns({ [CHILD]: GRANDCHILD, [GRANDCHILD]: CHILD });
    expect(resolveRootSessionKey(CHILD)).toBe(GRANDCHILD);
  });

  it("survives a store that throws", () => {
    resolveSessionEntryByKey.mockImplementation(() => {
      throw new Error("store unavailable");
    });
    expect(resolveRootSessionKey(CHILD)).toBe(CHILD);
  });
});
