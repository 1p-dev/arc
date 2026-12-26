import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeSessionEntryPreservingLoadState } from "./merge-load-state.js";
import { SessionStore } from "./session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "./sessions-db.js";
import { upsertSessionStoreEntry } from "./store.js";
import { resetSessionConversationAccounting, type SessionEntry } from "./types.js";

describe("mergeSessionEntryPreservingLoadState", () => {
  it("keeps the live loadedTools when a stale snapshot would shrink it", () => {
    const existing = { sessionId: "s1", updatedAt: 2, loadedTools: ["a", "b"] } as SessionEntry;
    const snapshot = { sessionId: "s1", updatedAt: 1, loadedTools: ["a"] } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(existing, snapshot).loadedTools).toEqual(["a", "b"]);
  });

  it("keeps the live harness account pin against a run-start snapshot (the ACP turn's end, commands/agent.ts)", () => {
    const moved = { anthropic: { profileId: "anthropic:d1", at: 4 } };
    const live = { sessionId: "s1", updatedAt: 2, harnessAccounts: moved } as SessionEntry;
    const snapshot = {
      sessionId: "s1",
      updatedAt: 1,
      harnessAccounts: { anthropic: { profileId: "anthropic:d4", at: 2 } },
    } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(live, snapshot).harnessAccounts).toEqual(moved);
    // A pin cleared mid-turn (the account left the pool) is not put back.
    expect(
      mergeSessionEntryPreservingLoadState({ sessionId: "s1", updatedAt: 2 } as SessionEntry, snapshot),
    ).not.toHaveProperty("harnessAccounts");
  });

  it("never puts back a rule's model the chat's first reply already took, and a reset clears it", () => {
    const ignoredRuleModel = { harness: "claude" as const, model: "test/ruled" };
    const live = { sessionId: "s1", updatedAt: 2 } as SessionEntry;
    const snapshot = { sessionId: "s1", updatedAt: 1, ignoredRuleModel } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(live, snapshot)).not.toHaveProperty("ignoredRuleModel");
    expect(mergeSessionEntryPreservingLoadState(snapshot, live).ignoredRuleModel).toEqual(ignoredRuleModel);
    expect(resetSessionConversationAccounting(snapshot).ignoredRuleModel).toBeUndefined();
  });

  it("keeps the live harness account pin when a compaction rotation changes sessionId and a stale snapshot lands", () => {
    const keys = [{ itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" }];
    const pin = { anthropic: { profileId: "anthropic:d4", at: 2 } };
    const afterCompaction = {
      sessionId: "s2",
      updatedAt: 3,
      harnessKeys: keys,
      harnessAccounts: pin,
    } as SessionEntry;
    const stalePreCompaction = {
      sessionId: "s1",
      updatedAt: 2,
    } as SessionEntry;
    const merged = mergeSessionEntryPreservingLoadState(afterCompaction, stalePreCompaction);
    expect(merged.harnessAccounts).toEqual(pin);
    expect(merged.harnessKeys).toEqual(keys);

    // Reverse direction: a stale pre-reset snapshot carrying an old pin must not resurrect it after a reset cleared it.
    const afterReset = {
      sessionId: "s3",
      updatedAt: 4,
      harnessKeys: keys,
    } as SessionEntry;
    const staleWithOldPin = {
      sessionId: "s2",
      updatedAt: 3,
      harnessAccounts: pin,
    } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(afterReset, staleWithOldPin)).not.toHaveProperty("harnessAccounts");
  });

  it("keeps the live loadedSkills too", () => {
    const existing = { sessionId: "s1", updatedAt: 2, loadedSkills: ["x"] } as SessionEntry;
    const snapshot = { sessionId: "s1", updatedAt: 1, loadedSkills: [] } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(existing, snapshot).loadedSkills).toEqual(["x"]);
  });

  it("keeps the live hydration record: a search writes it mid-run, so a stale snapshot never reverts or resurrects it", () => {
    const live = { compactionCount: 1, skills: { "skill-a": "d1" }, notes: {} };
    const stale = {
      sessionId: "s1",
      updatedAt: 1,
      hydrated: { compactionCount: 0, skills: {}, notes: { "notes/x.md": "h0" } },
    } as SessionEntry;
    const written = { sessionId: "s1", updatedAt: 2, hydrated: live } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(written, stale).hydrated).toEqual(live);
    // A row without a record has none to keep: the snapshot's is not put back.
    expect(
      mergeSessionEntryPreservingLoadState({ sessionId: "s1", updatedAt: 2 } as SessionEntry, stale),
    ).not.toHaveProperty("hydrated");
    // A brand-new row takes the incoming one.
    expect(mergeSessionEntryPreservingLoadState(undefined, stale).hydrated).toEqual(stale.hydrated);
  });

  it("keeps the live searchedRepos list: context_search writes it mid-run, so a stale snapshot never reverts or resurrects it", () => {
    const stale = {
      sessionId: "s1",
      updatedAt: 1,
      searchedRepos: ["1p-dev/arc"],
    } as SessionEntry;
    const written = {
      sessionId: "s1",
      updatedAt: 2,
      searchedRepos: ["1p-dev/arc", "1p-dev/sidekick"],
    } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(written, stale).searchedRepos).toEqual([
      "1p-dev/arc",
      "1p-dev/sidekick",
    ]);
    expect(
      mergeSessionEntryPreservingLoadState({ sessionId: "s1", updatedAt: 2 } as SessionEntry, stale),
    ).not.toHaveProperty("searchedRepos");
    expect(mergeSessionEntryPreservingLoadState(undefined, stale).searchedRepos).toEqual(["1p-dev/arc"]);
  });

  it("keeps the live conversation modes when a stale snapshot differs", () => {
    const active = {
      sessionId: "s1",
      updatedAt: 2,
      conversationModes: ["speak-back"],
    } as SessionEntry;
    const inactiveSnapshot = {
      sessionId: "s1",
      updatedAt: 1,
      conversationModes: [],
    } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(active, inactiveSnapshot).conversationModes).toEqual(["speak-back"]);

    const inactive = { ...active, conversationModes: [] };
    const activeSnapshot = { ...inactiveSnapshot, conversationModes: ["speak-back"] };
    expect(mergeSessionEntryPreservingLoadState(inactive, activeSnapshot).conversationModes).toEqual([]);
  });

  it("keeps a live TODO edit when a stale lifecycle snapshot lands", () => {
    const todos = {
      revision: 2,
      updatedAt: 10,
      items: [{ id: "a", text: "Keep me", status: "pending" as const }],
    };
    const existing = { sessionId: "s1", updatedAt: 2, todos } as SessionEntry;
    const snapshot = { sessionId: "s1", updatedAt: 1 } as SessionEntry;
    expect(mergeSessionEntryPreservingLoadState(existing, snapshot).todos).toEqual(todos);
  });

  it("keeps the live named TODO lists, and does not bring back cleared ones", () => {
    const todoLists: SessionEntry["todoLists"] = [
      { name: "Own", hidden: true, revision: 2, updatedAt: 10, items: [{ id: "a", text: "Keep", status: "pending" }] },
    ];
    const bare = { sessionId: "s1", updatedAt: 1 } as SessionEntry;
    const withLists = { ...bare, todoLists };
    expect(mergeSessionEntryPreservingLoadState(withLists, bare).todoLists).toEqual(todoLists);
    expect(mergeSessionEntryPreservingLoadState(bare, withLists)).not.toHaveProperty("todoLists");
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

  it("does NOT resurrect a field the live row has dropped (#650, 2026-08-31)", () => {
    // Flipped: this used to fall back to the incoming value, reading the live
    // row's absence as "no value yet". Nothing that reaches this function
    // originates load state, so a snapshot carrying what the live row lacks is
    // carrying what a clear removed. Absence on an EXISTING row is authority.
    const existing = { sessionId: "s1", updatedAt: 1 } as SessionEntry;
    const snapshot = {
      sessionId: "s1",
      updatedAt: 1,
      loadedTools: ["a"],
      loadedSkills: ["x"],
      conversationModes: ["speak-back"],
      todos: { revision: 1, updatedAt: 1, items: [] },
    } as SessionEntry;
    const merged = mergeSessionEntryPreservingLoadState(existing, snapshot);
    expect(merged).not.toHaveProperty("loadedTools");
    expect(merged).not.toHaveProperty("loadedSkills");
    expect(merged).not.toHaveProperty("conversationModes");
    expect(merged).not.toHaveProperty("todos");
    // Control: the snapshot's non-owned fields still land, so the merge is not
    // simply refusing the write.
    expect(merged.sessionId).toBe("s1");
  });

  it("still takes the incoming load state for a row that does not exist yet", () => {
    const snapshot = {
      sessionId: "s1",
      updatedAt: 1,
      loadedTools: ["a"],
      loadedSkills: ["x"],
    } as SessionEntry;
    const merged = mergeSessionEntryPreservingLoadState(undefined, snapshot);
    expect(merged.loadedTools).toEqual(["a"]);
    expect(merged.loadedSkills).toEqual(["x"]);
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

  it("a RAW snapshot spread via mutate is now AUTO-PRESERVED at the chokepoint (round-5, 2026-06-23)", async () => {
    // Round-4 put auto-preserve in upsertSessionStoreEntry, but the live
    // clobber came through mutateSessionStoreEntry (SessionStore.mutate),
    // bypassing it. Round-5 moved the auto-preserve down to
    // persistResolvedSessionEntry -- the true chokepoint that EVERY write
    // path funnels through -- gated by allowLoadStateShrink. A raw stale
    // snapshot spread via mutate does NOT declare intent to change load
    // state, so the chokepoint rescues it.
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

    // The previously-buggy pattern: spread the stale snapshot raw via mutate.
    await SessionStore.mutate(
      storePath,
      KEY,
      (existing) => ({ ...existing, ...staleSnapshot, updatedAt: 3 }) as SessionEntry,
    );

    // Auto-preserved: the just-loaded tool survives, the snapshot's other
    // field (updatedAt) still lands.
    expect(SessionStore.get(storePath, KEY)?.loadedTools).toEqual(["panel_command"]);
    expect(SessionStore.get(storePath, KEY)?.updatedAt).toBe(3);
  });

  it("the partial-update path (tools_load unload) is STILL allowed to shrink", async () => {
    // updateSessionStoreEntry is how tools_load / skills_load remove a tool
    // mid-run. That shrink is INTENTIONAL and must not be auto-reverted --
    // it opts into allowLoadStateShrink at the chokepoint.
    await SessionStore.upsert(storePath, KEY, {
      sessionId: "onboarding",
      updatedAt: 1,
      loadedTools: ["web_search", "web_fetch"],
    } as SessionEntry);

    // tools_load unloads web_fetch via a partial patch.
    await SessionStore.update(storePath, KEY, async () => ({
      loadedTools: ["web_search"],
      updatedAt: 2,
    }));

    expect(SessionStore.get(storePath, KEY)?.loadedTools).toEqual(["web_search"]); // shrink honoured
  });

  it("preserves a mid-run TODO edit against a raw stale snapshot", async () => {
    await SessionStore.upsert(storePath, KEY, {
      sessionId: "onboarding",
      updatedAt: 1,
    } as SessionEntry);
    const stale = SessionStore.get(storePath, KEY)!;
    const todos = {
      revision: 1,
      updatedAt: 2,
      items: [{ id: "a", text: "Persist", status: "in_progress" as const }],
    };
    await SessionStore.update(storePath, KEY, async () => ({ todos, updatedAt: 2 }));

    await SessionStore.mutate(storePath, KEY, (existing) => ({ ...existing, ...stale, updatedAt: 3 }) as SessionEntry);

    expect(SessionStore.get(storePath, KEY)?.todos).toEqual(todos);
    expect(SessionStore.get(storePath, KEY)?.updatedAt).toBe(3);
  });

  it("a raw stale snapshot puts back neither older named TODO lists nor cleared ones", async () => {
    const list = (revision: number, hidden: boolean): SessionEntry["todoLists"] => [
      { name: "Own", hidden, revision, updatedAt: revision, items: [] },
    ];
    const writeBack = (stale: SessionEntry, updatedAt: number) =>
      SessionStore.mutate(storePath, KEY, (existing) => ({ ...existing, ...stale, updatedAt }) as SessionEntry);
    await SessionStore.upsert(storePath, KEY, {
      sessionId: "onboarding",
      updatedAt: 1,
      todoLists: list(1, false),
    } as SessionEntry);
    const stale = SessionStore.get(storePath, KEY)!;

    await SessionStore.update(storePath, KEY, async () => ({ todoLists: list(2, true) }));
    await writeBack(stale, 3);
    expect(SessionStore.get(storePath, KEY)?.todoLists).toEqual(list(2, true));

    await SessionStore.update(storePath, KEY, async () => ({ todoLists: undefined }));
    await writeBack(stale, 4);
    expect(SessionStore.get(storePath, KEY)?.todoLists).toBeUndefined();
    expect(SessionStore.get(storePath, KEY)?.updatedAt).toBe(4);
  });

  it("keeps the team a manager founds during its own turn, against its run-end snapshot either way", async () => {
    // arc: the manager's first `teammate` start into a new team records it
    // mid-run (`sessions/arc-team-store.ts`); the run then ends with the
    // snapshot it took at its start.
    await SessionStore.upsert(storePath, KEY, { sessionId: "lead", updatedAt: 1, arcTeam: "team-top" } as SessionEntry);
    const stale = SessionStore.get(storePath, KEY)!;
    await SessionStore.update(storePath, KEY, async () => ({ arcTeamsLed: ["team-ui"], updatedAt: 2 }));

    await SessionStore.mutate(storePath, KEY, (existing) =>
      mergeSessionEntryPreservingLoadState(existing, { ...stale, updatedAt: 3 } as SessionEntry),
    );
    expect(SessionStore.get(storePath, KEY)?.arcTeamsLed).toEqual(["team-ui"]);

    // A writer that puts the whole snapshot back in place of the row: the chokepoint keeps the live team.
    await SessionStore.mutate(storePath, KEY, () => ({ ...stale, updatedAt: 4 }) as SessionEntry);
    expect(SessionStore.get(storePath, KEY)).toMatchObject({ arcTeamsLed: ["team-ui"], updatedAt: 4 });
  });

  it("keeps the keys a harness was started with against a run-end snapshot taken before they were written", async () => {
    // `teammate` start writes them in the spawn (`sessions/harness-keys-store.ts`), before the harness's first turn.
    const keys = [{ itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" }];
    await SessionStore.upsert(storePath, KEY, { sessionId: "harness", updatedAt: 1 } as SessionEntry);
    const stale = SessionStore.get(storePath, KEY)!;
    await SessionStore.update(storePath, KEY, async () => ({ harnessKeys: keys, updatedAt: 2 }));

    await SessionStore.mutate(storePath, KEY, (existing) =>
      mergeSessionEntryPreservingLoadState(existing, { ...stale, updatedAt: 3 } as SessionEntry),
    );
    expect(SessionStore.get(storePath, KEY)?.harnessKeys).toEqual(keys);

    // A writer that puts the whole snapshot back in place of the row: the chokepoint keeps them.
    await SessionStore.mutate(storePath, KEY, () => ({ ...stale, updatedAt: 4 }) as SessionEntry);
    expect(SessionStore.get(storePath, KEY)).toMatchObject({ harnessKeys: keys, updatedAt: 4 });
  });

  it("keeps a harness session's account pin against a snapshot taken before the pool wrote or cleared it", async () => {
    // The harness pool writes it while the session runs (`gateway/harness-pool/session-pin.ts`), through the partial
    // update; a full-value write from an older snapshot must neither drop it, revert it nor put a cleared one back.
    const pin = { anthropic: { profileId: "anthropic:d4", at: 2 } };
    await SessionStore.upsert(storePath, KEY, { sessionId: "harness", updatedAt: 1 } as SessionEntry);
    const before = SessionStore.get(storePath, KEY)!;
    await SessionStore.update(storePath, KEY, async () => ({ harnessAccounts: pin, updatedAt: 2 }));
    await SessionStore.mutate(storePath, KEY, () => ({ ...before, updatedAt: 3 }) as SessionEntry);
    expect(SessionStore.get(storePath, KEY)).toMatchObject({ harnessAccounts: pin, updatedAt: 3 });

    const pinned = SessionStore.get(storePath, KEY)!;
    const moved = { anthropic: { profileId: "anthropic:d1", at: 4 } };
    await SessionStore.update(storePath, KEY, async () => ({ harnessAccounts: moved, updatedAt: 4 }));
    await SessionStore.mutate(storePath, KEY, () => ({ ...pinned, updatedAt: 5 }) as SessionEntry);
    expect(SessionStore.get(storePath, KEY)?.harnessAccounts).toEqual(moved);

    const current = SessionStore.get(storePath, KEY)!;
    await SessionStore.update(storePath, KEY, async () => ({ harnessAccounts: undefined, updatedAt: 6 }));
    await SessionStore.mutate(storePath, KEY, () => ({ ...current, updatedAt: 7 }) as SessionEntry);
    expect(SessionStore.get(storePath, KEY)?.harnessAccounts).toBeUndefined();
  });

  it("keeps live postCompactionHold across stale snapshots and clears it on explicit reset", async () => {
    const hold = { operationId: "op-1", armedAt: 100, pinIds: ["text:11111111"], checkTurns: 0 };
    await SessionStore.upsert(storePath, KEY, { sessionId: "s1", updatedAt: 1 } as SessionEntry);
    const before = SessionStore.get(storePath, KEY)!;
    await SessionStore.update(storePath, KEY, async () => ({ postCompactionHold: hold, updatedAt: 2 }));
    await SessionStore.mutate(storePath, KEY, () => ({ ...before, updatedAt: 3 }) as SessionEntry);
    expect(SessionStore.get(storePath, KEY)?.postCompactionHold).toEqual(hold);

    const armedSnapshot = SessionStore.get(storePath, KEY)!;
    await SessionStore.update(storePath, KEY, async () => ({ postCompactionHold: undefined, updatedAt: 4 }));
    await SessionStore.mutate(storePath, KEY, () => ({ ...armedSnapshot, updatedAt: 5 }) as SessionEntry);
    expect(SessionStore.get(storePath, KEY)?.postCompactionHold).toBeUndefined();

    await SessionStore.update(storePath, KEY, async () => ({ postCompactionHold: hold, updatedAt: 6 }));
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: {
        ...resetSessionConversationAccounting(SessionStore.get(storePath, KEY)!),
        sessionId: "s2",
        updatedAt: 7,
      },
      preserveLoadState: false,
    });
    expect(SessionStore.get(storePath, KEY)?.postCompactionHold).toBeUndefined();
  });

  it("keeps the live harness account pin when a compaction rotates sessionId and a stale full snapshot lands", async () => {
    const keys = [{ itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" }];
    const pin = { anthropic: { profileId: "anthropic:d4", at: 2 } };
    await SessionStore.upsert(storePath, KEY, {
      sessionId: "s1",
      updatedAt: 1,
      harnessKeys: keys,
    } as SessionEntry);
    const preCompactionSnapshot = SessionStore.get(storePath, KEY)!;

    // Compaction rotates sessionId mid-conversation, and the harness pool pins an account.
    await SessionStore.update(storePath, KEY, async () => ({
      sessionId: "s2",
      compactionCount: 1,
      harnessAccounts: pin,
      updatedAt: 2,
    }));

    // A stale full-value write carrying the old sessionId (without preserveLoadState: false) must keep the live pin.
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { ...preCompactionSnapshot, updatedAt: 3 },
    });
    const afterStaleUpsert = SessionStore.get(storePath, KEY);
    expect(afterStaleUpsert?.harnessAccounts).toEqual(pin);
    expect(afterStaleUpsert?.harnessKeys).toEqual(keys);

    // Same across SessionStore.mutate with a stale snapshot carrying an older pin.
    await SessionStore.mutate(storePath, KEY, () => ({
      ...preCompactionSnapshot,
      harnessAccounts: { anthropic: { profileId: "anthropic:d1", at: 1 } },
      updatedAt: 4,
    }));
    const afterStaleMutate = SessionStore.get(storePath, KEY);
    expect(afterStaleMutate?.harnessAccounts).toEqual(pin);
    expect(afterStaleMutate?.harnessKeys).toEqual(keys);
  });

  it("drops harnessAccounts silently on an explicit reset full write (preserveLoadState: false) while keeping harnessKeys", async () => {
    const keys = [{ itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" }];
    const pin = { anthropic: { profileId: "anthropic:d4", at: 2 } };
    await SessionStore.upsert(storePath, KEY, {
      sessionId: "s1",
      updatedAt: 1,
      harnessKeys: keys,
      harnessAccounts: pin,
    } as SessionEntry);
    const prevEntry = SessionStore.get(storePath, KEY)!;

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await upsertSessionStoreEntry({
        storePath,
        sessionKey: KEY,
        entry: {
          ...resetSessionConversationAccounting(prevEntry),
          sessionId: "s2",
          updatedAt: 2,
        },
        preserveLoadState: false,
      });
      const afterReset = SessionStore.get(storePath, KEY);
      expect(afterReset?.sessionId).toBe("s2");
      expect(afterReset?.harnessAccounts).toBeUndefined();
      expect(afterReset?.harnessKeys).toEqual(keys);
      expect(warnSpy).not.toHaveBeenCalled();

      // An old run-end snapshot from s1 carrying the old pin must not resurrect it after the reset.
      await upsertSessionStoreEntry({
        storePath,
        sessionKey: KEY,
        entry: { ...prevEntry, updatedAt: 3 },
      });
      expect(SessionStore.get(storePath, KEY)?.harnessAccounts).toBeUndefined();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("keeps the operator's withdrawal of an arc's go-ahead, and their approval, against the arc chat's run-end snapshot", async () => {
    // `arc.approve` writes the top chat's row while that chat may be mid-run (`sessions/arc-approval.ts`).
    await SessionStore.upsert(storePath, KEY, { sessionId: "top", updatedAt: 1, arcApprovedAt: 5 } as SessionEntry);
    const approvedSnapshot = SessionStore.get(storePath, KEY)!;
    await SessionStore.update(storePath, KEY, async () => ({ arcApprovedAt: undefined, updatedAt: 2 }));
    await SessionStore.mutate(storePath, KEY, () => ({ ...approvedSnapshot, updatedAt: 3 }) as SessionEntry);
    expect(SessionStore.get(storePath, KEY)?.arcApprovedAt).toBeUndefined();

    const withdrawnSnapshot = SessionStore.get(storePath, KEY)!;
    await SessionStore.update(storePath, KEY, async () => ({ arcApprovedAt: 9, updatedAt: 4 }));
    await SessionStore.mutate(storePath, KEY, () => ({ ...withdrawnSnapshot, updatedAt: 5 }) as SessionEntry);
    expect(SessionStore.get(storePath, KEY)).toMatchObject({ arcApprovedAt: 9, updatedAt: 5 });
  });

  // A move rewrites a session's place mid-run, through the partial update
  // (teammate action=move). The run's end writes back the snapshot it took at
  // its start, which still holds the old place.
  it("keeps a move's new place against the run-end snapshot taken before it", async () => {
    const before = {
      sessionId: "worker",
      updatedAt: 1,
      spawnedBy: "agent:main:subagent:old-manager",
      reportsTo: "agent:main:subagent:old-manager",
      arcTeam: "div-old1",
      role: "worker",
      spawnDepth: 2,
      rootSessionKey: "agent:main:main",
    } as SessionEntry;
    await SessionStore.upsert(storePath, KEY, before);
    const stale = SessionStore.get(storePath, KEY)!;
    const moved = {
      reportsTo: "agent:main:subagent:new-manager",
      arcTeam: "div-new2",
      role: "specialist",
      spawnDepth: 3,
      rootSessionKey: "agent:main:main",
    };
    await SessionStore.update(storePath, KEY, async () => ({ ...moved, updatedAt: 2 }));

    // The lifecycle merge, as the reply and agent paths call it.
    await SessionStore.mutate(storePath, KEY, (existing) =>
      mergeSessionEntryPreservingLoadState(existing, { ...stale, updatedAt: 3 } as SessionEntry),
    );
    expect(SessionStore.get(storePath, KEY)).toMatchObject({ ...moved, updatedAt: 3 });

    // A writer that puts the whole snapshot back: the chokepoint keeps the place.
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { ...stale, updatedAt: 4 } as SessionEntry,
      preserveLoadState: true,
    });
    expect(SessionStore.get(storePath, KEY)).toMatchObject({ ...moved, spawnedBy: before.spawnedBy, updatedAt: 4 });
  });

  it("does not let a stale active snapshot re-enable a disabled conversation mode", async () => {
    await SessionStore.upsert(storePath, KEY, {
      sessionId: "onboarding",
      updatedAt: 1,
      conversationModes: ["speak-back"],
    } as SessionEntry);
    const staleActive = SessionStore.get(storePath, KEY)!;

    await SessionStore.update(storePath, KEY, async () => ({
      conversationModes: [],
      updatedAt: 2,
    }));

    await SessionStore.mutate(
      storePath,
      KEY,
      (existing) => ({ ...existing, ...staleActive, updatedAt: 3 }) as SessionEntry,
    );

    expect(SessionStore.get(storePath, KEY)?.conversationModes).toEqual([]);
    expect(SessionStore.get(storePath, KEY)?.updatedAt).toBe(3);
  });

  it("allows an intentional partial update to clear TODOs on conversation reset", async () => {
    await SessionStore.upsert(storePath, KEY, {
      sessionId: "onboarding",
      updatedAt: 1,
      todos: {
        revision: 1,
        updatedAt: 1,
        items: [{ id: "a", text: "Old conversation", status: "pending" }],
      },
    } as SessionEntry);

    await SessionStore.update(storePath, KEY, async () => ({ todos: undefined }));

    expect(SessionStore.get(storePath, KEY)?.todos).toBeUndefined();
  });

  it("a stale snapshot does not put back what an intentional clear removed (#650)", async () => {
    // The other half of the lost update. The clear lands through the
    // partial-update path, then the run that started before it persists the
    // copy it captured: before the fix that write resurrected the cleared
    // names, with no clobber-guard warn, because nothing looked dropped.
    await SessionStore.upsert(storePath, KEY, {
      sessionId: "onboarding",
      updatedAt: 1,
      loadedSkills: ["old-project-skill"],
      loadedTools: ["oc_cron"],
    } as SessionEntry);
    const runStartSnapshot = SessionStore.get(storePath, KEY)!;

    // A project change clears the loaded skills through the sanctioned path.
    await SessionStore.update(storePath, KEY, async () => ({
      loadedSkills: undefined,
      updatedAt: 2,
    }));
    expect(SessionStore.get(storePath, KEY)?.loadedSkills).toBeUndefined();

    // Run end: the lifecycle persists its now-stale working copy.
    await SessionStore.mutate(storePath, KEY, (existing) =>
      mergeSessionEntryPreservingLoadState(existing, {
        ...runStartSnapshot,
        updatedAt: 3,
      } as SessionEntry),
    );

    expect(SessionStore.get(storePath, KEY)?.loadedSkills).toBeUndefined();
    // Control on the same fixture: loadedTools was never cleared, so the live
    // row still has it and the guard preserves it exactly as before.
    expect(SessionStore.get(storePath, KEY)?.loadedTools).toEqual(["oc_cron"]);
    expect(SessionStore.get(storePath, KEY)?.updatedAt).toBe(3);
  });

  it("a stale snapshot does not put back TODOs cleared on conversation reset (#650)", async () => {
    await SessionStore.upsert(storePath, KEY, {
      sessionId: "onboarding",
      updatedAt: 1,
      todos: {
        revision: 1,
        updatedAt: 1,
        items: [{ id: "a", text: "Old conversation", status: "pending" }],
      },
    } as SessionEntry);
    const stale = SessionStore.get(storePath, KEY)!;

    await SessionStore.update(storePath, KEY, async () => ({ todos: undefined }));

    await SessionStore.mutate(storePath, KEY, (existing) =>
      mergeSessionEntryPreservingLoadState(existing, { ...stale, updatedAt: 3 } as SessionEntry),
    );

    expect(SessionStore.get(storePath, KEY)?.todos).toBeUndefined();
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

  describe("the hydration record through the chokepoint's guard", () => {
    // A search extends `hydrated` mid-run through the partial update; a
    // lifecycle upsert then persists its run-start snapshot. Before the guard
    // compared the record, only a record the row lacked and the snapshot had
    // ran the merge, so either case below wrote the stale value as-is.
    const record = (skills: string[]) => ({
      compactionCount: 0,
      skills: Object.fromEntries(skills.map((name) => [name, `d-${name}`])),
      notes: {},
    });

    it("keeps the stored record when the snapshot carries none", async () => {
      await upsertSessionStoreEntry({
        storePath,
        sessionKey: KEY,
        entry: { sessionId: "s1", updatedAt: 1 } as SessionEntry,
      });
      const snapshot = SessionStore.get(storePath, KEY)!;
      await SessionStore.update(storePath, KEY, async () => ({ hydrated: record(["skill-a"]), updatedAt: 2 }));

      await upsertSessionStoreEntry({
        storePath,
        sessionKey: KEY,
        entry: { ...snapshot, model: "gpt-5.5", updatedAt: 3 } as SessionEntry,
        preserveLoadState: true,
      });

      expect(SessionStore.get(storePath, KEY)?.hydrated).toEqual(record(["skill-a"]));
      expect(SessionStore.get(storePath, KEY)?.model).toBe("gpt-5.5");
    });

    it("does not revert a stored record to the smaller one the snapshot carries", async () => {
      await upsertSessionStoreEntry({
        storePath,
        sessionKey: KEY,
        entry: { sessionId: "s1", updatedAt: 1 } as SessionEntry,
      });
      await SessionStore.update(storePath, KEY, async () => ({ hydrated: record(["skill-a"]), updatedAt: 2 }));
      const snapshot = SessionStore.get(storePath, KEY)!;
      await SessionStore.update(storePath, KEY, async () => ({
        hydrated: record(["skill-a", "skill-b"]),
        updatedAt: 3,
      }));

      await upsertSessionStoreEntry({
        storePath,
        sessionKey: KEY,
        entry: { ...snapshot, updatedAt: 4 } as SessionEntry,
        preserveLoadState: true,
      });

      expect(SessionStore.get(storePath, KEY)?.hydrated).toEqual(record(["skill-a", "skill-b"]));
      expect(SessionStore.get(storePath, KEY)?.updatedAt).toBe(4);
    });

    it("preserves searchedRepos written mid-run without clobber-guard noise when a stale snapshot lands", async () => {
      await upsertSessionStoreEntry({
        storePath,
        sessionKey: KEY,
        entry: { sessionId: "s1", updatedAt: 1 } as SessionEntry,
      });
      const snapshot = SessionStore.get(storePath, KEY)!;
      await SessionStore.update(storePath, KEY, async () => ({
        searchedRepos: ["1p-dev/arc"],
        updatedAt: 2,
      }));

      await upsertSessionStoreEntry({
        storePath,
        sessionKey: KEY,
        entry: { ...snapshot, updatedAt: 3 } as SessionEntry,
      });

      expect(SessionStore.get(storePath, KEY)?.searchedRepos).toEqual(["1p-dev/arc"]);
      expect(SessionStore.get(storePath, KEY)?.updatedAt).toBe(3);
    });
  });

  it("upsert WITHOUT preserveLoadState now AUTO-PRESERVES (round-4 default flip, 2026-06-23)", async () => {
    // The clobber-guard catches a snapshot writer that forgot to pass
    // `preserveLoadState: true`. Round-1 / round-2 / round-3 chased
    // individual writers and missed at least one each round (the live
    // task_log latency repro on 2026-06-22 was the trigger). Round-4
    // flipped the chokepoint default so a missing `preserveLoadState` is
    // treated as a forgotten flag: the load state is auto-merged AND a
    // clobber-guard warn fires so the audit-then-fix loop can still
    // tighten the contract over time.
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
      // preserveLoadState intentionally omitted -- the auto-preserve safety
      // net should rescue the mid-run tools_load from a stale-snapshot writer.
    });

    expect(SessionStore.get(storePath, KEY)?.loadedTools).toEqual(["vault_resolve"]); // auto-preserved
    expect(SessionStore.get(storePath, KEY)?.updatedAt).toBe(3); // non-load fields still land
  });

  it("upsert with EXPLICIT preserveLoadState: false reverts (reset writers opt out)", async () => {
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
      preserveLoadState: false, // explicit reset (e.g. agent-runner failure-recovery)
    });

    expect(SessionStore.get(storePath, KEY)?.loadedTools).toEqual([]); // explicit clear honoured
  });

  it("preserves live pairedWith against a stale run-start snapshot", async () => {
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { sessionId: "paired-1", updatedAt: 1 } as SessionEntry,
    });
    const stale = SessionStore.get(storePath, KEY)!;
    const pair = { sessionKey: "agent:arc-coder:acp:author-1", pairedBy: "agent:arc-manager:subagent:lead-1" };
    await SessionStore.update(storePath, KEY, async () => ({ pairedWith: pair, updatedAt: 2 }));

    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { ...stale, updatedAt: 3 } as SessionEntry,
      preserveLoadState: true,
    });

    expect(SessionStore.get(storePath, KEY)?.pairedWith).toEqual(pair);
  });

  it("preserves live poolId and poolAssignedBy against a stale run-start snapshot, including explicit clears", async () => {
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { sessionId: "pool-1", updatedAt: 1 } as SessionEntry,
    });
    const stale = SessionStore.get(storePath, KEY)!;

    await SessionStore.update(storePath, KEY, async () => ({
      poolId: "studio",
      poolAssignedBy: "inherited",
      poolInheritedFromOperator: true,
      updatedAt: 2,
    }));

    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { ...stale, updatedAt: 3 } as SessionEntry,
      preserveLoadState: true,
    });

    expect(SessionStore.get(storePath, KEY)?.poolId).toBe("studio");
    expect(SessionStore.get(storePath, KEY)?.poolAssignedBy).toBe("inherited");
    expect(SessionStore.get(storePath, KEY)?.poolInheritedFromOperator).toBe(true);

    // A stale snapshot carrying the old pool must not resurrect it or its operator-inherited flag after an explicit clear.
    const staleWithPool = SessionStore.get(storePath, KEY)!;
    await SessionStore.update(storePath, KEY, async () => ({
      poolId: undefined,
      poolAssignedBy: undefined,
      poolInheritedFromOperator: undefined,
      updatedAt: 4,
    }));

    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { ...staleWithPool, updatedAt: 5 } as SessionEntry,
      preserveLoadState: true,
    });

    expect(SessionStore.get(storePath, KEY)?.poolId).toBeUndefined();
    expect(SessionStore.get(storePath, KEY)?.poolAssignedBy).toBeUndefined();
    expect(SessionStore.get(storePath, KEY)?.poolInheritedFromOperator).toBeUndefined();
  });

  it("preserves live sessionTarget against stale run-start snapshots and does not resurrect after reset", async () => {
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { sessionId: "target-1", updatedAt: 1 } as SessionEntry,
    });
    const stale = SessionStore.get(storePath, KEY)!;
    const sessionTarget = {
      version: 1 as const,
      sessionKey: KEY,
      agentId: "main",
      kind: "native" as const,
      harness: "arc" as const,
      recordedAt: 100,
    };

    const harnessChosenBy = { by: "rule" as const, ruleId: "r-1" };
    await SessionStore.update(storePath, KEY, async () => ({ sessionTarget, harnessChosenBy, updatedAt: 2 }));

    // Stale lifecycle snapshot must not drop sessionTarget.
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { ...stale, updatedAt: 3 } as SessionEntry,
      preserveLoadState: true,
    });
    expect(SessionStore.get(storePath, KEY)?.sessionTarget).toEqual(sessionTarget);
    expect(SessionStore.get(storePath, KEY)?.harnessChosenBy).toEqual(harnessChosenBy);

    // Explicit reset clearing sessionTarget must not be resurrected by an older snapshot carrying it.
    const snapshotWithTarget = SessionStore.get(storePath, KEY)!;
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { sessionId: "target-2", updatedAt: 4 } as SessionEntry,
      preserveLoadState: false,
    });
    expect(SessionStore.get(storePath, KEY)?.sessionTarget).toBeUndefined();

    await upsertSessionStoreEntry({
      storePath,
      sessionKey: KEY,
      entry: { ...snapshotWithTarget, updatedAt: 5 } as SessionEntry,
      preserveLoadState: true,
    });
    expect(SessionStore.get(storePath, KEY)?.sessionTarget).toBeUndefined();
  });
});
