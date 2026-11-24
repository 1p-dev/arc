import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * The first app, `runtime/assets/apps/arc-live/` (Pulse), run against a fake SDK: what it asks for, what it draws, that
 * it re-reads only for its own arc, and that a new entry drops into its lane.
 */

const LEAD = "agent:main:lead";
const WORKER = "agent:main:worker-1";
/** A tree whose only journal rows are the runtime's: a harness main started that wrote nothing itself. */
const QUIET = "agent:main:quiet";
const BRAND = "brand-4c2f9a1b";
const NOW = Date.parse("2026-11-23T12:00:00Z");
const MIN = 60_000;

const TREE = {
  ok: true,
  rootKey: LEAD,
  truncated: false,
  divisions: [{ id: BRAND, name: "Brand", leadKey: WORKER, managerKeys: [WORKER], recordKeeperKeys: [], counts: { sessions: 1, managers: 1, workers: 0, running: 1 } }],
  sessions: [
    { key: LEAD, parentKey: null, depth: 0, title: "Lead chat", label: null, role: null, state: "running", halted: false, divisionId: null, divisionName: null, statusLine: "Planning the launch", lastActiveAt: new Date(NOW - MIN).toISOString(), latestEntry: null },
    {
      key: WORKER,
      parentKey: LEAD,
      depth: 1,
      title: null,
      label: "designer",
      role: "worker",
      state: "running",
      halted: false,
      divisionId: BRAND,
      divisionName: "Brand",
      statusLine: "<b>bold</b> claims",
      lastActiveAt: new Date(NOW - 2 * MIN).toISOString(),
      latestEntry: { id: 3, at: NOW - 3 * MIN, kind: "event", status: "completed", taskId: "t1", note: "<img src=x onerror=alert(1)>" },
    },
  ],
};

const entry = (id: number, minAgo: number, sessionKey: string, status: string, note: string, extra: Record<string, unknown> = {}) => ({
  id,
  at: NOW - minAgo * MIN,
  who: sessionKey === LEAD ? "Lead chat" : "designer",
  sessionKey,
  rootKey: LEAD,
  arc: LEAD,
  kind: "event",
  scale: "task",
  urgency: "routine",
  status,
  taskId: null,
  note,
  divisions: sessionKey === WORKER ? [BRAND] : [],
  runtime: false,
  currentStatus: null,
  ...extra,
});

function fakeGateway(opts: { waiting?: unknown[]; pages?: number; pageMinutes?: number } = {}) {
  const events: Record<string, Array<(payload: unknown) => void>> = {};
  const journal = [
    entry(9, 4, WORKER, "waiting", "Which logo?", { taskId: "logo" }),
    entry(8, 6, WORKER, "active", "<img src=x onerror=alert(1)>", { taskId: "logo" }),
    entry(7, 12, LEAD, "active", "Planning the launch"),
  ];
  const waiting = opts.waiting ?? [{ id: 9, taskId: "logo", sessionKey: WORKER, note: "Which logo?", label: "designer", divisionId: BRAND, divisionName: "Brand", status: "waiting", urgency: "major", since: NOW - 4 * MIN }];
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "journal.query" && params.sessionKey) {
      const page = params.cursor ? Number(params.cursor) : 0;
      const pages = opts.pages ?? 1;
      return { ok: true, payload: { ok: true, entries: page === 0 ? journal : [entry(100 + page, 20 + page * (opts.pageMinutes ?? 5), LEAD, "active", `Page ${page}`)], nextCursor: page + 1 < pages ? String(page + 1) : null } };
    }
    if (method === "journal.query") {
      const entries = [{ arc: LEAD, rootKey: LEAD }, { arc: "agent:main:other", rootKey: "agent:main:other" }, { arc: LEAD }];
      // The journal leaves the runtime's own rows out unless a read asks for them.
      return { ok: true, payload: { ok: true, entries: params.runtime === true ? [...entries, { arc: null, rootKey: QUIET, runtime: true }] : entries } };
    }
    if (method === "arc.tree" && params.sessionKey === QUIET) {
      return { ok: true, payload: { ok: true, rootKey: QUIET, sessions: [{ ...TREE.sessions[0], key: QUIET, title: "Quiet chat" }] } };
    }
    if (method === "arc.tree" && params.sessionKey === "agent:main:other") {
      return { ok: true, payload: { ok: true, rootKey: "agent:main:other", divisions: [], sessions: [{ ...TREE.sessions[0], key: "agent:main:other", title: "Other arc" }] } };
    }
    if (method === "arc.tree") return { ok: true, payload: params.limit === 1 ? { ...TREE, sessions: TREE.sessions.slice(0, 1) } : TREE };
    if (method === "arc.waiting") return { ok: true, payload: { ok: true, rootKey: LEAD, truncated: false, items: waiting } };
    return { ok: false, error: { code: "UNKNOWN", message: "unknown" } };
  });
  return {
    request,
    journal,
    openChat: vi.fn(),
    setView: vi.fn(),
    status: "connected",
    on: (event: string, fn: (payload: unknown) => void) => {
      (events[event] ??= []).push(fn);
      return () => {};
    },
    onStatus: () => () => {},
    emit: (event: string, payload: unknown) => events[event]?.forEach((fn) => fn(payload)),
  };
}

function start(search: string, gw = fakeGateway()) {
  window.history.replaceState(null, "", `/${search}`);
  document.body.innerHTML = new DOMParser().parseFromString(arcLiveFile("index.html"), "text/html").body.innerHTML;
  (window as unknown as { PlayerOne: unknown }).PlayerOne = { connect: () => Promise.resolve(gw) };
  runArcLiveScripts();
  return gw;
}

type PageContext = { projectId: string; sessionKey: string | null };

/** The app run against an SDK that also has the page context (`PlayerOne.context()` and `onContextChange`). */
function startWithContext(search: string, context: PageContext | null, gw = fakeGateway()) {
  const listeners: Array<(context: PageContext) => void> = [];
  let current = context;
  window.history.replaceState(null, "", `/${search}`);
  document.body.innerHTML = new DOMParser().parseFromString(arcLiveFile("index.html"), "text/html").body.innerHTML;
  (window as unknown as { PlayerOne: unknown }).PlayerOne = {
    connect: () => Promise.resolve(gw),
    context: () => current,
    onContextChange: (fn: (context: PageContext) => void) => {
      listeners.push(fn);
      return () => {};
    },
  };
  runArcLiveScripts();
  return {
    gw,
    change: (next: PageContext) => {
      current = next;
      listeners.forEach((fn) => fn(next));
    },
  };
}

/** Lets the app's promise chains run out: it waits on nothing but the fake gateway's answers. */
async function settle() {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
}

const treeReads = (gw: ReturnType<typeof fakeGateway>) => gw.request.mock.calls.filter(([method, params]) => method === "arc.tree" && params.limit !== 1).length;
const text = (selector: string) => document.querySelector(selector)?.textContent ?? "";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  clearArcLiveGlobals();
});

describe("the live arc app", () => {
  it("names only scripts it has", () => {
    const named = [...arcLiveFile("index.html").matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]);
    expect(named.length).toBeGreaterThan(5);
    for (const name of named) expect(() => arcLiveFile(name)).not.toThrow();
  });

  it("shows the arc it was opened with: a lane per division, what waits, what runs and the journal", async () => {
    const gw = start(`?chat=${encodeURIComponent(WORKER)}`);
    await settle();
    expect(gw.request).toHaveBeenCalledWith("arc.tree", { sessionKey: WORKER, limit: 300 });
    expect(gw.request).toHaveBeenCalledWith("arc.waiting", { sessionKey: WORKER, limit: 50 });
    // The whole tree's journal, superseded entries and the runtime's own rows included, for the marks and threads.
    expect(gw.request).toHaveBeenCalledWith("journal.query", { sessionKey: WORKER, scope: "tree", history: true, runtime: true, limit: 100 });
    expect(text("#arc-title")).toBe("Lead chat");
    expect([...document.querySelectorAll(".lane .nm")].map((n) => n.textContent)).toEqual(["Management chat", "Brand"]);
    expect(document.querySelectorAll(".mk")).toHaveLength(3);
    expect(document.querySelector('.lane[data-lane="brand-4c2f9a1b"] .mk.q')?.getAttribute("aria-label")).toContain("designer: Which logo?");
    expect(text(".nd-card .nlist")).toContain("Which logo?");
    expect(text(".nd-card .count")).toBe("1");
    expect(document.querySelector(".nd-card .chip.urgent")).not.toBeNull();
    expect([...document.querySelectorAll(".rr h3")].map((n) => n.textContent)).toEqual(["Lead chat", "designer"]);
    expect(document.querySelectorAll(".fe")).toHaveLength(3);
    expect(text("#live-text")).toBe("Live · last entry 4 min ago");
  });

  it("writes agents' words as text, never as markup", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    expect(document.querySelector("img")).toBeNull();
    expect([...document.querySelectorAll("b")].some((b) => b.textContent === "bold")).toBe(false);
    expect(text(".feed")).toContain("<img src=x onerror=alert(1)>");
    expect(text(".rows")).toContain("<b>bold</b> claims");
  });

  it("goes calm when nothing waits, and says when it last looked", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ waiting: [] }));
    await settle();
    expect((document.querySelector(".nclear") as HTMLElement).hidden).toBe(false);
    expect(text(".nclear")).toContain("All clear. Nothing waits on you.");
    expect((document.querySelector(".nd-card .count") as HTMLElement).hidden).toBe(true);
    expect(document.querySelector(".nd-card")?.getAttribute("data-n")).toBe("0");
  });

  it("reads the journal page by page until the last hour is covered, three pages at most", async () => {
    const journalPages = (gw: ReturnType<typeof fakeGateway>) =>
      gw.request.mock.calls.filter(([method, params]) => method === "journal.query" && params.sessionKey).map(([, params]) => params.cursor ?? null);
    // A busy arc: five pages inside the hour, and three are read.
    const busy = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ pages: 5, pageMinutes: 5 }));
    await settle();
    expect(journalPages(busy)).toEqual([null, "1", "2"]);
    clearArcLiveGlobals();
    // Page 1 already reaches 65 minutes back: the hour is covered, so page 2 is never asked for.
    const quiet = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ pages: 5, pageMinutes: 45 }));
    await settle();
    expect(journalPages(quiet)).toEqual([null, "1"]);
  });

  it("offers the arcs that wrote recently as a choice, once each, and shows the one chosen", async () => {
    const gw = start("");
    await settle();
    const select = document.getElementById("arc-select") as HTMLSelectElement;
    // Live on host.example.com, 22 Nov 2026: a Claude Code session main started wrote nothing to the journal itself, so its tree
    // was never offered. The runtime's own rows count.
    expect(gw.request).toHaveBeenCalledWith("journal.query", { limit: 100, runtime: true });
    expect([...select.options].map((option) => [option.value, option.textContent])).toEqual([
      [LEAD, "Lead chat"],
      ["agent:main:other", "Other arc"],
      [QUIET, "Quiet chat"],
    ]);
    expect((document.getElementById("choose") as HTMLElement).hidden).toBe(false);
    expect(gw.request).toHaveBeenCalledWith("arc.tree", { sessionKey: LEAD, limit: 300 });
    select.value = "agent:main:other";
    select.dispatchEvent(new Event("change"));
    await settle();
    expect(gw.request).toHaveBeenCalledWith("arc.tree", { sessionKey: "agent:main:other", limit: 300 });
    expect([...document.querySelectorAll(".lane .nm")].map((n) => n.textContent)).toEqual(["Management chat"]);
  });

  it("reads again when its own arc changes, and not for another arc's", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const before = treeReads(gw);
    gw.emit("arc.changed", { what: "journal", rootKey: "agent:main:other", sessionKey: "agent:main:x", divisionIds: [], entry: {} });
    gw.emit("arc.changed", { what: "session", sessionKey: "agent:main:x", reason: "run" });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(treeReads(gw)).toBe(before);
    gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "status-line" });
    gw.emit("arc.changed", { what: "journal", rootKey: LEAD, sessionKey: WORKER, divisionIds: [], entry: {} });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(treeReads(gw)).toBe(before + 1);
  });

  it("drops a new entry into its lane, while the first read lands settled", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    expect(document.querySelectorAll(".mk.new")).toHaveLength(0);
    gw.journal.unshift(entry(10, 0, WORKER, "completed", "Logo picked", { taskId: "logo" }));
    gw.emit("arc.changed", { what: "journal", rootKey: LEAD, sessionKey: WORKER, divisionIds: [BRAND], entry: {} });
    vi.advanceTimersByTime(1_000);
    await settle();
    const dropped = [...document.querySelectorAll(".mk.new")];
    expect(dropped.map((mark) => mark.getAttribute("aria-label"))).toEqual([`${clock(NOW)}, designer: Logo picked`]);
    expect(document.querySelector('.lane[data-lane="brand-4c2f9a1b"]')?.classList.contains("wrote")).toBe(true);
  });
});

describe("the way into a chat", () => {
  it("opens the chat that waits from Needs you, and the chat that wrote a mark, through the SDK's ask to the page", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const open = document.querySelector(".nd-card .ans button") as HTMLButtonElement;
    expect(open.textContent).toBe("Open the chat");
    // Its name says what it does; the note it belongs to describes it.
    expect(document.getElementById(open.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Which logo?");
    open.click();
    (document.querySelector('.lane[data-lane="brand-4c2f9a1b"] .mk') as HTMLButtonElement).click();
    (document.querySelector('.lane[data-lane=""] .mk') as HTMLButtonElement).click();
    expect(gw.openChat.mock.calls).toEqual([[WORKER], [WORKER], [LEAD]]);
  });
});

describe("the tab row", () => {
  const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const selected = () => tabs().find((tab) => tab.getAttribute("aria-selected") === "true");
  const press = (key: string) => (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  const panelOf = (tab: HTMLElement) => document.getElementById(tab.getAttribute("aria-controls") ?? "") as HTMLElement;

  it("opens on Now, with the pages to come beside it as one tab stop", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    expect(document.querySelector('[role="tablist"]')?.getAttribute("aria-label")).toBe("Arc pages");
    expect(tabs().map((tab) => tab.firstChild?.textContent)).toEqual(["Now", "Organization", "Activity", "Tasks", "Decisions", "Chats"]);
    expect(selected()?.id).toBe("tab-now");
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1, -1, -1]);
    expect(panelOf(tabs()[0]).hidden).toBe(false);
    expect(panelOf(tabs()[0]).contains(document.getElementById("stage"))).toBe(true);
    expect(tabs().slice(1).every((tab) => panelOf(tab).hidden && panelOf(tab).getAttribute("aria-labelledby") === tab.id)).toBe(true);
  });

  it("shows each page to come as a calm Coming soon in its own tab, by arrow, Home and End as by pointer", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    tabs()[0].focus();
    press("ArrowRight");
    expect(document.activeElement?.id).toBe("tab-organization");
    expect(selected()?.id).toBe("tab-organization");
    const panel = panelOf(selected() as HTMLElement);
    expect(panel.hidden).toBe(false);
    expect(panel.querySelector("h2")?.textContent).toBe("Coming soon");
    expect(panel.querySelector("p")?.textContent).toContain("every division and position");
    expect((document.getElementById("panel-now") as HTMLElement).hidden).toBe(true);
    press("End");
    expect(selected()?.id).toBe("tab-chats");
    press("ArrowRight");
    expect(selected()?.id).toBe("tab-now");
    press("ArrowLeft");
    expect(selected()?.id).toBe("tab-chats");
    press("Home");
    expect(selected()?.id).toBe("tab-now");
    tabs()[4].click();
    expect(selected()?.id).toBe("tab-decisions");
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([-1, -1, -1, -1, 0, -1]);
  });

  it("says the view to the page on each change of tab: the arc's chat, and the tab when it is not Now", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    expect(gw.setView).not.toHaveBeenCalled();
    tabs()[1].click();
    expect(gw.setView.mock.calls).toEqual([[`chat=${encodeURIComponent(LEAD)}&tab=organization`]]);
    tabs()[0].click();
    expect(gw.setView.mock.calls.at(-1)).toEqual([`chat=${encodeURIComponent(LEAD)}`]);
    // A click on the tab already shown is no change.
    tabs()[0].click();
    expect(gw.setView).toHaveBeenCalledTimes(2);
  });

  it("opens at the tab its address names, and on Now for one it does not know", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}&tab=organization`);
    await settle();
    expect(selected()?.id).toBe("tab-organization");
    clearArcLiveGlobals();
    start(`?chat=${encodeURIComponent(LEAD)}&tab=admin`);
    await settle();
    expect(selected()?.id).toBe("tab-now");
  });

  it("counts what runs, what waits on the operator (in red while anything does) and the arc's chats", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const count = (id: string) => document.querySelector(`#${id} .count`) as HTMLElement;
    expect([count("tab-tasks").textContent, count("tab-decisions").textContent, count("tab-chats").textContent]).toEqual(["2", "1", "2"]);
    expect(count("tab-decisions").classList.contains("quiet")).toBe(false);
    expect(count("tab-tasks").classList.contains("quiet")).toBe(true);
  });
});

describe("the lanes on their own", () => {
  type LanesView = { el: HTMLElement; update: (view: unknown) => void; step: (now: number, snap: boolean) => void; measure: (now: number) => void };

  /** Where a mark is drawn, from the left of its track: its minutes times the scale, slid by the picture's offset. */
  const drawnAt = (box: HTMLElement, mark: HTMLElement) => {
    const px = (name: string, el: HTMLElement) => parseFloat(el.style.getPropertyValue(name));
    return px("--t", mark) * px("--ppm", box) + px("--tx", box);
  };

  it("keep a mark at its own time when the picture's origin moves on, hours later", () => {
    runArcLiveScripts(["dom.js", "model.js", "timeline.js", "popover.js", "lanes.js"]);
    const lanes = (window as unknown as { ArcLiveLanes: { mount: (openChat: () => void) => LanesView } }).ArcLiveLanes.mount(() => {});
    document.body.appendChild(lanes.el);
    lanes.measure(NOW);
    const lane = { id: "", name: "Management chat", depth: 0, gap: false, running: [], waits: 0 };
    lanes.update({ lanes: [lane], marks: [{ id: 1, at: NOW - 5 * MIN, lane: "", kind: "run", major: false, who: "Lead", note: "x" }], threads: [], fresh: new Set(), now: NOW });
    const box = lanes.el.querySelector(".lanebox") as HTMLElement;
    const mark = lanes.el.querySelector(".mk") as HTMLElement;
    const nowx = parseFloat(box.style.getPropertyValue("--nowx"));
    const ppm = parseFloat(box.style.getPropertyValue("--ppm"));
    // The CSS values are written to fixed decimals, so the place is right to a tenth of a pixel.
    expect(drawnAt(box, mark)).toBeCloseTo(nowx - 5 * ppm, 1);
    const later = NOW + 7 * 60 * MIN;
    lanes.step(later, false);
    expect(drawnAt(box, mark)).toBeCloseTo(nowx - (7 * 60 + 5) * ppm, 1);
  });
});

function clock(ms: number) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

describe("the live arc app in the page's context", () => {
  const arcsRead = (gw: ReturnType<typeof fakeGateway>) =>
    gw.request.mock.calls.filter(([method, params]) => method === "arc.tree" && params.limit !== 1).map(([, params]) => params.sessionKey);

  it("shows the arc of the page's chat when its own address names none", async () => {
    const { gw } = startWithContext("", { projectId: "proj-a", sessionKey: WORKER });
    await settle();
    expect(arcsRead(gw)).toEqual([WORKER]);
  });

  it("keeps the arc its address names before the page's chat", async () => {
    const { gw } = startWithContext(`?chat=${encodeURIComponent("agent:main:other")}`, { projectId: "proj-a", sessionKey: WORKER });
    await settle();
    expect(arcsRead(gw)).toEqual(["agent:main:other"]);
  });

  it("still opens on the arc that wrote last when the page has no chat either", async () => {
    const { gw } = startWithContext("", { projectId: "proj-a", sessionKey: null });
    await settle();
    expect(arcsRead(gw)).toEqual([LEAD]);
  });

  it("reads the new project's arc when the person switches project, and lets the old one go", async () => {
    const { gw, change } = startWithContext(`?chat=${encodeURIComponent(LEAD)}`, { projectId: "proj-a", sessionKey: LEAD });
    await settle();
    expect(arcsRead(gw)).toEqual([LEAD]);
    change({ projectId: "proj-b", sessionKey: "agent:main:other" });
    await settle();
    expect(arcsRead(gw)).toEqual([LEAD, "agent:main:other"]);
    expect(text("#stage")).toContain("Other arc");
  });

  it("takes the first context the page sends as where it starts, not as a switch away from its address's arc", async () => {
    const { gw, change } = startWithContext(`?chat=${encodeURIComponent(LEAD)}`, null);
    await settle();
    change({ projectId: "proj-a", sessionKey: "agent:main:other" });
    await settle();
    expect(arcsRead(gw)).toEqual([LEAD]);
  });

  it("reads nothing again for a change of context that is not a project switch", async () => {
    const { gw, change } = startWithContext("", { projectId: "proj-a", sessionKey: WORKER });
    await settle();
    change({ projectId: "proj-a", sessionKey: "agent:main:other" });
    await settle();
    expect(arcsRead(gw)).toEqual([WORKER]);
  });

  it("is not drawn the old project's answer when a read was still on its way at the switch, not even for a moment", async () => {
    const STALE = "STALE-OLD-PROJECT";
    const gw = fakeGateway();
    const original = gw.request.getMockImplementation();
    let release: (() => void) | null = null;
    gw.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === "arc.tree" && params.sessionKey === LEAD && params.limit !== 1 && !release) {
        await new Promise<void>((resolve) => (release = resolve));
        return { ok: true, payload: { ...TREE, sessions: TREE.sessions.map((row) => ({ ...row, title: STALE, label: STALE })) } };
      }
      return original!(method, params);
    });
    const { change } = startWithContext(`?chat=${encodeURIComponent(LEAD)}`, { projectId: "proj-a", sessionKey: LEAD }, gw);
    await settle();
    change({ projectId: "proj-b", sessionKey: "agent:main:other" });
    await settle();
    // The new project's read waits behind the old one (the app reads one arc at a time), so the old answer lands first.
    let drawn = 0;
    const watch = new MutationObserver(() => {
      if (text("#stage").includes(STALE)) drawn += 1;
    });
    watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    (release as null | (() => void))?.();
    await settle();
    watch.disconnect();
    expect(drawn).toBe(0);
    expect(text("#stage")).not.toContain(STALE);
    expect(text("#stage")).toContain("Other arc");
  });
});
