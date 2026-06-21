import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mergeSessionEntryPreservingLoadState } from "./merge-load-state.js";
import { SessionStore } from "./session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "./sessions-db.js";
import { upsertSessionStoreEntry } from "./store.js";
import type { SessionEntry } from "./types.js";

describe("mergeSessionEntryPreservingLoadState", () => {
  it("keeps the live loadedTools when a stale snapshot would shrink it", () => {
    const existing = { sessionId: "s1", updatedAt: 2, loadedTools: ["a", "b"] } as SessionEntry;
    const snapshot = { sessionId: "s1", updatedAt: 1, loadedTools: ["a"] } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(existing, snapshot).loadedTools).toEqual([
      "a",
      "b",
    ]);
  });

  it("keeps the live loadedSkills too", () => {
    const existing = { sessionId: "s1", updatedAt: 2, loadedSkills: ["x"] } as SessionEntry;
    const snapshot = { sessionId: "s1", updatedAt: 1, loadedSkills: [] } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(existing, snapshot).loadedSkills).toEqual(["x"]);
  });

  it("lets the snapshot's NON-load fields win (updatedAt, sessionFile, ...)", () => {
    const existing = { sessionId: "s1", updatedAt: 1, loadedTools: ["a"] } as SessionEntry;
    const snapshot = {
      sessionId: "s1",
      updatedAt: 5,
      sessionFile: "f.jsonl",
      loadedTools: [],
    } as SessionEntry;
    const merged = mergeSessionEntryPreservingLoadState(existing, snapshot);
    expect(merged.updatedAt).toBe(5);
    expect(merged.sessionFile).toBe("f.jsonl");
    expect(merged.loadedTools).toEqual(["a"]); // preserved against the snapshot
  });

  it("falls back to the incoming value for a brand-new row (no existing)", () => {
    const snapshot = { sessionId: "s1", updatedAt: 1, loadedTools: ["a"] } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(undefined, snapshot).loadedTools).toEqual(["a"]);
  });

  it("falls back to the incoming value when existing has no loadedTools yet", () => {
    const existing = { sessionId: "s1", updatedAt: 1 } as SessionEntry;
    const snapshot = { sessionId: "s1", updatedAt: 1, loadedTools: ["a"] } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(existing, snapshot).loadedTools).toEqual(["a"]);
  });
});

describe("lost-update regression: a lifecycle write must not revert a mid-run tools_load", () => {
  let root: string;
  let storePath: string;
  const KEY = "agent:main:aa:onboarding";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "merge-load-"));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    const dir = path.join(root, "agents", "main", "sessions");
    fs.mkdirSync(dir, { recursive: true });
    storePath = path.join(dir, "sessions.json");
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("preserves loadedTools written between the lifecycle snapshot and its persist", async () => {
    // Run start: the lifecycle captures a snapshot (nothing loaded yet).
    await SessionStore.upsert(storePath, KEY, {
      sessionId: "onboarding",
      updatedAt: 1,
      loadedTools: [],
    } as SessionEntry);
    const lifecycleSnapshot = SessionStore.get(storePath, KEY)!;

    // Mid-run: the agent's tools_load adds a tool via the locked partial path.
    await SessionStore.update(storePath, KEY, async (e) => ({
      loadedTools: [...(e.loadedTools ?? []), "onboarding_complete"],
      updatedAt: 2,
    }));
    expect(SessionStore.get(storePath, KEY)?.loadedTools).toEqual(["onboarding_complete"]);

    // Run end: the lifecycle persists its (now stale) full snapshot through the helper.
    await SessionStore.mutate(storePath, KEY, (existing) =>
      mergeSessionEntryPreservingLoadState(existing, {
        ...lifecycleSnapshot,
        updatedAt: 3,
      } as SessionEntry),
    );

    // The just-loaded tool must survive, and the lifecycle's own field still lands.
    expect(SessionStore.get(storePath, KEY)?.loadedTools).toEqual(["onboarding_complete"]);
    expect(SessionStore.get(storePath, KEY)?.updatedAt).toBe(3);
  });

  it("a RAW snapshot spread WOULD have reverted it (documents the bug the helper prevents)", async () => {
    await SessionStore.upsert(storePath, KEY, {
      sessionId: "onboarding",
      updatedAt: 1,
      loadedTools: [],
    } as SessionEntry);
    const staleSnapshot = SessionStore.get(storePath, KEY)!;

    await SessionStore.update(storePath, KEY, async () => ({
      loadedTools: ["panel_command"],
      updatedAt: 2,
    }));

    // The old buggy behaviour: spread the stale snapshot raw.
    await SessionStore.mutate(
      storePath,
      KEY,
      (existing) => ({ ...existing, ...staleSnapshot, updatedAt: 3 }) as SessionEntry,
    );

    expect(SessionStore.get(storePath, KEY)?.loadedTools).toEqual([]); // reverted -> the bug
  });

  it("upsert with preserveLoadState keeps a tool loaded between snapshot and persist", async () => {
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { sessionId: "onboarding", updatedAt: 1, loadedTools: [] } as SessionEntry,
    });
    const lifecycleSnapshot = SessionStore.get(storePath, KEY)!;

    // Mid-run tools_load adds a tool via the partial-update path.
    await SessionStore.update(storePath, KEY, async (e) => ({
      loadedTools: [...(e.loadedTools ?? []), "vault_resolve"],
      updatedAt: 2,
    }));

    // A lifecycle upsert (e.g. model switch) persists its stale full snapshot,
    // but opts into preserveLoadState.
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { ...lifecycleSnapshot, model: "gpt-5.5", updatedAt: 3 } as SessionEntry,
      preserveLoadState: true,
    });

    expect(SessionStore.get(storePath, KEY)?.loadedTools).toEqual(["vault_resolve"]); // preserved
    expect(SessionStore.get(storePath, KEY)?.model).toBe("gpt-5.5"); // the lifecycle field still lands
  });

  it("upsert WITHOUT preserveLoadState reverts it (a reset/new-session write still can)", async () => {
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { sessionId: "onboarding", updatedAt: 1, loadedTools: [] } as SessionEntry,
    });
    const stale = SessionStore.get(storePath, KEY)!;
    await SessionStore.update(storePath, KEY, async () => ({
      loadedTools: ["vault_resolve"],
      updatedAt: 2,
    }));

    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { ...stale, updatedAt: 3 } as SessionEntry,
    });

    expect(SessionStore.get(storePath, KEY)?.loadedTools).toEqual([]); // full replace -> reverted
  });
});
