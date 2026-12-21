import { beforeAll, describe, expect, it } from "vitest";
import { runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * The live arc's decisions (`model.js`, `timeline.js`, `layout.js`): which lanes, in what order and nesting, what each
 * entry looks like on its lane, how tasks become threads, the time scale, and what the page says when there is nothing.
 */

type Session = Record<string, unknown> & { key: string };
type Entry = Record<string, unknown> & { id: number; at: number; sessionKey: string; status: string };
type Lane = { id: string; name: string; depth: number; gap: boolean; running: string[]; faces: Array<{ agentId: string; name: string }>; waits: number };
type Thread = { key: string; lane: string; start: number; end: number | null; state: string; before: boolean; slot: number; sessionKey: string };
type Mark = { id: number; lane: string; kind: string; major: boolean; who: string };

type Row = { key: string; sessionKey: string; title: string; note: string; who: string; division: string };
type Model = {
  TOP: string;
  nameOf: (session?: Session | null, entry?: { who?: string } | null, divisionNames?: Map<string, string>) => string;
  shownName: (text: unknown) => string;
  divisionNamesOf: (tree: unknown) => Map<string, string>;
  lanesOf: (tree: unknown, waiting?: unknown[]) => Lane[];
  runningOf: (tree: unknown, entries: Entry[]) => Array<{ key: string; since: number | null; line: string; division: string; status: string }>;
  divisionName: (index: unknown, laneId: string, name?: string) => string;
  indexTree: (tree: unknown) => unknown;
  latestChatsOf: (tree: unknown, limit: number) => Array<{ key: string }>;
  feedOf: (tree: unknown, entries: Entry[], limit: number) => Array<{ id: number; who: string; division: string; sessionKey: string }>;
  holdsOf: (tree: unknown, waiting: unknown[]) => { blocked: Array<Row & { since: number }>; onHold: Array<Row & { since: number }> };
  titleOf: (entry: { headline?: string | null; note?: string } | null) => string;
};
type Timeline = {
  WINDOW_MIN: number;
  scaleFor: (width: number) => { ppm: number; nowx: number; windowMin: number };
  ticks: (from: number, to: number) => Array<{ at: number; label: boolean }>;
  timelineOf: (input: { tree: unknown; waitingItems?: unknown[]; entries: Entry[]; from: number; now: number }) => { marks: Mark[]; threads: Thread[] };
  slotThreads: (threads: Array<Omit<Thread, "slot">>, now: number) => Thread[];
};

let model: Model;
let timeline: Timeline;

beforeAll(() => {
  runArcLiveScripts(["dom.js", "model.js", "lanes.js", "lists.js"]);
  const w = window as unknown as { ArcLiveModel: Model; ArcLiveTimeline: Timeline };
  model = w.ArcLiveModel;
  timeline = w.ArcLiveTimeline;
});

const NOW = Date.parse("2026-11-23T12:00:00Z");
const MIN = 60_000;
const session = (key: string, extra: Record<string, unknown> = {}): Session => ({ key, parentKey: null, title: null, label: key, state: "done", halted: false, divisionId: null, role: null, statusLine: null, lastActiveAt: null, latestEntry: null, ...extra });
const division = (id: string, name: string, leadKey: string) => ({ id, name, leadKey, managerKeys: [leadKey], counts: {} });
let ids = 0;
const entry = (sessionKey: string, minAgo: number, status: string, extra: Record<string, unknown> = {}): Entry => ({ id: (ids += 1), at: NOW - minAgo * MIN, who: sessionKey, sessionKey, status, urgency: "routine", taskId: null, note: `${status} ${minAgo}`, divisions: [], runtime: false, ...extra });

/** An arc: a management chat, Arc (with UI and Runtime under it, through their leads' manager) and Platform. */
function tree() {
  return {
    rootKey: "main",
    truncated: false,
    sessions: [
      session("main", { title: "Launch", state: "running" }),
      session("arc-lead", { parentKey: "main", divisionId: "arc-1a2b3c", label: "Arc lead" }),
      session("ui-lead", { parentKey: "arc-lead", divisionId: "ui-0f8684", label: "UI manager", state: "running" }),
      session("designer", { parentKey: "ui-lead", divisionId: "ui-0f8684", label: "Designer", state: "running", lastActiveAt: new Date(NOW - 2 * MIN).toISOString() }),
      session("runtime-lead", { parentKey: "arc-lead", divisionId: "arc-1a2b3c", label: "Runtime manager", state: "running", halted: true }),
      session("platform-lead", { parentKey: "main", divisionId: "platform-9f8e7d", label: "Platform manager", lastActiveAt: new Date(NOW - MIN).toISOString() }),
    ],
    divisions: [
      division("arc-1a2b3c", "Arc", "arc-lead"),
      division("ui-0f8684", "UI", "ui-lead"),
      division("runtime-5d6e7f", "Runtime", "runtime-lead"),
      division("platform-9f8e7d", "Platform", "platform-lead"),
    ],
  };
}

describe("the lanes", () => {
  it("put the management chat first, then each division with the ones under it, in the order the tree meets them", () => {
    const lanes = model.lanesOf(tree());
    expect(lanes.map((lane) => [lane.name, lane.depth])).toEqual([
      ["Launch", 0],
      ["Arc", 0],
      ["UI", 1],
      ["Runtime", 1],
      ["Platform", 0],
    ]);
    // A gap opens a group: after the management chat, and before a division with others under it.
    expect(lanes.filter((lane) => lane.gap).map((lane) => lane.name)).toEqual(["Arc"]);
  });

  it("show who is working on each, a halted chat not among them", () => {
    const lanes = model.lanesOf(tree());
    expect(lanes.find((lane) => lane.name === "UI")?.running).toEqual(["UI manager", "Designer"]);
    expect(lanes.find((lane) => lane.name === "Arc")?.running).toEqual([]);
    expect(lanes[0].running).toEqual(["Launch"]);
  });

  // Frank, 25 Nov 2026: the agents' own faces, not letters. A lane draws each working chat's agent's picture.
  it("give each chat working on a lane its face: its agent, else its key's agent, and the name it is drawn for", () => {
    const t = tree();
    t.sessions[3] = { ...t.sessions[3], agentId: "designer-bot" };
    t.sessions.push(session("agent:ui-bot:subagent:helper", { parentKey: "ui-lead", divisionId: "ui-0f8684", label: "UI helper", state: "running" }));
    expect(model.lanesOf(t).find((lane) => lane.name === "UI")?.faces).toEqual([
      { agentId: "", name: "UI manager" },
      { agentId: "designer-bot", name: "Designer" },
      { agentId: "ui-bot", name: "UI helper" },
    ]);
    expect(model.lanesOf(t).find((lane) => lane.name === "Arc")?.faces).toEqual([]);
  });

  it("count what waits on each, a chat in no division on the management chat's", () => {
    const lanes = model.lanesOf(tree(), [
      { id: 1, sessionKey: "designer", divisionId: "ui-0f8684" },
      { id: 2, sessionKey: "designer", divisionId: "ui-0f8684" },
      { id: 3, sessionKey: "someone-unknown", divisionId: null },
    ]);
    expect(lanes.map((lane) => lane.waits)).toEqual([1, 0, 2, 0, 0]);
  });

  it("draw two divisions whose leads sit in each other's flat, never in a loop", () => {
    const loop = {
      sessions: [session("a", { divisionId: "b-111111" }), session("b", { divisionId: "a-222222" })],
      divisions: [division("a-222222", "A", "a"), division("b-111111", "B", "b")],
    };
    const names = model.lanesOf(loop).map((lane) => lane.name);
    expect(names.sort()).toEqual(["A", "B", "Management chat"]);
  });

  it("are only the management chat's when the arc has no divisions yet, named after the arc's own chat", () => {
    expect(model.lanesOf({ rootKey: "main", sessions: [session("main", { title: "Launch" })], divisions: [] }).map((lane) => lane.name)).toEqual(["Launch"]);
    // With no top chat in the read, the lane keeps its plain name.
    expect(model.lanesOf({ sessions: [session("main")], divisions: [] }).map((lane) => lane.name)).toEqual(["Management chat"]);
    expect(model.lanesOf(null).map((lane) => lane.name)).toEqual(["Management chat"]);
  });
});

describe("the marks and threads", () => {
  const from = NOW - 35 * MIN;

  it("put a mark per entry inside the window on its division's lane, and read it by its status", () => {
    const entries = [
      entry("designer", 1, "waiting", { id: 501 }),
      entry("designer", 2, "waiting"),
      entry("designer", 3, "completed"),
      entry("designer", 4, "failed"),
      entry("designer", 5, "blocked", { urgency: "major" }),
      entry("designer", 6, "stopped"),
      entry("designer", 7, "active", { runtime: true }),
      entry("designer", 8, "active"),
      entry("designer", 50, "active"),
    ];
    const { marks } = timeline.timelineOf({ tree: tree(), waitingItems: [{ id: 501 }], entries, from, now: NOW });
    expect(marks.map((mark) => mark.kind)).toEqual(["q", "warn", "done", "bad", "block", "stop", "start", "run"]);
    expect(new Set(marks.map((mark) => mark.lane))).toEqual(new Set(["ui-0f8684"]));
    expect(marks.find((mark) => mark.kind === "block")?.major).toBe(true);
    expect(marks[0].who).toBe("Designer");
  });

  it("put an entry of a chat the tree does not hold on the division it names, else on the management chat's", () => {
    const entries = [entry("gone", 1, "active", { divisions: ["platform-9f8e7d"] }), entry("gone", 2, "active", { divisions: ["no-such-1234ab"] })];
    expect(timeline.timelineOf({ tree: tree(), entries, from, now: NOW }).marks.map((mark) => mark.lane)).toEqual(["platform-9f8e7d", model.TOP]);
  });

  it("run a task from its first entry and close it at the entry that ends it", () => {
    const entries = [entry("designer", 2, "completed", { taskId: "logo" }), entry("designer", 9, "active", { taskId: "logo" }), entry("designer", 20, "active", { taskId: "logo" })];
    const [thread] = timeline.timelineOf({ tree: tree(), entries, from, now: NOW }).threads.filter((t) => !t.before);
    expect([thread.start, thread.end, thread.state]).toEqual([NOW - 20 * MIN, NOW - 2 * MIN, "done"]);
  });

  it("keep a task open to now while it waits, and give a chat's runs (which name no task) one thread each", () => {
    const entries = [
      entry("designer", 1, "waiting", { taskId: "pick" }),
      entry("designer", 5, "active", { taskId: "pick" }),
      entry("ui-lead", 3, "active", { runtime: true }),
      entry("ui-lead", 10, "completed", { runtime: true }),
      entry("ui-lead", 25, "active", { runtime: true }),
    ];
    const threads = timeline.timelineOf({ tree: tree(), entries, from, now: NOW }).threads;
    const pick = threads.find((t) => t.key.startsWith("t:pick"));
    expect([pick?.end, pick?.state]).toEqual([null, "wait"]);
    const runs = threads.filter((t) => t.key.startsWith("s:agent") || t.key.startsWith("s:ui-lead"));
    expect(runs.map((t) => [t.start, t.end])).toEqual([
      [NOW - 25 * MIN, NOW - 10 * MIN],
      [NOW - 3 * MIN, null],
    ]);
  });

  it("draw no thread for a task that began and ended in one entry", () => {
    const threads = timeline.timelineOf({ tree: tree(), entries: [entry("platform-lead", 4, "completed", { taskId: "once" })], from, now: NOW }).threads;
    expect(threads.some((t) => t.key.startsWith("t:once"))).toBe(false);
  });

  it("give a chat running now with no open thread one from the window's start, since its run began before", () => {
    const threads = timeline.timelineOf({ tree: tree(), entries: [], from, now: NOW }).threads;
    // Launch, the UI manager and the designer run; the Runtime manager is halted.
    expect(threads.map((t) => [t.sessionKey, t.start, t.before])).toEqual([
      ["main", from, true],
      ["ui-lead", from, true],
      ["designer", from, true],
    ]);
  });

  it("put a thread that overlaps another on its lane at the lane's head, so the two never blend", () => {
    const base = { state: "run", before: false, sessionKey: "x" };
    const slots = timeline.slotThreads(
      [
        { ...base, key: "a", lane: "ui", start: NOW - 20 * MIN, end: null },
        { ...base, key: "b", lane: "ui", start: NOW - 10 * MIN, end: NOW - 5 * MIN },
        { ...base, key: "c", lane: "ui", start: NOW - 4 * MIN, end: null },
        { ...base, key: "d", lane: "arc", start: NOW - 10 * MIN, end: null },
      ],
      NOW,
    );
    expect(slots.map((t) => [t.key, t.slot])).toEqual([
      ["a", 0],
      ["b", 1],
      ["d", 0],
      ["c", 1],
    ]);
  });
});

describe("the time scale", () => {
  it("shows the last thirty minutes whatever the width, now most of the way across", () => {
    const wide = timeline.scaleFor(600);
    expect(wide.nowx).toBe(516);
    expect(wide.nowx / wide.ppm).toBeCloseTo(timeline.WINDOW_MIN);
    const narrow = timeline.scaleFor(250);
    expect(narrow.nowx).toBe(205);
    expect(narrow.nowx / narrow.ppm).toBeCloseTo(timeline.WINDOW_MIN);
  });

  it("never draws a scale for a track not laid out yet", () => {
    expect(timeline.scaleFor(0).ppm).toBeGreaterThan(0);
  });

  it("ticks every five minutes on the clock and labels the tens", () => {
    const from = Date.parse("2026-11-23T11:52:00Z");
    const ticks = timeline.ticks(from, from + 20 * MIN);
    expect(ticks.map((t) => [new Date(t.at).toISOString().slice(11, 16), t.label])).toEqual([
      ["11:55", false],
      ["12:00", true],
      ["12:05", false],
      ["12:10", true],
    ]);
  });
});

describe("the lists", () => {
  it("list the chats running now, the one that spoke last first, with when its run started", () => {
    const running = model.runningOf(tree(), [entry("designer", 12, "active", { runtime: true }), entry("designer", 40, "active", { runtime: true })]);
    expect(running.map((r) => [r.key, r.since])).toEqual([
      ["designer", NOW - 12 * MIN],
      ["main", null],
      ["ui-lead", null],
    ]);
  });

  // Arc lead, 25 Nov 2026 15:29: Running now showed notes and status lines ("#279 is green at 74224f1f10…").
  // The Arc lead, 25 Nov 2026 17:18: a card under current work still carried yesterday's headline.
  it("say what a running chat is doing: its own plain status line, else a plain headline from this run, never an older one", () => {
    const shown = (sessions: Record<string, unknown>, entries: Entry[]) => {
      const t = tree();
      t.sessions = t.sessions.map((s) => (s.key === "designer" ? { ...s, ...sessions } : s));
      return model.runningOf(t, entries).find((r) => r.key === "designer")?.line;
    };
    // A status line with a commit or a PR's address is not plain, and the tree's latest entry is no source: it may be a day old.
    const busy = { statusLine: "Draft PR 1p-dev/arc#303 (head e7f6c48edb)", latestEntry: { id: 90, at: NOW - 26 * 60 * MIN, status: "active", headline: "Security: one inside rule (#208)", note: "#279 is green at 74224f1f10." } };
    expect(shown(busy, [])).toBe("");
    expect(shown(busy, [entry("designer", 1, "active", { headline: "Logo for the launch page", note: "#279 is green." }), entry("designer", 5, "active", { headline: "Older task" })])).toBe("Logo for the launch page");
    // The chat's own status line leads when it is plain: it is the chat's word on what it does now.
    expect(shown({ ...busy, statusLine: "#321 quiet scroll bars: full run going" }, [entry("designer", 1, "active", { headline: "Arc skills redesign" })])).toBe("#321 quiet scroll bars: full run going");
    // A headline written before this run's start is not this run's.
    expect(shown(busy, [entry("designer", 2, "active", { runtime: true }), entry("designer", 9, "active", { headline: "Yesterday's task" })])).toBe("");
    // A headline that carries a generated id is no plain headline; the runtime's own rows are not the chat's words.
    expect(shown(busy, [entry("designer", 1, "active", { headline: "Fix for 74224f1f10" })])).toBe("");
    expect(shown(busy, [entry("designer", 1, "active", { runtime: true, headline: "Run started" })])).toBe("");
  });

  // The Arc lead, 25 Nov 2026 17:18: finished cards showed in Running now. A coding harness's run stays "running" for
  // its whole life, so its latest entry says whether its work is done.
  it("leave out a running chat whose latest entry ended its work, until its next start row or entry of work", () => {
    const keys = (latestEntry: Record<string, unknown>, entries: Entry[] = []) => {
      const t = tree();
      t.sessions = t.sessions.map((s) => (s.key === "designer" ? { ...s, latestEntry } : s));
      return model.runningOf(t, entries).map((r) => [r.key, r.status]);
    };
    for (const status of ["completed", "stopped", "failed"]) expect(keys({ id: 1, at: NOW - 5 * MIN, status })).toEqual([["main", "active"], ["ui-lead", "active"]]);
    // Its next start row brings it back, working.
    expect(keys({ id: 1, at: NOW - 5 * MIN, status: "completed" }, [entry("designer", 2, "active", { runtime: true })])).toEqual([
      ["designer", "active"],
      ["main", "active"],
      ["ui-lead", "active"],
    ]);
    // A start row from before it finished does not.
    expect(keys({ id: 1, at: NOW - 5 * MIN, status: "completed" }, [entry("designer", 9, "active", { runtime: true })]).map(([key]) => key)).toEqual(["main", "ui-lead"]);
    // Work it is doing, or waiting on, keeps it running.
    expect(keys({ id: 1, at: NOW - 5 * MIN, status: "waiting" })[0]).toEqual(["designer", "waiting"]);
  });

  // Frank, 25 Nov 2026 17:18: "'running now' card swaps ... are the transitions" that moved what was below.
  it("keep each running card in its slot, put a chat that comes in where one went, and keep the more line's room", () => {
    const lists = (window as unknown as { ArcLiveLists: { mountRunning: (open: () => void) => { el: HTMLElement; update: (list: unknown[], max: number, at: number) => void } } }).ArcLiveLists;
    const running = lists.mountRunning(() => {});
    const item = (key: string) => ({ key, name: key, role: "worker", division: "UI", line: `${key} line`, status: "active", since: null, active: 0 });
    const slots = () => [...running.el.querySelectorAll(".rr-slot")] as HTMLElement[];
    const shown = () => slots().map((slot) => slot.querySelector(".rr")?.getAttribute("aria-label"));
    const more = running.el.querySelector(".rr-more") as HTMLElement;
    running.update(["a", "b", "c", "d", "e", "f", "g", "h"].map(item), 6, NOW);
    expect(shown()).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect([more.hidden, more.style.visibility, more.textContent]).toEqual([false, "", "And 2 more running."]);
    const before = slots();
    const cardB = before[1].querySelector(".rr");
    // g spoke last and f fell out of the six: g takes f's slot, and every other card stays where it was.
    running.update(["g", "a", "b", "c", "d", "e", "f", "h"].map(item), 6, NOW);
    expect(shown()).toEqual(["a", "b", "c", "d", "e", "g"]);
    expect(slots()).toEqual(before);
    expect(slots()[1].querySelector(".rr")).toBe(cardB);
    // Six in all: the line says nothing but keeps its room, so one more or one fewer moves nothing.
    running.update(["a", "b", "c", "d", "e", "g"].map(item), 6, NOW);
    expect([more.hidden, more.style.visibility, more.textContent]).toEqual([false, "hidden", ""]);
    // Fewer than six: the slot of the one that went goes, the rest keep theirs.
    running.update(["a", "b", "d", "e", "g"].map(item), 6, NOW);
    expect(shown()).toEqual(["a", "b", "d", "e", "g"]);
    expect(more.hidden).toBe(true);
  });

  it("name a row's division in words, nothing for the management chat's lane or a lead its name already places", () => {
    const index = model.indexTree(tree());
    expect(model.divisionName(index, "ui-0f8684", "Designer")).toBe("UI");
    expect(model.divisionName(index, model.TOP, "Launch")).toBe("");
    expect(model.divisionName(index, "ui-0f8684", "UI lead")).toBe("");
    expect(model.divisionName(index, "ui-0f8684", "UI")).toBe("");
    // Only the division's own name or its lead's: a chat whose name merely starts with it keeps it.
    expect(model.divisionName(index, "ui-0f8684", "UI review")).toBe("UI");
  });

  it("list the chats that spoke last, newest first, and leave out one that never spoke", () => {
    expect(model.latestChatsOf(tree(), 4).map((c) => c.key)).toEqual(["platform-lead", "designer"]);
    expect(model.latestChatsOf(tree(), 1).map((c) => c.key)).toEqual(["platform-lead"]);
  });

  it("name a chat with no title by a label that is not a key, else its description, else its first line, else its agent's chat", () => {
    const untitled = session("agent:record-keeper:subagent:rk", { agentId: "record-keeper", description: null, firstLine: null });
    expect(model.nameOf({ ...untitled, label: "ui-records", description: "Keeps records" })).toBe("ui-records");
    expect(model.nameOf({ ...untitled, description: "Keeps the arc's records.", firstLine: "Write it up" })).toBe("Keeps the arc's records.");
    expect(model.nameOf({ ...untitled, firstLine: "Write up the login decision" })).toBe("Write up the login decision");
    expect(model.nameOf(untitled)).toBe("record-keeper chat");
    // A tree session is named by the tree even when its entry's `who` says otherwise.
    expect(model.nameOf(untitled, { who: "someone else" })).toBe("record-keeper chat");
    // A chat the tree does not hold: its entry's `who`, else the agent from `entry.sessionKey`, never a raw key.
    expect(model.nameOf(null, { who: "Release helper" })).toBe("Release helper");
    expect(model.nameOf(null, { who: "agent:main:gone" })).toBe("Unnamed chat");
    expect(model.nameOf(null, { who: "agent:arc-coder:acp:30754128-01cc-49a1-a6fa-58dd4c14cb1e", sessionKey: "agent:arc-coder:acp:30754128-01cc-49a1-a6fa-58dd4c14cb1e" } as { who?: string })).toBe("arc-coder");
    expect(model.nameOf(null, { who: "team-chat-ops-manager-89d554ad", sessionKey: "agent:daedalus:subagent:a2a-d93f5874-7eca-46cf-a22a-057828e07d80" } as { who?: string })).toBe("daedalus");
  });

  it("name each journal entry's writer and division, keep the chat it opens, and keep to the length asked", () => {
    const feed = model.feedOf(tree(), [entry("designer", 1, "active"), entry("main", 2, "active"), entry("designer", 3, "active")], 2);
    // The key is the entry's own chat: its note opens that chat, and its face is that chat's agent's.
    expect(feed.map((f) => [f.who, f.division, f.sessionKey])).toEqual([
      ["Designer", "UI", "designer"],
      ["Launch", "", "main"],
    ]);
  });

  it("put what is blocked apart from what waits on someone, each the newest first, titled by its first sentence", () => {
    const holds = model.holdsOf(tree(), [
      { id: 1, taskId: "font", sessionKey: "designer", status: "waiting", note: "Which font? The brand book has two.", since: NOW - 5 * MIN },
      { id: 2, taskId: "key", sessionKey: "designer", status: "blocked", note: "No key for the shop", since: NOW - 3 * MIN },
      { id: 3, taskId: "dns", sessionKey: "platform-lead", status: "waiting", note: "Waiting on DNS.", since: NOW - 30 * MIN },
      { id: 4, taskId: null, sessionKey: "agent:main:gone", label: "Release helper", divisionId: "platform-9f8e7d", status: "blocked", note: "Release frozen.", since: NOW - 40 * MIN },
    ]);
    expect(holds.blocked.map((row) => [row.title, row.who, row.division])).toEqual([
      ["No key for the shop", "Designer", "UI"],
      ["Release frozen.", "Release helper", "Platform"],
    ]);
    expect(holds.onHold.map((row) => [row.title, row.note])).toEqual([
      ["Which font?", "Which font? The brand book has two."],
      ["Waiting on DNS.", "Waiting on DNS."],
    ]);
  });

  // Frank, 25 Nov 2026 15:28: rows titled "#254 green at edfaa939b3 (runner-3: …" and "PR #251 at 2be4629e91 (on main …".
  it("title what is held up in plain words: the headline, else a first sentence with no id, else the chat", () => {
    const holds = model.holdsOf(tree(), [
      { id: 1, taskId: "a", sessionKey: "designer", status: "waiting", headline: "Logo review", note: "Merged at 74224f1f10.", since: NOW - MIN },
      { id: 2, taskId: "b", sessionKey: "designer", status: "waiting", headline: "Fix in 1p-dev/arc#303", note: "Wordmark drawn. Head e7f6c48edb.", since: NOW - 2 * MIN },
      { id: 3, taskId: "pr", sessionKey: "designer", status: "waiting", note: "PR #251 at 2be4629e91 (on main a1b17cd16d): tsgo and lint.", since: NOW - 3 * MIN },
    ]);
    expect(holds.onHold.map((row) => [row.title, row.who])).toEqual([
      ["Logo review", "Designer"],
      ["Wordmark drawn.", "Designer"],
      ["Designer", "Designer"],
    ]);
  });
});

describe("the names", () => {
  // Frank, 25 Nov 2026: nothing that reaches him shows an id. A lead's label is its division's id and its role.
  it("read a lead's label as its division's name and its role, the tree's name before the id's own start", () => {
    const names = model.divisionNamesOf({ divisions: [division("brand-4c2f9a1b0000", "Launch design", "x")] });
    const lead = (label: string) => session("agent:main:lead", { agentId: "main", label });
    expect(model.nameOf(lead("brand-4c2f9a1b0000:lead"), null, names)).toBe("Launch design lead");
    expect(model.nameOf(lead("brand-4c2f9a1b0000:manager"), null, names)).toBe("Launch design manager");
    // A division the tree does not name: the readable start of its id.
    expect(model.nameOf(lead("team-ops-abcdef012345:lead"))).toBe("Team ops lead");
    // A title still comes first; a chat the tree does not hold is read the same way from its entry.
    expect(model.nameOf({ ...lead("brand-4c2f9a1b0000:lead"), title: "Brand desk" }, null, names)).toBe("Brand desk");
    expect(model.nameOf(null, { who: "brand-4c2f9a1b0000:lead" }, names)).toBe("Launch design lead");
  });

  it("never show a generated id: a label with a run of eight or more hex digits gives way to the next name", () => {
    const team = session("agent:ops:team", { agentId: "ops", label: "team-chat-ops-manager-89d554ad", description: null, firstLine: null });
    expect(model.nameOf(team)).toBe("ops chat");
    expect(model.nameOf({ ...team, description: "Ops team chat" })).toBe("Ops team chat");
    expect(model.nameOf(null, { who: "team-chat-ops-manager-89d554ad" })).toBe("Unnamed chat");
    // Eight is the line, and an id has a letter in it: a short code, or a date (Ada, 25 Nov 2026), is a name.
    expect(["ops-abcdef012345", "run_89d554ad.log", "ui-0f8684", "deploy-20261125", "Q4 plan"].map((text) => model.shownName(text))).toEqual(["", "", "ui-0f8684", "deploy-20261125", "Q4 plan"]);
  });
});

describe("a row's short title", () => {
  it("is the headline, else the note's first sentence, cut at a word near 60 characters, never mid-word", () => {
    expect(model.titleOf({ headline: " Shipped ", note: "Long note." })).toBe("Shipped");
    expect(model.titleOf({ note: "Short one. And more after it." })).toBe("Short one.");
    const long = model.titleOf({ note: "Box whole-tree flakes fixed: cause CPU oversubscription on the runners and the cure" });
    expect(long).toBe("Box whole-tree flakes fixed: cause CPU oversubscription on…");
    // One word longer than the room is cut where the room ends.
    expect(model.titleOf({ note: "a".repeat(80) })).toBe("a".repeat(59) + "…");
  });
});
