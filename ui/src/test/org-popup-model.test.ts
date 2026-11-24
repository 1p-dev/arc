import { describe, expect, it } from "vitest";
import { fallbackHeadline, rowHeadline } from "@/components/org-popup/org-headline";
import { fullMapPath } from "@/components/org-popup/org-links";
import { flattenOpen, initiallyOpen } from "@/components/org-popup/org-tree";
import { buildTree, isQuestion, needOf, needsOf, nameOf, recentFromTree, searchSnapshot, stateOf, summaryLine, waitingOnOthersOf } from "@/components/org-popup/org-model";
import type { OrgSession, OrgUrgency, OrgWaitingItem } from "@/components/org-popup/org-types";
import { ADA, ARCM, MAI, SESSIONS, UIM, ask, plain, session, snapshot, waiting } from "./org-popup-fixtures";

describe("the org pop-up's model", () => {
  it("never shows a machine key as a name", () => {
    expect(nameOf({ title: null, label: "agent:main:chat:x" })).toBe("Unnamed chat");
    expect(nameOf({ title: "Ada", label: "agent:x" })).toBe("Ada");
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

  it("keeps only options of 1 to 5 labels of at most 40 characters, and a recommendation or default that is one of them", () => {
    const [need] = needsOf(
      snapshot({
        waiting: [ask({ options: ["A", "A", "x".repeat(41), "", "B", "C", "D", "E", "F"], recommendation: "Z", default: "B", defaultBy: "2026-11-24T00:00:00Z" })],
      }),
    );
    expect(need.options).toEqual(["A", "B", "C", "D", "E"]);
    expect(need.recommendation).toBeNull();
    expect(need.defaultOption).toBe("B");
    expect(need.defaultBy).toBe(Date.parse("2026-11-24T00:00:00Z"));
  });

  it("takes the headline from the note when an entry has none", () => {
    const [need] = needsOf(snapshot({ waiting: [ask({ headline: undefined, note: "Need a decision on the order. More detail." })] }));
    expect(need.headline).toBe("Need a decision on the order.");
  });

  const places = (entries: OrgWaitingItem[], sessions = SESSIONS) => {
    const snap = snapshot({ sessions, waiting: entries });
    return { need: needsOf(snap).map((n) => n.taskId), other: waitingOnOthersOf(snap).map((r) => r.id.split("|")[1]) };
  };

  it("a waiting entry is a question for the person only if it carries the question fields: options, a recommendation or a default", () => {
    const entries = [
      ask({ taskId: "T-plain", options: undefined, recommendation: undefined, default: undefined, defaultBy: undefined }),
      ask({ taskId: "T-empty-list", options: [], recommendation: undefined, default: undefined }),
      ask({ taskId: "T-null", options: null, recommendation: null, default: null }),
      ask({ taskId: "T-unusable", options: ["", "x".repeat(41)], recommendation: undefined, default: undefined }),
      ask({ taskId: "T-options", recommendation: undefined, default: undefined }),
      ask({ taskId: "T-recommendation", options: undefined, default: undefined, recommendation: "Merge" }),
      ask({ taskId: "T-default", options: undefined, recommendation: undefined, default: "Hold" }),
    ];
    const { need, other } = places(entries);
    expect(need).toEqual(["T-options", "T-recommendation", "T-default"]);
    expect(other.sort()).toEqual(["T-empty-list", "T-null", "T-plain", "T-unusable"]);
    expect(isQuestion(plain())).toBe(false);
    expect(isQuestion(waiting())).toBe(true);
  });

  it("a question must be hard to undo: urgency major or emergency; routine and notable wait under others", () => {
    const { need, other } = places(["routine", "notable", "major", "emergency"].map((urgency) => ask({ taskId: `T-${urgency}`, urgency: urgency as OrgUrgency })));
    expect(need.sort()).toEqual(["T-emergency", "T-major"]);
    expect(other.sort()).toEqual(["T-notable", "T-routine"]);
  });

  it("a question must be written by a manager: a worker, the main chat and a session outside the read wait under others", () => {
    const sessions = [...SESSIONS, session("agent:lead:chat:cased", { role: " Manager " })];
    const { need, other } = places(
      [
        ask({ taskId: "T-manager", sessionKey: UIM }),
        ask({ taskId: "T-cased", sessionKey: "agent:lead:chat:cased" }),
        ask({ taskId: "T-worker", sessionKey: ADA }),
        ask({ taskId: "T-main", sessionKey: MAI }),
        ask({ taskId: "T-unknown", sessionKey: "agent:gone:chat:x" }),
      ],
      sessions,
    );
    expect(need).toEqual(["T-manager", "T-cased"]);
    expect(other.sort()).toEqual(["T-main", "T-unknown", "T-worker"]);
  });

  it("an entry with no task id is left out of both lists: nobody can close it", () => {
    const { need, other } = places([ask({ taskId: null }), plain({ taskId: null }), ask({ taskId: "" }), plain({ taskId: "  " }), ask({ taskId: "T-ok" })]);
    expect(need).toEqual(["T-ok"]);
    expect(other).toEqual([]);
  });

  it("an entry from an ended session is left out of both lists: a killed, timed-out or halted session writes no more", () => {
    const as = (over: Partial<OrgSession>) => SESSIONS.map((s) => (s.key === UIM ? { ...s, ...over } : s));
    const entries = [ask({ taskId: "T-q", sessionKey: UIM }), plain({ taskId: "T-n", sessionKey: UIM })];
    for (const ended of [{ state: "killed" }, { state: "timeout" }, { halted: true }]) expect(places(entries, as(ended))).toEqual({ need: [], other: [] });
    // A session between turns (done) or after a failed run can still be woken by the answer, so what it asks stays.
    for (const alive of [{ state: "done" }, { state: "failed" }, { state: "running" }, { state: null }]) expect(places(entries, as(alive))).toEqual({ need: ["T-q"], other: ["T-n"] });
  });

  it("the others are listed apart, newest first, with the question never among them and nothing in both", () => {
    const entries = [
      plain({ id: 1, taskId: "T-old", since: 10, headline: "Frank away from 01:50", urgency: "notable" }),
      ask({ id: 2, taskId: "T-question", since: 15 }),
      plain({ id: 3, taskId: "T-new", since: 20, status: "blocked", sessionKey: ADA, label: "ada", headline: undefined, note: "Lint failed. Needs the runner." }),
    ];
    const others = waitingOnOthersOf(snapshot({ waiting: entries }));
    expect(others.map((row) => row.id)).toEqual([`${ADA}|T-new`, `${ARCM}|T-old`]);
    expect(others[0]).toMatchObject({ who: "Ada", headline: "Lint failed. Needs the runner.", block: true, sessionKey: ADA });
    expect(others[1]).toMatchObject({ who: "Arc manager", division: "Management", headline: "Frank away from 01:50", urgency: "notable", block: false });
    expect(needsOf(snapshot({ waiting: entries })).map((n) => n.taskId)).toEqual(["T-question"]);
  });

  it("the footer counts what the lists show: running and failed chats, the questions, and the others waiting", () => {
    expect(summaryLine(SESSIONS, 0, 0, false)).toBe("2 running · 1 failed");
    expect(summaryLine(SESSIONS, 1, 0, false)).toBe("2 running · 1 needs you · 1 failed");
    expect(summaryLine(SESSIONS, 2, 50, false)).toBe("2 running · 2 need you · 50 waiting · 1 failed");
    expect(summaryLine(SESSIONS, 0, 200, true)).toBe("2 running · 200+ waiting · 1 failed");
    // A chat whose latest entry waits is a waiting row in the tree, but the footer's waiting count is the list's.
    const waits = [session("w", { state: "done", latestEntry: { id: 1, at: 1, kind: "status", status: "waiting", taskId: null, note: "n" } })];
    expect(summaryLine(waits, 0, 0, false)).toBe("");
  });

  it("marks major and emergency as hard to undo, and routine and notable as not", () => {
    const hard = (urgency: OrgUrgency) => needOf(waiting({ urgency }), SESSIONS[1]).hard;
    expect([hard("routine"), hard("notable"), hard("major"), hard("emergency")]).toEqual([false, false, true, true]);
  });

  it("lists what waits oldest first, with a stable id per task", () => {
    const needs = needsOf(snapshot({ waiting: [ask({ id: 2, taskId: "T-2", since: 20 }), ask({ id: 1, taskId: "T-1", since: 10 })] }));
    expect(needs.map((n) => n.id)).toEqual([`${ARCM}|T-1`, `${ARCM}|T-2`]);
  });

  it("makes the recent list from the tree, newest first, and counts states", () => {
    const sessions = [
      session("old", { lastActiveAt: "2026-11-23T10:00:00Z" }),
      session("new", { lastActiveAt: "2026-11-23T20:00:00Z", state: "running", role: "manager", divisionName: "Arc UI" }),
    ];
    const recent = recentFromTree(sessions, 4);
    expect(recent.map((r) => r.key)).toEqual(["new", "old"]);
    expect(recent[0].sub).toBe("Manager · Arc UI");
  });

  it("searches names, roles, divisions and lines, every word, in any order", () => {
    // Mai's own line mentions the UI manager, so both match; the name alone is not the only place a word is found.
    expect(searchSnapshot(snapshot(), "ui manager").agents.map((n) => n.key)).toEqual([MAI, UIM]);
    expect(searchSnapshot(snapshot(), "UI  MANAGER").agents.map((n) => n.key)).toEqual([MAI, UIM]);
    expect(searchSnapshot(snapshot(), "directing ada").agents.map((n) => n.key)).toEqual([UIM]);
    expect(searchSnapshot(snapshot(), "failed lint").agents.map((n) => n.key)).toEqual([ADA]);
    expect(searchSnapshot(snapshot(), "merge #178").needs).toHaveLength(1);
    expect(searchSnapshot(snapshot(), "zzzz")).toEqual({ agents: [], needs: [] });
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
    expect(flattenOpen(tree, open).map((row) => row.node.key)).toEqual([MAI, ARCM, UIM, ADA, "agent:coder:subagent:hawk"]);
    expect(flattenOpen(tree, new Set()).map((row) => row.node.key)).toEqual([MAI]);
  });

  it("sends Full map to the arc-live page on this chat's arc, with the key encoded", () => {
    expect(fullMapPath("agent:main:chat:a b&c")).toBe("/apps/arc/arc-live?chat=agent%3Amain%3Achat%3Aa%20b%26c#org");
  });
});
