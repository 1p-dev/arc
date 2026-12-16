import { afterEach, describe, expect, it } from "vitest";
import { clearArcLiveGlobals, runArcLiveScripts } from "@/components/apps/arc-live.test-helpers";
import { isAtWork, justFinishedOf, nameOf, runStartsOf, workingGroupsOf } from "@/components/org-popup/org-model";
import { readSnapshot } from "@/components/org-popup/org-snapshot";
import type { OrgJournalEntry, OrgSession } from "@/components/org-popup/org-types";
import { ADA, DIVISIONS, ENTRIES, HAWK, LUMI, MAI, MIN, NOW, SESSIONS, WREN, journalEntry, session } from "./org-popup-fixtures";

/**
 * The organisation pop-up (TypeScript, in the UI) and Live arc (plain script,
 * served unbuilt) cannot import one another, so this runs both over the exact
 * same `arc.tree` and `journal.query` gateway responses and checks that they
 * agree on names, who is actively working, and what recently finished.
 */

type Answers = Record<string, unknown>;
const ok = (payload: unknown) => ({ ok: true, payload });

function gateway(sessions: OrgSession[] = SESSIONS, entries: OrgJournalEntry[] = ENTRIES) {
  const answers: Answers = {
    "arc.tree": ok({ ok: true, rootKey: MAI, truncated: false, sessions, divisions: DIVISIONS }),
    "arc.waiting": ok({ ok: true, rootKey: MAI, truncated: false, items: [] }),
    "arc.needs": ok({ ok: true, rootKey: MAI, truncated: false, items: [] }),
    "journal.query": ok({ ok: true, entries, nextCursor: null }),
  };
  return {
    request: async (method: string) =>
      method in answers ? answers[method] : ({ ok: false, error: { message: "no" } } as never),
  };
}

type AppModel = {
  nameOf: (session?: unknown, entry?: unknown, divisionNames?: Map<string, string>) => string;
  divisionNamesOf: (tree: unknown) => Map<string, string>;
  runningOf: (tree: unknown, entries: unknown[]) => Array<{ key: string; name: string; line: string; since: number | null }>;
  doneOf: (tree: unknown, entries: unknown[], limit: number) => Array<{ key: string; title: string; sessionKey: string }>;
  runStartsOf: (entries: unknown[]) => Map<string, number>;
  isAtWork: (session: OrgSession, starts?: Map<string, number>) => boolean;
};

type AppRead = { ok: boolean; tree: { rootKey: string; sessions: OrgSession[]; divisions: typeof DIVISIONS }; entries: OrgJournalEntry[] };

function app() {
  runArcLiveScripts(["dom.js", "model.js", "reads.js"]);
  const w = window as unknown as {
    ArcLiveModel: AppModel;
    ArcLiveReads: { arc: (gw: unknown, chat: string, now: number) => Promise<AppRead> };
  };
  return { model: w.ArcLiveModel, reads: w.ArcLiveReads };
}

afterEach(() => clearArcLiveGlobals());

describe("parity between the organisation pop-up and Live arc", () => {
  it("agrees on chat names, including role labels and untitled chats", () => {
    const { model } = app();
    const tree = { rootKey: MAI, sessions: SESSIONS, divisions: DIVISIONS };
    const divNames = model.divisionNamesOf(tree);
    const cases: OrgSession[] = [
      ...SESSIONS,
      session("agent:ops:lead", { title: null, label: "ops-abcdef012345:lead" }),
      session("agent:coder:subagent:untitled", { title: null, label: "agent:coder:subagent:untitled", description: "Check cursor reads" }),
      session("agent:record-keeper:subagent:x", { agentId: "record-keeper", title: null, label: "agent:record-keeper:subagent:x" }),
    ];
    for (const s of cases) {
      expect(nameOf(s, divNames)).toBe(model.nameOf(s, null, divNames));
    }
  });

  it("agrees on which chats are actively working and their start times, including finished harness sessions", async () => {
    const finishedHarness = session("agent:codex:acp:done", {
      parentKey: LUMI,
      depth: 2,
      agentId: "codex",
      title: "Finished harness",
      role: "worker",
      divisionId: "arc-ui",
      divisionName: "Arc UI",
      state: "running",
      latestEntry: { id: 90, at: NOW - 5 * MIN, kind: "status", status: "completed", taskId: "done", note: "Done." },
    });
    const sessions = [...SESSIONS, finishedHarness];
    const entries = [
      ...ENTRIES,
      journalEntry({ id: 89, at: NOW - 30 * MIN, sessionKey: finishedHarness.key, status: "active", runtime: true }),
    ];
    const gw = gateway(sessions, entries);
    const { model, reads } = app();

    const snap = await readSnapshot(gw.request, MAI, NOW);
    const live = await reads.arc(gw, MAI, NOW);
    expect(snap).not.toBeNull();
    expect(live.ok).toBe(true);

    const popupStarts = runStartsOf(snap!.entries);
    const liveStarts = model.runStartsOf(live.entries);
    for (const s of sessions) {
      expect(isAtWork(s, popupStarts)).toBe(model.isAtWork(s, liveStarts));
    }

    const popupRunningKeys = workingGroupsOf(snap!, NOW)
      .groups.flatMap((g) => g.items)
      .map((item) => item.key)
      .sort();
    const liveRunningKeys = model
      .runningOf(live.tree, live.entries)
      .map((item) => item.key)
      .sort();
    expect(popupRunningKeys).toEqual([ADA, HAWK].sort());
    expect(popupRunningKeys).toEqual(liveRunningKeys);
  });

  it("agrees on the last three completed tasks and milestones", async () => {
    const gw = gateway(SESSIONS, ENTRIES);
    const { model, reads } = app();

    const snap = await readSnapshot(gw.request, MAI, NOW);
    const live = await reads.arc(gw, MAI, NOW);
    const popupDone = justFinishedOf(snap!, 3).map((item) => ({ key: item.key, title: item.title, sessionKey: item.sessionKey }));
    const liveDone = model.doneOf(live.tree, live.entries, 3).map((item) => ({ key: item.key, title: item.title, sessionKey: item.sessionKey }));

    expect(popupDone).toEqual(liveDone);
    expect(popupDone.map((item) => item.sessionKey)).toEqual([ADA, ADA, WREN]);
  });
});
