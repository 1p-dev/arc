import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordCompactionEdge } from "../../agents/compaction-service.js";
import { handleAutoCompactionEnd } from "../../agents/pi-embedded-subscribe.handlers.compaction.js";
import { SessionStore } from "../../config/sessions.js";
import { mergeSessionEntryPreservingLoadState } from "../../config/sessions/merge-load-state.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { forgetHydratedRecord, readAlreadyHave, recordHydrated, skillsWindowHolds } from "./record.runtime.js";

const KEY = "agent:main:aa:hydrated";
const ctx = { agentId: "main", sessionKey: KEY };

describe("the hydration record in the session store", () => {
  let root: string;
  let storePath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "hydrated-record-"));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    const dir = path.join(root, "agents", "main", "sessions");
    fs.mkdirSync(dir, { recursive: true });
    storePath = path.join(dir, "sessions.json");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function seed(entry: Partial<SessionEntry> = {}) {
    await SessionStore.upsert(storePath, KEY, { sessionId: "s1", updatedAt: 1, ...entry } as SessionEntry);
  }

  it("a compaction empties what the session has, and the next record replaces the old one", async () => {
    await seed({ compactionCount: 0, loadedTools: ["web_search"] });
    await recordHydrated(ctx, { skills: { "skill-a": "d1" }, notes: { "notes/x.md": "h1" } }, { storePath });
    expect(SessionStore.get(storePath, KEY)?.hydrated).toEqual({
      compactionCount: 0,
      skills: { "skill-a": "d1" },
      notes: { "notes/x.md": "h1" },
    });

    const before = await readAlreadyHave(ctx, { storePath });
    expect(before.skills).toEqual(new Set(["skill-a"]));
    expect(before.notes).toEqual(new Set(["notes/x.md"]));
    expect(before.tools).toEqual(new Set(["web_search"]));

    // The compaction: the write incrementCompactionCount makes is a point write
    // of the row with a count one higher (auto-reply/reply/session-updates.ts).
    await SessionStore.mutate(
      storePath,
      KEY,
      (existing) => ({ ...existing, compactionCount: 1, updatedAt: 2 }) as SessionEntry,
    );
    expect(SessionStore.get(storePath, KEY)?.compactionCount).toBe(1);
    // Nothing reset the record: it is stale, and the read says so.
    expect(SessionStore.get(storePath, KEY)?.hydrated?.compactionCount).toBe(0);

    const after = await readAlreadyHave(ctx, { storePath });
    expect(after.skills.size).toBe(0);
    expect(after.notes.size).toBe(0);
    // The tools are the store's loadedTools, which a compaction leaves alone.
    expect(after.tools).toEqual(new Set(["web_search"]));

    await recordHydrated(ctx, { skills: { "skill-b": "d2" } }, { storePath });
    expect(SessionStore.get(storePath, KEY)?.hydrated).toEqual({
      compactionCount: 1,
      skills: { "skill-b": "d2" },
      notes: {},
    });
    const now = await readAlreadyHave(ctx, { storePath });
    expect(now.skills).toEqual(new Set(["skill-b"]));
    expect(now.notes.size).toBe(0);
  });

  it("extends the record within one compaction", async () => {
    await seed({ compactionCount: 1 });
    await recordHydrated(ctx, { skills: { "skill-a": "d1" } }, { storePath });
    await recordHydrated(ctx, { skills: { "skill-b": "d2" }, notes: { n: "h" } }, { storePath });
    expect(SessionStore.get(storePath, KEY)?.hydrated).toEqual({
      compactionCount: 1,
      skills: { "skill-a": "d1", "skill-b": "d2" },
      notes: { n: "h" },
    });
  });

  it("writes through the locked partial update and leaves the rest of the row alone", async () => {
    await seed({ compactionCount: 0, loadedSkills: ["pinned"], loadedTools: ["web_search"], model: "m" });
    const update = vi.spyOn(SessionStore, "update");
    await recordHydrated(ctx, { skills: { "skill-a": "d1" } }, { storePath });
    expect(update).toHaveBeenCalledTimes(1);
    const row = SessionStore.get(storePath, KEY);
    expect(row?.hydrated?.skills).toEqual({ "skill-a": "d1" });
    expect(row?.loadedSkills).toEqual(["pinned"]);
    expect(row?.loadedTools).toEqual(["web_search"]);
    expect(row?.model).toBe("m");
  });

  it("a lifecycle write of a run-start snapshot cannot revert a record written mid-run", async () => {
    await seed({ compactionCount: 0, hydrated: { compactionCount: 0, skills: {}, notes: {} } });
    const snapshot = SessionStore.get(storePath, KEY)!;
    await recordHydrated(ctx, { skills: { "skill-a": "d1" } }, { storePath });
    // The run-end write persists the snapshot it captured at run start, through
    // the merge the lifecycle writers use (merge-load-state.ts).
    await SessionStore.mutate(storePath, KEY, (existing) =>
      mergeSessionEntryPreservingLoadState(existing, { ...snapshot, updatedAt: 9 }),
    );
    expect(SessionStore.get(storePath, KEY)?.hydrated?.skills).toEqual({ "skill-a": "d1" });
    expect(SessionStore.get(storePath, KEY)?.updatedAt).toBe(9);
  });

  it("reads a skill that changed since it was inlined as not had", async () => {
    await seed({ compactionCount: 0 });
    await recordHydrated(
      ctx,
      { skills: { same: "d-same", edited: "d-old", gone: "d-gone", broken: "d-b" } },
      { storePath },
    );
    const digests: Record<string, string | undefined> = { same: "d-same", edited: "d-new", gone: undefined };
    const have = await readAlreadyHave(ctx, {
      storePath,
      currentSkillDigest: async (name) => {
        if (name === "broken") {
          throw new Error("unreadable");
        }
        return digests[name];
      },
    });
    // A skill with no digest now, or whose digest could not be read, stays had:
    // nothing says it changed.
    expect(have.skills).toEqual(new Set(["same", "gone", "broken"]));
  });

  it("holds nothing, and writes nothing, for a session without a key or a stored entry", async () => {
    const update = vi.spyOn(SessionStore, "update");
    expect((await readAlreadyHave({ agentId: "main" }, { storePath })).skills.size).toBe(0);
    await recordHydrated({ agentId: "main" }, { skills: { a: "d" } }, { storePath });
    expect(update).not.toHaveBeenCalled();

    await recordHydrated(ctx, { skills: { a: "d" } }, { storePath });
    expect(SessionStore.get(storePath, KEY)).toBeUndefined();
    expect((await readAlreadyHave(ctx, { storePath })).skills.size).toBe(0);
  });

  describe("a compaction that lands inside a run", () => {
    // The compaction count moves only when the run ends
    // (auto-reply/reply/agent-runner.ts), so it cannot end the record for a
    // search later in the same run: the compaction clears it as it lands.
    it("clears the record, so a search later in the run inlines again, and leaves the rest of the row", async () => {
      await seed({ compactionCount: 0, loadedTools: ["web_search"], model: "m" });
      await recordHydrated(ctx, { skills: { "skill-a": "d1" }, notes: { "/notes/x.md:1-40": "h1" } }, { storePath });
      expect((await readAlreadyHave(ctx, { storePath })).skills).toEqual(new Set(["skill-a"]));

      await forgetHydratedRecord(KEY, { storePath });

      const row = SessionStore.get(storePath, KEY);
      expect(row?.hydrated).toEqual({ compactionCount: 1, skills: {}, notes: {} });
      // The count has not moved: the run has not ended.
      expect(row?.compactionCount).toBe(0);
      expect(row?.loadedTools).toEqual(["web_search"]);
      expect(row?.model).toBe("m");
      const after = await readAlreadyHave(ctx, { storePath });
      expect(after.skills.size).toBe(0);
      expect(after.notes.size).toBe(0);
      expect(after.tools).toEqual(new Set(["web_search"]));

      // What the next search in the run inlines is had again from then on.
      await recordHydrated(ctx, { skills: { "skill-a": "d1" } }, { storePath });
      expect((await readAlreadyHave(ctx, { storePath })).skills).toEqual(new Set(["skill-a"]));
    });

    it("survives the run-end write of the snapshot the run started with", async () => {
      await seed({ compactionCount: 0 });
      await recordHydrated(ctx, { skills: { "skill-a": "d1" } }, { storePath });
      const snapshot = SessionStore.get(storePath, KEY)!;
      await forgetHydratedRecord(KEY, { storePath });
      await SessionStore.mutate(storePath, KEY, () => ({ ...snapshot, updatedAt: 9 }));
      expect(SessionStore.get(storePath, KEY)?.hydrated?.skills).toEqual({});
    });

    it.each([
      { label: "a session that had a record", loadedBefore: true },
      { label: "a session that had none", loadedBefore: false },
    ])("keeps what is loaded after it, in $label, once the run has ended", async ({ loadedBefore }) => {
      await seed({ compactionCount: 0 });
      if (loadedBefore) {
        await recordHydrated(ctx, { skills: { old: "d0" } }, { storePath });
      }
      await forgetHydratedRecord(KEY, { storePath });
      await recordHydrated(ctx, { skills: { "skill-a": "d1" } }, { storePath });
      expect((await readAlreadyHave(ctx, { storePath })).skills).toEqual(new Set(["skill-a"]));

      const endRun = async (compactionCount: number) =>
        await SessionStore.mutate(storePath, KEY, (existing) => ({ ...existing, compactionCount }) as SessionEntry);
      await endRun(1);
      expect((await readAlreadyHave(ctx, { storePath })).skills).toEqual(new Set(["skill-a"]));
      // The next compaction ends it, by its edge or by the count alone.
      await endRun(2);
      expect((await readAlreadyHave(ctx, { storePath })).skills.size).toBe(0);
    });

    it("writes nothing for a record already emptied, a session with no stored entry or no key", async () => {
      await seed({ compactionCount: 0, hydrated: { compactionCount: 1, skills: {}, notes: {} } });
      const update = vi.spyOn(SessionStore, "update");
      await forgetHydratedRecord(KEY, { storePath });
      await forgetHydratedRecord("agent:main:aa:absent", { storePath });
      await forgetHydratedRecord(undefined, { storePath });
      expect(update).toHaveBeenCalledTimes(2);
      expect(SessionStore.get(storePath, KEY)?.updatedAt).toBe(1);
      expect(SessionStore.get(storePath, "agent:main:aa:absent")).toBeUndefined();
    });

    it("is cleared by the compaction service's completed edge, and by no other", async () => {
      const update = vi.spyOn(SessionStore, "update").mockResolvedValue(null);
      for (const state of ["requested", "running", "failed", "cancelled", "skipped"] as const) {
        recordCompactionEdge({ sessionKey: KEY, operationId: "op-1", state });
      }
      expect(update).not.toHaveBeenCalled();

      recordCompactionEdge({ sessionKey: KEY, operationId: "op-1", state: "completed" });
      await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      expect(update.mock.calls[0]?.[1]).toBe(KEY);
      const clear = update.mock.calls[0]?.[2];
      const live = { sessionId: "s1", updatedAt: 1, hydrated: { compactionCount: 0, skills: { a: "d" }, notes: {} } };
      expect(await clear?.(live as SessionEntry)).toEqual({ hydrated: { compactionCount: 1, skills: {}, notes: {} } });
    });

    it("is cleared when Pi's own auto-compaction completes, and not when it was aborted", async () => {
      const update = vi.spyOn(SessionStore, "update").mockResolvedValue(null);
      const piContext = () => ({
        params: { agentId: "main", runId: "run-1", sessionKey: KEY, session: { messages: [] } },
        state: { compactionInFlight: true, activeCompactionOperationId: undefined },
        incrementCompactionCount: vi.fn(),
        noteCompactionRetry: vi.fn(),
        resetForCompactionRetry: vi.fn(),
        maybeResolveCompactionWait: vi.fn(),
        getCompactionCount: vi.fn(() => 1),
        hookRunner: { hasHooks: () => false },
        log: { debug: vi.fn(), warn: vi.fn() },
      });

      handleAutoCompactionEnd(piContext() as never, { type: "agent_end", aborted: true, result: {} } as never);
      expect(update).not.toHaveBeenCalled();

      handleAutoCompactionEnd(piContext() as never, { type: "agent_end", result: { summary: "s" } } as never);
      await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      expect(update.mock.calls[0]?.[1]).toBe(KEY);
    });
  });

  it("treats an unreadable store as holding nothing, and a failed write as costing only a repeat", async () => {
    await seed({ compactionCount: 0, loadedTools: ["web_search"] });
    vi.spyOn(SessionStore, "get").mockImplementation(() => {
      throw new Error("store unavailable");
    });
    const have = await readAlreadyHave(ctx, { storePath });
    expect(have.skills.size).toBe(0);
    expect(have.tools.size).toBe(0);

    vi.spyOn(SessionStore, "update").mockRejectedValue(new Error("locked"));
    await expect(recordHydrated(ctx, { skills: { a: "d" } }, { storePath })).resolves.toBeUndefined();
  });

  describe("skillsWindowHolds, the question the prompt and skills_load ask of a row", () => {
    const row = (extra: Partial<SessionEntry> = {}) =>
      ({
        loadedSkills: ["pinned-a", "pinned-b"],
        compactionCount: 1,
        hydrated: { compactionCount: 1, skills: { "pinned-a": "d-a", other: "d-o" }, notes: {} },
        ...extra,
      }) satisfies Partial<SessionEntry>;

    it("answers for the names asked about, and only the ones the record holds this side of the compaction", async () => {
      expect(await skillsWindowHolds(row(), ["pinned-a", "pinned-b"])).toEqual(new Set(["pinned-a"]));
    });

    it("holds nothing once a compaction has moved the count past the record", async () => {
      expect((await skillsWindowHolds(row({ compactionCount: 2 }), ["pinned-a"])).size).toBe(0);
    });

    it("holds nothing of a skill that changed since it was loaded, and reads digests for the names asked only", async () => {
      const read: string[] = [];
      const held = await skillsWindowHolds(row(), ["pinned-a"], {
        currentSkillDigest: async (name) => {
          read.push(name);
          return "d-new";
        },
      });
      expect(held.size).toBe(0);
      expect(read).toEqual(["pinned-a"]);
    });

    it("holds nothing for a row nobody can read, which keeps the skill in the prompt", async () => {
      expect((await skillsWindowHolds(undefined, ["pinned-a"])).size).toBe(0);
      expect((await skillsWindowHolds(row(), [])).size).toBe(0);
    });
  });
});
