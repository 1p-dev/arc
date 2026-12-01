import { describe, expect, it } from "vitest";
import { fallbackHeadline, rowHeadline } from "@/components/org-popup/org-headline";
import { MAX_CHILDREN, ROOTS, flattenOpen, foldChildren, foldLabel, initiallyOpen, initiallyUnfolded, type FlatRow } from "@/components/org-popup/org-tree";
import { buildTree, needsOf, nameOf, recentFromTree, searchSnapshot, standingOf, stateOf, summaryLine, waitingKeysOf, waitingOnOthersOf } from "@/components/org-popup/org-model";
import type { OrgSession, OrgUrgency, OrgWaitingItem } from "@/components/org-popup/org-types";
import { ADA, ARCM, CROWD, CROWD_ORDER, MAI, NOW, SESSIONS, UIM, helper, need, range, session, snapshot, waiting } from "./org-popup-fixtures";

/** A row's key: a chat's session key, or a group row's own. */
const keysOf = (rows: readonly FlatRow[]) => rows.map((row) => (row.kind === "chat" ? row.node.key : row.key));

describe("the org pop-up's model", () => {
  it("never shows a machine key as a name", () => {
    expect(nameOf(session("agent:main:chat:x", { label: "agent:main:chat:x" }))).toBe("main chat");
    expect(nameOf(session("x", { title: "Ada", label: "agent:x" }))).toBe("Ada");
    expect(nameOf(session("x", { label: "agent:x", description: "agent:x", firstLine: "agent:x", agentId: "coder" }))).toBe("coder chat");
  });

  it("names a chat with no title by its label, else its description, else its first line, else its agent's chat, never Unnamed chat", () => {
    const untitled = session("agent:record-keeper:subagent:rk", { agentId: "record-keeper", label: null });
    expect(nameOf({ ...untitled, label: "ui-records", description: "Keeps records", firstLine: "Write it up" })).toBe("ui-records");
    expect(nameOf({ ...untitled, description: "Keeps the arc's records.", firstLine: "Write it up" })).toBe("Keeps the arc's records.");
    expect(nameOf({ ...untitled, description: "  ", firstLine: "Write up the login decision" })).toBe("Write up the login decision");
    expect(nameOf(untitled)).toBe("record-keeper chat");
    // The tree, the recent list and an asker in the tree all read the same name.
    const snap = snapshot({ sessions: [untitled], needs: [need({ sessionKey: untitled.key, label: "ignored" })] });
    expect(buildTree(snap.sessions)[0].name).toBe("record-keeper chat");
    expect(recentFromTree(snap.sessions, 4)[0].title).toBe("record-keeper chat");
    expect(needsOf(snap)[0].who).toBe("record-keeper chat");
  });

  it("reads a session's state: running, failed, waiting on its latest entry, else idle", () => {
    expect(stateOf(session("a", { state: "running" }))).toBe("running");
    expect(stateOf(session("a", { state: "running", halted: true }))).toBe("idle");
    expect(stateOf(session("a", { state: "timeout" }))).toBe("failed");
    const entry = { id: 1, at: 1, kind: "status", status: "blocked", taskId: null, note: "x" };
    expect(stateOf(session("a", { state: "done", latestEntry: entry }))).toBe("waiting");
  });

  it("nests the tree by parent and rolls up the worst state below a row", () => {
    const [root] = buildTree(SESSIONS);
    expect(root.key).toBe(MAI);
    expect(root.children.map((child) => child.key)).toEqual([ARCM]);
    expect(root.below).toBe(3);
    expect(root.worstBelow).toBe("failed");
    expect(root.children[0].children[0].key).toBe(UIM);
  });

  it("draws a loop once and still gives every session a row", () => {
    const loop = [session("a", { parentKey: "b" }), session("b", { parentKey: "a" })];
    const keys = (nodes: ReturnType<typeof buildTree>): string[] => nodes.flatMap((n) => [n.key, ...keys(n.children)]);
    expect(keys(buildTree(loop)).sort()).toEqual(["a", "b"]);
  });

  it("a session whose parent is not in the read is a root", () => {
    expect(buildTree([session("x", { parentKey: "gone" })]).map((n) => n.key)).toEqual(["x"]);
  });

  it("draws a card from an arc.needs item: the short line, the whole question when it was cut, the context, the choices and the times", () => {
    const item = need({ question: "Merge #178 into main? Hawk checked it on afl and 41 files pass.", options: ["Merge", "Hold"], deadline: NOW + 60_000 });
    const [card] = needsOf(snapshot({ needs: [item] }));
    expect(card).toEqual({
      id: "req-1",
      sessionKey: ARCM,
      who: "Arc manager",
      division: "Management",
      headline: "Merge #178 into main?",
      note: "Merge #178 into main? Hawk checked it on afl and 41 files pass.",
      context: "I recommend Merge: the tests pass on afl. With no answer by 22:00 I hold the release.",
      urgency: "normal",
      reason: null,
      options: ["Merge", "Hold"],
      recommendation: null,
      explainRequestedAt: null,
      since: NOW - 4 * 60_000,
      deadline: NOW + 60_000,
    });
  });

  it("a question that fits its short line has no separate note, and a long one keeps all its words in the note", () => {
    expect(needsOf(snapshot({ needs: [need({ question: "  Merge   #178 into main?  " })] }))[0]).toMatchObject({ headline: "Merge #178 into main?", note: "" });
    const long = `${"Should we ship the compaction change to every tenant tonight ".repeat(3)}or wait?`;
    const [card] = needsOf(snapshot({ needs: [need({ question: long })] }));
    expect(card.headline.length).toBeLessThanOrEqual(60);
    expect(card.note).toBe(long);
  });

  it("needs come only from arc.needs: a waiting journal entry with options, a manager and major urgency is not one any more", () => {
    const entry = { ...waiting({ id: 7, taskId: "T-7", urgency: "major", sessionKey: UIM, headline: "Waits on Sam: merge #178" }), options: ["Merge", "Hold"], recommendation: "Merge", default: "Hold" };
    const snap = snapshot({ needs: [], waiting: [entry] });
    expect(needsOf(snap)).toEqual([]);
    expect(waitingOnOthersOf(snap).map((row) => row.headline)).toEqual(["Waits on Sam: merge #178"]);
    expect(searchSnapshot(snap, "merge").needs).toEqual([]);
  });

  it("names the asking chat from the tree when it is there, else by the item's own label, and never by a machine key", () => {
    expect(needsOf(snapshot({ needs: [need({ sessionKey: UIM })] }))[0].who).toBe("UI manager");
    expect(needsOf(snapshot({ needs: [need({ sessionKey: "agent:gone:chat:x", label: "Records" })] }))[0].who).toBe("Records");
    expect(needsOf(snapshot({ needs: [need({ sessionKey: "agent:gone:chat:x", label: "agent:gone:chat:x" })] }))[0].who).toBe("Unnamed chat");
    expect(needsOf(snapshot({ needs: [need({ sessionKey: "agent:gone:chat:x", label: null })] }))[0].who).toBe("Unnamed chat");
  });

  it("names a waiting entry from a chat the tree does not hold by its label, never by a machine key", () => {
    const gone = (label: string | null) => waiting({ sessionKey: "agent:gone:chat:x", label });
    const who = (label: string | null) => waitingOnOthersOf(snapshot({ waiting: [gone(label)] }))[0].who;
    expect(who("Records")).toBe("Records");
    expect(who("agent:gone:chat:x")).toBe("Unnamed chat");
    expect(who(null)).toBe("Unnamed chat");
  });

  it("takes the division from the item, else from the asking chat in the tree", () => {
    expect(needsOf(snapshot({ needs: [need({ divisionName: null, sessionKey: UIM })] }))[0].division).toBe("Arc UI");
    expect(needsOf(snapshot({ needs: [need({ divisionName: null, sessionKey: "agent:gone:chat:x" })] }))[0].division).toBeNull();
  });

  it("lists the questions oldest first, with the request's id as the stable id, and a question from a chat outside the read still shows", () => {
    const needs = needsOf(
      snapshot({ needs: [need({ id: "req-2", since: 20 }), need({ id: "req-1", since: 10 }), need({ id: "req-3", since: 15, sessionKey: "agent:gone:chat:x" })] }),
    );
    expect(needs.map((n) => n.id)).toEqual(["req-1", "req-3", "req-2"]);
  });

  it("a blank context is no context", () => {
    expect(needsOf(snapshot({ needs: [need({ context: "   " })] }))[0].context).toBeNull();
    expect(needsOf(snapshot({ needs: [need({ context: null })] }))[0].context).toBeNull();
  });

  const places = (entries: OrgWaitingItem[], sessions = SESSIONS) => waitingOnOthersOf(snapshot({ sessions, waiting: entries })).map((r) => r.id.split("|")[1]);

  it("every waiting journal entry is listed under Waiting on others, whoever wrote it, however urgent, whatever it carries", () => {
    const urgencies: OrgUrgency[] = ["routine", "notable", "major", "emergency"];
    const entries = [
      ...urgencies.map((urgency) => waiting({ taskId: `T-${urgency}`, urgency })),
      waiting({ taskId: "T-manager", sessionKey: UIM, urgency: "major" }),
      waiting({ taskId: "T-worker", sessionKey: ADA }),
      waiting({ taskId: "T-main", sessionKey: MAI }),
      waiting({ taskId: "T-unknown", sessionKey: "agent:gone:chat:x" }),
      { ...waiting({ taskId: "T-asks", urgency: "major" }), options: ["Merge", "Hold"], recommendation: "Merge", default: "Hold" },
    ];
    expect(places(entries).sort()).toEqual(
      ["T-asks", "T-emergency", "T-main", "T-major", "T-manager", "T-notable", "T-routine", "T-unknown", "T-worker"].sort(),
    );
  });

  it("an entry with no task id is left out: nobody can close it", () => {
    expect(places([waiting({ taskId: null }), waiting({ taskId: "" }), waiting({ taskId: "  " }), waiting({ taskId: "T-ok" })])).toEqual(["T-ok"]);
  });

  it("an entry from an ended session is left out: a killed, timed-out or halted session writes no more", () => {
    const as = (over: Partial<OrgSession>) => SESSIONS.map((s) => (s.key === UIM ? { ...s, ...over } : s));
    const entries = [waiting({ taskId: "T-n", sessionKey: UIM })];
    for (const ended of [{ state: "killed" }, { state: "timeout" }, { halted: true }]) expect(places(entries, as(ended))).toEqual([]);
    // A session between turns (done) or after a failed run can still be woken, so what it notes stays.
    for (const alive of [{ state: "done" }, { state: "failed" }, { state: "running" }, { state: null }]) expect(places(entries, as(alive))).toEqual(["T-n"]);
  });

  it("an ended session's question still shows: the inbox, not the journal, says whether it waits", () => {
    const sessions = SESSIONS.map((s) => (s.key === UIM ? { ...s, state: "killed" } : s));
    expect(needsOf(snapshot({ sessions, needs: [need({ sessionKey: UIM })] }))).toHaveLength(1);
  });

  it("the others are listed apart, newest first", () => {
    const entries = [
      waiting({ id: 1, taskId: "T-old", since: 10, headline: "Frank away from 01:50", urgency: "notable" }),
      waiting({ id: 3, taskId: "T-new", since: 20, status: "blocked", sessionKey: ADA, label: "ada", headline: undefined, note: "Lint failed. Needs the runner." }),
    ];
    const others = waitingOnOthersOf(snapshot({ waiting: entries }));
    expect(others.map((row) => row.id)).toEqual([`${ADA}|T-new`, `${ARCM}|T-old`]);
    expect(others[0]).toMatchObject({ who: "Ada", headline: "Lint failed.", block: true, sessionKey: ADA });
    expect(others[1]).toMatchObject({ who: "Arc manager", division: "Management", headline: "Frank away from 01:50", urgency: "notable", block: false });
  });

  it("the footer counts what the lists show: running and failed chats, the questions, and the others waiting", () => {
    const counts = (needs: number, others: number, more = { needsMore: false, othersMore: false }) => ({ needs, others, ...more });
    expect(summaryLine(SESSIONS, counts(0, 0))).toBe("2 running · 1 failed");
    expect(summaryLine(SESSIONS, counts(1, 0))).toBe("2 running · 1 needs you · 1 failed");
    expect(summaryLine(SESSIONS, counts(2, 50))).toBe("2 running · 2 need you · 50 waiting · 1 failed");
    expect(summaryLine(SESSIONS, counts(0, 200, { needsMore: false, othersMore: true }))).toBe("2 running · 200+ waiting · 1 failed");
    expect(summaryLine(SESSIONS, counts(200, 0, { needsMore: true, othersMore: false }))).toBe("2 running · 200+ need you · 1 failed");
    // A chat whose latest entry waits is a waiting row in the tree, but the footer's waiting count is the list's.
    const waits = [session("w", { state: "done", latestEntry: { id: 1, at: 1, kind: "status", status: "waiting", taskId: null, note: "n" } })];
    expect(summaryLine(waits, counts(0, 0))).toBe("");
  });

  it("makes the recent list from the tree, the running chat first, and says its role and division", () => {
    const sessions = [
      session("old", { lastActiveAt: "2026-11-23T10:00:00Z" }),
      session("new", { lastActiveAt: "2026-11-23T20:00:00Z", state: "running", role: "manager", divisionName: "Arc UI" }),
    ];
    const recent = recentFromTree(sessions, 4);
    expect(recent.map((r) => r.key)).toEqual(["new", "old"]);
    expect(recent[0].sub).toBe("Manager · Arc UI");
  });

  // Frank, 25 Nov 2026: "the running should always be first, followed by waiting, and then idle", as the live arc's lists.
  it("orders the recent list running, waiting, idle, then finished, stopped and failed, each the latest active first, before its cut", () => {
    const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
    const entry = (status: string) => ({ id: 1, at: NOW - 90 * 60_000, kind: "status", status, taskId: "t", note: "n" });
    const sessions = [
      session("failed", { state: "failed", lastActiveAt: ago(1) }),
      session("finished", { latestEntry: entry("completed"), lastActiveAt: ago(2) }),
      session("halted", { state: "running", halted: true, lastActiveAt: ago(3) }),
      session("idle", { latestEntry: entry("active"), lastActiveAt: ago(4) }),
      session("blocked", { latestEntry: entry("blocked"), lastActiveAt: ago(5) }),
      session("asked", { lastActiveAt: ago(6) }),
      session("old-run", { state: "running", lastActiveAt: ago(60) }),
      session("new-run", { state: "running", lastActiveAt: ago(7) }),
      session("silent", { state: "running", lastActiveAt: null }),
    ];
    // A question it asked the person makes a chat a waiting one, as a waiting task does.
    const waitingOn = waitingKeysOf({ needs: [need({ sessionKey: "asked" })], waiting: [] });
    expect(sessions.map((s) => standingOf(s, waitingOn))).toEqual(["failed", "finished", "stopped", "idle", "waiting", "waiting", "running", "running", "running"]);
    // The chat that never spoke is left out; the order is decided before the list is cut.
    expect(recentFromTree(sessions, 20, waitingOn).map((r) => r.key)).toEqual(["new-run", "old-run", "blocked", "asked", "idle", "finished", "halted", "failed"]);
    expect(recentFromTree(sessions, 3, waitingOn).map((r) => r.key)).toEqual(["new-run", "old-run", "blocked"]);
    // With nothing waiting on it, the chat that asked is idle again.
    expect(recentFromTree(sessions, 20).map((r) => r.key).slice(2, 5)).toEqual(["blocked", "idle", "asked"]);
  });

  it("searches names, roles, divisions and lines, every word, in any order", () => {
    // Mai's own line mentions the UI manager, so both match; the name alone is not the only place a word is found.
    expect(searchSnapshot(snapshot(), "ui manager").agents.map((n) => n.key)).toEqual([MAI, UIM]);
    expect(searchSnapshot(snapshot(), "UI  MANAGER").agents.map((n) => n.key)).toEqual([MAI, UIM]);
    expect(searchSnapshot(snapshot(), "directing ada").agents.map((n) => n.key)).toEqual([UIM]);
    expect(searchSnapshot(snapshot(), "failed lint").agents.map((n) => n.key)).toEqual([ADA]);
    expect(searchSnapshot(snapshot(), "zzzz")).toEqual({ agents: [], needs: [] });
  });

  it("searches the questions by their short line, the whole question, the context, who asked and the division", () => {
    const snap = snapshot({ needs: [need({ question: "Merge #178 into main? Hawk checked it on afl." })] });
    for (const query of ["merge #178", "hawk afl", "recommend release", "arc manager", "management"]) expect(searchSnapshot(snap, query).needs).toHaveLength(1);
    expect(searchSnapshot(snap, "zzzz").needs).toEqual([]);
  });

  it("falls back to the first sentence of a note, cut at 60 characters on a word", () => {
    expect(rowHeadline("  Own   headline ", "ignored")).toBe("Own headline");
    expect(fallbackHeadline("First line.\nSecond")).toBe("First line.");
    const long = fallbackHeadline("word ".repeat(30)) ?? "";
    expect(Array.from(long).length).toBeLessThanOrEqual(60);
    expect(long.endsWith("…")).toBe(true);
    expect(fallbackHeadline("   \n  ")).toBeNull();
  });

  it("opens the roots, the chain above the open chat and the open chat's own team, and no more", () => {
    const tree = buildTree([...SESSIONS, session("agent:coder:subagent:hawk", { parentKey: ARCM, depth: 2 })]);
    const open = initiallyOpen(tree, UIM);
    expect([...open].sort()).toEqual([ARCM, MAI, UIM].sort());
    expect(keysOf(flattenOpen(tree, open))).toEqual([MAI, ARCM, UIM, ADA, "agent:coder:subagent:hawk"]);
    expect(keysOf(flattenOpen(tree, new Set()))).toEqual([MAI]);
  });

  // Frank, 2026-11-25: recent chats only, 24 at most, and the rest behind a group that shows their number.
  it("shows at most 24 of a parent's chats, running first then the latest, and the rest behind one counted row", () => {
    expect(MAX_CHILDREN).toBe(24);
    const tree = buildTree(CROWD);
    const rows = flattenOpen(tree, new Set([MAI]));
    expect(keysOf(rows)).toEqual([MAI, ...CROWD_ORDER.slice(0, 24).map(helper), `fold:${MAI}`]);
    expect(rows.at(-1)).toEqual({ kind: "fold", key: `fold:${MAI}`, parent: MAI, count: 6, expanded: false, depth: 1 });
    expect(foldLabel({ count: 6, expanded: false })).toBe("6 more chats");
    expect(foldLabel({ count: 1, expanded: false })).toBe("1 more chat");
    // A closed parent shows no group row: its chats are not on screen at all.
    expect(keysOf(flattenOpen(tree, new Set()))).toEqual([MAI]);
  });

  it("opens the group in place with every chat and Show fewer after them, under the same key", () => {
    const tree = buildTree(CROWD);
    const rows = flattenOpen(tree, new Set([MAI]), new Set([MAI]));
    expect(keysOf(rows)).toEqual([MAI, ...CROWD_ORDER.map(helper), `fold:${MAI}`]);
    expect(rows.at(-1)).toMatchObject({ kind: "fold", key: `fold:${MAI}`, count: 0, expanded: true });
    expect(foldLabel(rows.at(-1) as { count: number; expanded: boolean })).toBe("Show fewer");
  });

  it("folds each list on its own: a deeper parent, the roots, and never a list of 24 or fewer", () => {
    const deep = buildTree([session(MAI, { title: "Mai" }), ...CROWD.slice(1).map((s) => ({ ...s, parentKey: helper(30), depth: 2 })).filter((s) => s.key !== helper(30)), { ...CROWD[30], parentKey: MAI }]);
    const rows = flattenOpen(deep, new Set([MAI, helper(30)]));
    expect(rows.filter((row) => row.kind === "fold")).toEqual([{ kind: "fold", key: `fold:${helper(30)}`, parent: helper(30), count: 5, expanded: false, depth: 2 }]);
    const roots = buildTree(range(1, 25).map((n) => session(`agent:main:root-${n}`, { lastActiveAt: new Date(NOW - n * 60_000).toISOString() })));
    expect(flattenOpen(roots, new Set()).at(-1)).toEqual({ kind: "fold", key: `fold:${ROOTS}`, parent: ROOTS, count: 1, expanded: false, depth: 0 });
    const few = foldChildren(buildTree(CROWD)[0].children.slice(0, 24), false);
    expect([few.shown.length, few.hidden.length, few.folds]).toEqual([24, 0, false]);
    // A halted chat is not running: it takes its place by its activity.
    const halted = foldChildren(buildTree(CROWD.map((s) => (s.key === helper(28) ? { ...s, halted: true } : s)))[0].children, false, 3);
    expect(halted.shown.map((node) => node.key)).toEqual([helper(29), helper(30), helper(25)]);
  });

  it("opens at first the group that would hide the open chat or a chat above it, and no other", () => {
    const tree = buildTree([...CROWD, session("agent:coder:subagent:under-23", { parentKey: helper(23), depth: 2 })]);
    expect([...initiallyUnfolded(tree, helper(23))]).toEqual([MAI]);
    expect([...initiallyUnfolded(tree, "agent:coder:subagent:under-23")]).toEqual([MAI]);
    expect([...initiallyUnfolded(tree, helper(1))]).toEqual([]);
    expect([...initiallyUnfolded(tree, MAI)]).toEqual([]);
  });

  it("the search still finds a chat its group has folded away", () => {
    expect(keysOf(flattenOpen(buildTree(CROWD), new Set([MAI])))).not.toContain(helper(23));
    expect(searchSnapshot(snapshot({ sessions: CROWD, needs: [] }), "helper 23").agents.map((node) => node.key)).toEqual([helper(23)]);
  });
});
