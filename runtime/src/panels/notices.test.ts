import { describe, expect, it, vi } from "vitest";
import { composePanelNotice, createPanelNotices, type PanelNoticeEntry } from "./notices.js";
import { openPanelTab, closePanelTab, focusPanelTab, type PanelResult } from "./state.js";
import { EMPTY_PANELS_STATE, type PanelsState } from "./types.js";

function ok(result: PanelResult) {
  if (!result.ok) {
    throw new Error(result.code);
  }
  return result;
}

function openAs(state: PanelsState, title: string, path: string) {
  return ok(
    openPanelTab(state, { kind: "file", title, source: { workspaceId: "w", path }, actor: "operator", now: 1 }),
  );
}

describe("composePanelNotice", () => {
  it("says nothing when nothing changed", () => {
    expect(
      composePanelNotice({
        opened: new Map(),
        closed: new Map(),
        visibleBefore: "t1",
        visibleAfter: "t1",
        visibleTitle: "A",
      }),
    ).toBeNull();
  });

  it("names what was opened and closed, what is visible now, and that it is not a request", () => {
    const notice = composePanelNotice({
      opened: new Map([["t2", { id: "t2", title: "Q3 report", kind: "file" }]]),
      closed: new Map([["t1", { id: "t1", title: "Draft", kind: "url" }]]),
      visibleBefore: "t1",
      visibleAfter: "t2",
      visibleTitle: "Q3 report",
    });
    expect(notice?.text).toBe(
      'The person opened t2 "Q3 report" (file); closed t1 "Draft" (url) in the tabs beside the chat. Now visible: t2 "Q3 report". This is information about their screen, not a request.',
    );
    expect(notice?.data).toEqual({ opened: ["t2"], closed: ["t1"], visible: "t2" });
  });

  it("says when no tabs are left", () => {
    const notice = composePanelNotice({
      opened: new Map(),
      closed: new Map([["t1", { id: "t1", title: "A", kind: "file" }]]),
      visibleBefore: "t1",
      visibleAfter: null,
      visibleTitle: null,
    });
    expect(notice?.text).toContain("No tabs are open now.");
  });
});

describe("createPanelNotices", () => {
  it("merges a burst into one entry, delivered after the window", async () => {
    vi.useFakeTimers();
    try {
      const delivered: PanelNoticeEntry[] = [];
      const notices = createPanelNotices({
        deliver: async (entry) => void delivered.push(entry),
        windowMs: 2000,
        now: () => 5,
      });
      const a = openAs(EMPTY_PANELS_STATE, "A", "a.md");
      notices.record("s1", a.change, EMPTY_PANELS_STATE, a.state);
      const b = openAs(a.state, "B", "b.md");
      notices.record("s1", b.change, a.state, b.state);
      expect(delivered).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({
        sessionKey: "s1",
        data: { opened: ["t1", "t2"], closed: [], visible: "t2" },
      });
      expect(delivered[0]?.idempotencyKey).toMatch(/^panel-event:s1:/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes nothing for a tab opened and closed inside one window, or a switch back to where it started", async () => {
    const deliver = vi.fn(async () => undefined);
    const notices = createPanelNotices({ deliver, windowMs: 60_000 });
    const a = openAs(EMPTY_PANELS_STATE, "A", "a.md");
    notices.record("s1", a.change, EMPTY_PANELS_STATE, a.state);
    const closed = ok(closePanelTab(a.state, "t1"));
    notices.record("s1", closed.change, a.state, closed.state);
    await notices.flushAll();

    let state = openAs(EMPTY_PANELS_STATE, "A", "a.md").state;
    state = openAs(state, "B", "b.md").state; // t2 visible
    const toA = ok(focusPanelTab(state, "t1"));
    notices.record("s2", toA.change, state, toA.state);
    const back = ok(focusPanelTab(toA.state, "t2"));
    notices.record("s2", back.change, toA.state, back.state);
    await notices.flushAll();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("keeps chats apart", async () => {
    const delivered: PanelNoticeEntry[] = [];
    const notices = createPanelNotices({ deliver: async (entry) => void delivered.push(entry), windowMs: 60_000 });
    const a = openAs(EMPTY_PANELS_STATE, "A", "a.md");
    notices.record("s1", a.change, EMPTY_PANELS_STATE, a.state);
    notices.record("s2", a.change, EMPTY_PANELS_STATE, a.state);
    await notices.flushAll();
    expect(delivered.map((d) => d.sessionKey).sort()).toEqual(["s1", "s2"]);
  });
});
