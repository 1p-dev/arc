import { describe, expect, it, vi } from "vitest";
import { readNeedItems } from "@/components/org-popup/org-need-items";
import { readSnapshot, type Request } from "@/components/org-popup/org-snapshot";
import { touchesSnapshot } from "@/components/org-popup/useOrgSnapshot";
import { ARCM, MAI, NOW, SESSIONS, need, session, snapshot, waiting } from "./org-popup-fixtures";

const ok = (payload: unknown) => ({ ok: true, payload });

function requests(map: Record<string, unknown>): Request {
  return vi.fn(async (method: string) => (method in map ? (map[method] as never) : { ok: false, error: { message: "no" } }));
}

const TREE = ok({ ok: true, rootKey: MAI, sessions: SESSIONS, divisions: [{ id: "ui", name: "Arc UI" }], truncated: false });
const NEEDS = ok({ ok: true, rootKey: MAI, items: [need()], truncated: false });

describe("reading the pop-up's snapshot", () => {
  it("in an arc: the tree, what waits, what the person is asked, and the recent chats from the tree", async () => {
    const request = requests({ "arc.tree": TREE, "arc.waiting": ok({ ok: true, items: [waiting()], truncated: false }), "arc.needs": NEEDS });
    const read = await readSnapshot(request, MAI, NOW);
    expect(read?.inArc).toBe(true);
    expect(read?.waiting).toHaveLength(1);
    expect(read?.needs).toEqual([need()]);
    expect(read?.recent.length).toBeGreaterThan(0);
    expect(request).not.toHaveBeenCalledWith("session_index.list", expect.anything());
  });

  // Frank, 25 Nov 2026: "the running should always be first, followed by waiting, and then idle".
  it("in an arc lists the recent chats running, then waiting (a question for the person or a task that waits), then idle", async () => {
    const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
    const sessions = [
      session("agent:main:idle", { lastActiveAt: ago(1) }),
      session("agent:main:asked", { lastActiveAt: ago(3) }),
      session("agent:main:waits", { lastActiveAt: ago(4) }),
      session("agent:main:runs", { state: "running", lastActiveAt: ago(9) }),
    ];
    const request = requests({
      "arc.tree": ok({ ok: true, rootKey: MAI, sessions, divisions: [{ id: "ui", name: "Arc UI" }], truncated: false }),
      "arc.waiting": ok({ ok: true, items: [waiting({ sessionKey: "agent:main:waits" })], truncated: false }),
      "arc.needs": ok({ ok: true, items: [need({ sessionKey: "agent:main:asked" })], truncated: false }),
    });
    const read = await readSnapshot(request, MAI, NOW);
    expect(read?.recent.map((r) => r.key)).toEqual(["agent:main:runs", "agent:main:asked", "agent:main:waits", "agent:main:idle"]);
  });

  it("needs come only from arc.needs: a waiting journal entry is never one, whatever it carries", async () => {
    const entry = { ...waiting({ urgency: "major", sessionKey: SESSIONS[1].key }), options: ["Merge", "Hold"], recommendation: "Merge", default: "Hold" };
    const request = requests({
      "arc.tree": TREE,
      "arc.waiting": ok({ ok: true, items: [entry], truncated: false }),
      "arc.needs": ok({ ok: true, items: [], truncated: false }),
    });
    const read = await readSnapshot(request, MAI, NOW);
    expect(read?.needs).toEqual([]);
    expect(read?.waiting).toHaveLength(1);
  });

  it("asks arc.needs for the chat's arc with a limit, and says when even that cut the list", async () => {
    const answer = (truncated: boolean) => requests({ "arc.tree": TREE, "arc.waiting": ok({ ok: true, items: [] }), "arc.needs": ok({ ok: true, items: [need()], truncated }) });
    const request = answer(true);
    const read = await readSnapshot(request, MAI, NOW);
    expect(request).toHaveBeenCalledWith("arc.needs", { sessionKey: MAI, limit: 200 });
    expect(read).toMatchObject({ needsTruncated: true, truncated: true, waitingTruncated: false });
    expect(await readSnapshot(answer(false), MAI, NOW)).toMatchObject({ needsTruncated: false, truncated: false });
  });

  it("asks for as many waiting entries as it may, so notes cannot push one past the cut, and says when even that cut the list", async () => {
    const answer = (truncated: boolean) => requests({ "arc.tree": TREE, "arc.waiting": ok({ ok: true, items: [waiting()], truncated }), "arc.needs": NEEDS });
    const request = answer(true);
    const read = await readSnapshot(request, MAI, NOW);
    expect(request).toHaveBeenCalledWith("arc.waiting", { sessionKey: MAI, limit: 200 });
    expect(read).toMatchObject({ waitingTruncated: true, truncated: true, needsTruncated: false });
    expect(await readSnapshot(answer(false), MAI, NOW)).toMatchObject({ waitingTruncated: false, truncated: false });
  });

  it("outside an arc: the chat's own team and the session index's recent chats", async () => {
    const lone = SESSIONS.map((s) => ({ ...s, divisionId: null, divisionName: null }));
    const request = requests({
      "arc.tree": ok({ ok: true, rootKey: MAI, sessions: lone, divisions: [], truncated: false }),
      "arc.waiting": ok({ ok: true, items: [] }),
      "arc.needs": ok({ ok: true, items: [] }),
      "session_index.list": ok({ sessions: [{ sessionKey: "agent:main:chat:z", agentId: "main", title: "Lunch plan", updatedAt: "2026-11-23T20:00:00Z" }], total: 1 }),
    });
    const read = await readSnapshot(request, MAI, NOW);
    expect(read?.inArc).toBe(false);
    expect(read?.recent.map((r) => r.title)).toEqual(["Lunch plan"]);
  });

  it("outside an arc no internal id is shown: a recent chat is named by nameOf, and its line is never the agent's id", async () => {
    const lone = SESSIONS.map((s) => ({ ...s, divisionId: null, divisionName: null }));
    const rows = [
      { sessionKey: "agent:coder:chat:a", agentId: "coder", title: "Lunch plan", updatedAt: "2026-11-23T20:00:00Z" },
      { sessionKey: "agent:coder:chat:b", agentId: "coder", title: null, firstText: "Collect the open review threads. Then tell me.", updatedAt: "2026-11-23T19:00:00Z" },
      { sessionKey: "agent:record-keeper:chat:c", agentId: "record-keeper", title: "agent:record-keeper:chat:c", firstText: null, updatedAt: "2026-11-23T18:00:00Z" },
    ];
    const request = requests({
      "arc.tree": ok({ ok: true, rootKey: MAI, sessions: lone, divisions: [], truncated: false }),
      "arc.waiting": ok({ ok: true, items: [] }),
      "arc.needs": ok({ ok: true, items: [] }),
      "session_index.list": ok({ sessions: rows, total: 3 }),
    });
    const read = await readSnapshot(request, MAI, NOW);
    expect(read?.recent.map((r) => r.title)).toEqual(["Lunch plan", "Collect the open review threads.", "record-keeper chat"]);
    expect(read?.recent.map((r) => r.sub)).toEqual(["", "", ""]);
    expect(read?.recent.map((r) => r.agentId)).toEqual(["coder", "coder", "record-keeper"]);
  });

  it("falls back to the team tree when arc.tree is refused, and to nothing when both are", async () => {
    const rows = [{ key: MAI, depth: 0, agentId: "main", displayName: "Mai", status: "running" }];
    const fallback = await readSnapshot(requests({ "session_team.tree": ok({ tree: { rootKey: MAI, rows, truncated: false } }), "arc.needs": NEEDS }), MAI, NOW);
    expect(fallback?.sessions[0]).toMatchObject({ key: MAI, title: "Mai", state: "running" });
    expect(await readSnapshot(requests({ "arc.needs": NEEDS }), MAI, NOW)).toBeNull();
  });

  it("a waiting read that fails leaves the tree and the questions on screen with nothing waiting", async () => {
    const read = await readSnapshot(requests({ "arc.tree": TREE, "arc.needs": NEEDS }), MAI, NOW);
    expect(read?.waiting).toEqual([]);
    expect(read?.needs).toHaveLength(1);
  });

  it.each([
    ["is refused", { ok: false, error: { message: "no" } }],
    ["answers a chat it does not know", ok({ ok: false, code: "unknown_session", message: "no such chat" })],
    ["answers no list", ok({ ok: true, rootKey: MAI })],
    ["answers a list that is not one", ok({ ok: true, items: "none" })],
    ["answers nothing", undefined],
  ])("a needs read that %s yields no snapshot: a read that failed is never shown as nothing needing you", async (_name, answer) => {
    const request = requests({ "arc.tree": TREE, "arc.waiting": ok({ ok: true, items: [] }), "arc.needs": answer });
    expect(await readSnapshot(request, MAI, NOW)).toBeNull();
  });

  it("a needs read that throws yields no snapshot, and the rest of the read still finishes", async () => {
    const request: Request = vi.fn(async (method: string) => {
      if (method === "arc.needs") throw new Error("Not connected");
      if (method === "arc.tree") return TREE;
      return ok({ ok: true, items: [] });
    });
    expect(await readSnapshot(request, MAI, NOW)).toBeNull();
  });
});

describe("the questions at the boundary", () => {
  it("keeps every choice whole however long, and drops blank and repeated ones and anything that is not text", () => {
    const long = "x".repeat(300);
    const [item] = readNeedItems([need({ options: ["Merge", "Merge", "", "  ", long, "Hold", 7 as unknown as string, null as unknown as string] })]);
    expect(item.options).toEqual(["Merge", long, "Hold"]);
  });

  it("keeps twelve choices", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => `Choice ${i + 1}`);
    expect(readNeedItems([need({ options: twelve })])[0].options).toEqual(twelve);
  });

  it("leaves out an item that cannot be answered or opened: no request id, no asking chat, or a repeat of one already seen", () => {
    const items = readNeedItems([need({ id: "a" }), need({ id: "" }), { ...need({ id: "b" }), sessionKey: undefined }, null, "x", [], need({ id: "a", question: "again" }), need({ id: "c" })]);
    expect(items.map((item) => item.id)).toEqual(["a", "c"]);
    expect(items[0].question).toBe("Merge #178 into main?");
  });

  it("gives an odd field a plain default, so a question still shows", () => {
    const [item] = readNeedItems([{ id: "a", sessionKey: ARCM, question: 5, context: "   ", options: "Merge", urgency: "loud", since: "yesterday", deadline: Number.NaN }]);
    expect(item).toEqual({
      id: "a",
      sessionKey: ARCM,
      label: null,
      divisionId: null,
      divisionName: null,
      question: "",
      context: null,
      options: [],
      recommendation: null,
      explainRequestedAt: null,
      urgency: "normal",
      reason: null,
      since: 0,
      deadline: null,
    });
  });

  it("carries question and context text through untouched, markup and all, for the card to show as text", () => {
    const question = '<script>alert(1)</script> **Merge** [x](javascript:alert(1))';
    const [item] = readNeedItems([need({ question, context: "<b>I recommend Merge</b>" })]);
    expect(item.question).toBe(question);
    expect(item.context).toBe("<b>I recommend Merge</b>");
  });
});

describe("which arc.changed events matter", () => {
  const snap = snapshot();
  it("a journal write in this arc does, in another arc does not", () => {
    expect(touchesSnapshot({ what: "journal", rootKey: MAI, sessionKey: "x" }, snap)).toBe(true);
    expect(touchesSnapshot({ what: "journal", rootKey: "agent:main:other", sessionKey: "x" }, snap)).toBe(false);
  });
  it("a session or division change of a session in the tree does, of any other does not", () => {
    expect(touchesSnapshot({ what: "session", sessionKey: SESSIONS[1].key }, snap)).toBe(true);
    expect(touchesSnapshot({ what: "session", sessionKey: "agent:stranger" }, snap)).toBe(false);
  });
  it("a question asked, answered, cancelled or timed out in a chat of the tree is read again", () => {
    expect(touchesSnapshot({ what: "session", sessionKey: ARCM, reason: "question" }, snap)).toBe(true);
    expect(touchesSnapshot({ what: "session", sessionKey: "agent:stranger", reason: "question" }, snap)).toBe(false);
  });
  it("a question's asking chat counts even when the tree read did not reach it", () => {
    const deep = snapshot({ needs: [need({ id: "req-deep", sessionKey: "agent:main:subagent:deep" })] });
    expect(touchesSnapshot({ what: "session", sessionKey: "agent:main:subagent:deep", reason: "question" }, deep)).toBe(true);
    expect(touchesSnapshot({ what: "session", sessionKey: "agent:stranger", reason: "question" }, deep)).toBe(false);
  });
  it("with nothing held yet, or a shape it does not know, a read is cheap and counts", () => {
    expect(touchesSnapshot({ what: "journal", rootKey: "x" }, null)).toBe(true);
    expect(touchesSnapshot("odd", snap)).toBe(true);
  });
});
