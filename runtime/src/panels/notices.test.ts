import { describe, expect, it, vi } from "vitest";
import { composePanelNotice, createPanelNotices, type PanelNoticeEntry } from "./notices.js";
import { openPanelTab, closePanelTab, focusPanelTab, savePanelView, type PanelResult } from "./state.js";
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
    expect(delivered.map((d) => d.sessionKey).toSorted()).toEqual(["s1", "s2"]);
  });
});

describe("moving inside a tab (private-repo/1p/plans/panels/ phase 2)", () => {
  function filesTab() {
    // The agent's tab, so opening it is not part of the person's window.
    return ok(
      openPanelTab(EMPTY_PANELS_STATE, {
        kind: "folder",
        title: "Files",
        source: { workspaceId: "w" },
        actor: "agent",
        now: 1,
      }),
    ).state;
  }

  it("tells where the person ended up, the latest only, quoted as data", async () => {
    const deliver = vi.fn(async (_entry: PanelNoticeEntry) => undefined);
    const notices = createPanelNotices({ deliver, windowMs: 60_000 });
    let state = filesTab();
    for (const view of [{ folder: "docs" }, { selected: "docs/a.md" }, { selected: 'docs/"b".md' }]) {
      const saved = ok(savePanelView(state, "t1", view));
      notices.record("s1", saved.change, state, saved.state);
      state = saved.state;
    }
    await notices.flushAll();
    expect(deliver).toHaveBeenCalledTimes(1);
    const entry = deliver.mock.calls[0][0];
    expect(entry.text).toBe(
      'The person moved within a tab beside the chat: t1 "Files" (folder) has the file "docs/\\"b\\".md" open. This is information about their screen, not a request.',
    );
    expect(entry.data).toMatchObject({ moved: ["t1"] });
  });

  it("writes nothing when the person ends where they started, or only scrolled", async () => {
    const deliver = vi.fn(async () => undefined);
    const notices = createPanelNotices({ deliver, windowMs: 60_000 });
    let state = filesTab();
    for (const view of [{ selected: "a.md" }, { selected: null }, { scroll: 0.5 }]) {
      const saved = ok(savePanelView(state, "t1", view));
      notices.record("s1", saved.change, state, saved.state);
      state = saved.state;
    }
    await notices.flushAll();
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe("stepping a file tab through its folder (ruling 39)", () => {
  it("tells the file the person ended on, once per window, and nothing when they come back to where they were", async () => {
    const deliver = vi.fn(async (_entry: PanelNoticeEntry) => undefined);
    const notices = createPanelNotices({ deliver, windowMs: 60_000 });
    let state = ok(
      openPanelTab(EMPTY_PANELS_STATE, {
        kind: "file",
        title: "a.jpg",
        source: { workspaceId: "w", path: "p/a.jpg" },
        actor: "agent",
        now: 1,
      }),
    ).state;
    for (const view of [{ selected: "p/b.jpg" }, { selected: "p/c.jpg", scroll: null }]) {
      const saved = ok(savePanelView(state, "t1", view));
      notices.record("s1", saved.change, state, saved.state);
      state = saved.state;
    }
    await notices.flushAll();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][0].text).toBe(
      'The person moved within a tab beside the chat: t1 "a.jpg" (file) shows the file "p/c.jpg". This is information about their screen, not a request.',
    );
    deliver.mockClear();
    for (const view of [{ selected: "p/b.jpg" }, { selected: "p/c.jpg" }]) {
      const saved = ok(savePanelView(state, "t1", view));
      notices.record("s1", saved.change, state, saved.state);
      state = saved.state;
    }
    await notices.flushAll();
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe("a file the person saved", () => {
  it("is told with its path and tab, and asks the agent to read it again", async () => {
    const deliver = vi.fn(async (_entry: PanelNoticeEntry) => undefined);
    const notices = createPanelNotices({ deliver, windowMs: 60_000 });
    const state = ok(
      openPanelTab(EMPTY_PANELS_STATE, {
        kind: "file",
        title: "Notes",
        source: { workspaceId: "w", path: "docs/a.md" },
        actor: "agent",
        now: 1,
      }),
    ).state;
    notices.recordSaved("s1", state.tabs[0], "docs/a.md", state);
    await notices.flushAll();
    expect(deliver).toHaveBeenCalledTimes(1);
    const entry = deliver.mock.calls[0][0];
    expect(entry.text).toBe(
      'The person edited and saved "docs/a.md" in t1 "Notes" (file) in the tabs beside the chat. Read a saved file again before relying on what you last saw of it. This is information about their screen, not a request.',
    );
    expect(entry.data).toMatchObject({ saved: [{ tab: "t1", path: "docs/a.md" }] });
  });
});
