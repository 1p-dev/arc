import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, arcLiveScripts, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * The live arc app (`runtime/assets/apps/arc-live/`), run against a fake SDK: its four tabs (Organization, Activity,
 * Tasks, Decisions) with no Now tab and no operator-request answering controls anywhere, Activity carrying the division
 * timeline at the top, Tasks carrying Running now and Blocked and on hold at the top, titles and marks that open their
 * chat, names that never show an id, agents' own faces, `?tab=` and `single=1` addressing, and `?tab=now` landing on
 * Activity.
 */

const LEAD = "agent:main:lead";
const WORKER = "agent:main:worker-1";
/** A tree whose only journal rows are the runtime's: a harness main started that wrote nothing itself. */
const QUIET = "agent:main:quiet";
/** An arc whose top chat has no title and no label: what names it is the first line of its first message. */
const UNTITLED = "agent:writer:untitled";
/** An arc whose top chat is a division's lead, known by its label (`<division id>:lead`), beside a chat whose label is generated. */
const NAMED = "agent:main:named";
const BRAND_ID = "brand-4c2f9a1b0000";
const OPS_TEAM = "agent:ops:team-chat";
/** An arc whose top chat has only keys to be named by. */
const KEYED = "agent:main:keyed";
/** An arc whose top chat is the Operations lead, known only by its label. */
const OPS_ARC = "agent:main:ops-lead";
const BRAND = "brand-4c2f9a1b";
const NOW = Date.parse("2026-11-23T12:00:00Z");
const MIN = 60_000;

const TREE = {
  ok: true,
  rootKey: LEAD,
  truncated: false,
  divisions: [{ id: BRAND, name: "Brand", leadKey: WORKER, managerKeys: [WORKER], counts: { sessions: 1, managers: 1, workers: 0, running: 1 } }],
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
      // At work: a running chat whose latest entry finished its work is done, not running (Running now leaves it out).
      latestEntry: { id: 3, at: NOW - 3 * MIN, kind: "event", status: "active", taskId: "t1", note: "<img src=x onerror=alert(1)>" },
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

/** What `arc.needs` answers for a question the designer asked the operator through the inbox. */
const QUESTION = {
  id: "req-logo",
  sessionKey: WORKER,
  label: "designer",
  divisionId: BRAND,
  divisionName: "Brand",
  question: "Which logo should the launch page use?",
  context: "I recommend the wordmark. With no answer the placeholder stays.",
  options: ["Wordmark", "Monogram"],
  urgency: "critical",
  since: NOW - 4 * MIN,
  deadline: NOW + 30 * MIN,
};

function fakeGateway(
  opts: { waiting?: unknown[]; needs?: unknown[]; pages?: number; pageMinutes?: number; recent?: string[] } = {},
) {
  const events: Record<string, Array<(payload: unknown) => void>> = {};
  const journal = [
    entry(9, 4, WORKER, "waiting", "Which logo?", { taskId: "logo" }),
    entry(8, 6, WORKER, "active", "<img src=x onerror=alert(1)>", { taskId: "logo", headline: "<b>bold</b> claims <img src=x onerror=alert(2)>" }),
    entry(7, 12, LEAD, "active", "Planning the launch"),
  ];
  const waiting = opts.waiting ?? [{ id: 9, taskId: "logo", sessionKey: WORKER, note: "Which logo?", label: "designer", divisionId: BRAND, divisionName: "Brand", status: "waiting", urgency: "major", since: NOW - 4 * MIN }];
  const needs = opts.needs ?? [QUESTION];
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "journal.query" && params.sessionKey) {
      const page = params.cursor ? Number(params.cursor) : 0;
      const pages = opts.pages ?? 1;
      return { ok: true, payload: { ok: true, entries: page === 0 ? journal : [entry(100 + page, 20 + page * (opts.pageMinutes ?? 5), LEAD, "active", `Page ${page}`)], nextCursor: page + 1 < pages ? String(page + 1) : null } };
    }
    if (method === "journal.query" && opts.recent) return { ok: true, payload: { ok: true, entries: opts.recent.map((root) => ({ arc: root, rootKey: root })) } };
    if (method === "journal.query") {
      const entries = [{ arc: LEAD, rootKey: LEAD }, { arc: "agent:main:other", rootKey: "agent:main:other" }, { arc: LEAD }];
      // The journal leaves the runtime's own rows out unless a read asks for them.
      return { ok: true, payload: { ok: true, entries: params.runtime === true ? [...entries, { arc: null, rootKey: QUIET, runtime: true }] : entries } };
    }
    if (method === "arc.tree" && params.sessionKey === UNTITLED) {
      const top = { ...TREE.sessions[0], key: UNTITLED, agentId: "writer", title: null, label: UNTITLED, description: null, firstLine: "Draft the launch post" };
      return { ok: true, payload: { ok: true, rootKey: UNTITLED, divisions: [], sessions: [top] } };
    }
    if (method === "arc.tree" && params.sessionKey === NAMED) {
      const top = { ...TREE.sessions[0], key: NAMED, agentId: "main", title: null, label: `${BRAND_ID}:lead`, description: null, firstLine: null, divisionId: BRAND_ID, divisionName: "Brand" };
      const team = { ...TREE.sessions[1], key: OPS_TEAM, parentKey: NAMED, agentId: "ops", label: "team-chat-ops-manager-89d554ad", description: null, firstLine: null, divisionId: BRAND_ID, latestEntry: null };
      const divisions = [{ id: BRAND_ID, name: "Brand", leadKey: NAMED, managerKeys: [NAMED], counts: {} }];
      return { ok: true, payload: { ok: true, rootKey: NAMED, divisions, sessions: [top, team] } };
    }
    if (method === "arc.tree" && params.sessionKey === KEYED) {
      const top = { ...TREE.sessions[0], key: KEYED, agentId: "main", title: KEYED, label: KEYED, description: null, firstLine: null };
      return { ok: true, payload: { ok: true, rootKey: KEYED, divisions: [], sessions: [top] } };
    }
    if (method === "arc.tree" && params.sessionKey === OPS_ARC) {
      const top = { ...TREE.sessions[0], key: OPS_ARC, agentId: "main", title: null, label: "ops-abcdef012345:lead", description: null, firstLine: null, divisionId: "ops-abcdef012345", divisionName: "Operations" };
      const divisions = [{ id: "ops-abcdef012345", name: "Operations", leadKey: OPS_ARC, managerKeys: [OPS_ARC], counts: {} }];
      return { ok: true, payload: { ok: true, rootKey: OPS_ARC, divisions, sessions: [top] } };
    }
    if (method === "arc.tree" && params.sessionKey === QUIET) {
      return { ok: true, payload: { ok: true, rootKey: QUIET, sessions: [{ ...TREE.sessions[0], key: QUIET, title: "Quiet chat" }] } };
    }
    if (method === "arc.tree" && params.sessionKey === "agent:main:other") {
      return { ok: true, payload: { ok: true, rootKey: "agent:main:other", divisions: [], sessions: [{ ...TREE.sessions[0], key: "agent:main:other", title: "Other arc" }] } };
    }
    if (method === "arc.tree") return { ok: true, payload: params.limit === 1 ? { ...TREE, sessions: TREE.sessions.slice(0, 1) } : TREE };
    if (method === "arc.waiting") return { ok: true, payload: { ok: true, rootKey: LEAD, truncated: false, items: waiting } };
    if (method === "arc.needs") return { ok: true, payload: { ok: true, rootKey: LEAD, truncated: false, items: needs } };
    if (method === "arc.records.list") return { ok: true, payload: { ok: true, items: [], total: 0, totals: {}, sections: { open: 0, waiting: 0, blocked: 0, done: 0 }, divisions: {}, truncated: false } };
    return { ok: false, error: { code: "UNKNOWN", message: "unknown" } };
  });
  return {
    request,
    journal,
    needs,
    openChat: vi.fn(),
    open: vi.fn(),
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

/** The app at this address over a fake gateway; `scripts` runs only those of its scripts (all the page loads by default). */
function start(search: string, gw = fakeGateway(), scripts?: string[]) {
  window.history.replaceState(null, "", `/${search}`);
  document.body.innerHTML = new DOMParser().parseFromString(arcLiveFile("index.html"), "text/html").body.innerHTML;
  (window as unknown as { PlayerOne: unknown }).PlayerOne = { connect: () => Promise.resolve(gw) };
  runArcLiveScripts(scripts);
  return gw;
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
  document.documentElement.removeAttribute("data-single");
  clearArcLiveGlobals();
});

describe("the live arc app", () => {
  it("names only scripts it has", () => {
    const named = arcLiveScripts({ shipped: true });
    expect(named.length).toBeGreaterThan(5);
    for (const name of named) expect(() => arcLiveFile(name)).not.toThrow();
  });

  // An app holds at most `APP_MAX_FILES` files (`runtime/src/apps/app-files.ts`), and `apps.copy` refuses one with more,
  // so a new file of Live arc's must leave room for itself.
  it("holds no more files than an app may, so it can still be copied into a project", () => {
    const limits = readFileSync(path.join(process.cwd(), "../runtime/src/apps/app-files.ts"), "utf8");
    const most = Number(/export const APP_MAX_FILES = (\d+);/.exec(limits)?.[1]);
    expect(most).toBeGreaterThan(0);
    expect(readdirSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live")).length).toBeLessThanOrEqual(most);
  });

  it("shows the arc it was opened with: lanes at the top of Activity, Running now on Tasks, and no Needs you or answering controls anywhere", async () => {
    const gw = start(`?chat=${encodeURIComponent(WORKER)}`);
    await settle();
    expect(gw.request).toHaveBeenCalledWith("arc.tree", { sessionKey: WORKER, limit: 300 });
    expect(gw.request).toHaveBeenCalledWith("arc.waiting", { sessionKey: WORKER, limit: 50 });
    expect(gw.request).toHaveBeenCalledWith("arc.needs", { sessionKey: WORKER, limit: 50 });
    // The whole tree's journal, superseded entries and the runtime's own rows included, for the marks and threads.
    expect(gw.request).toHaveBeenCalledWith("journal.query", { sessionKey: WORKER, scope: "tree", history: true, runtime: true, limit: 100 });
    expect(text("#arc-title")).toBe("Lead chat");
    // The lane of the chats in no division is named after the arc's own chat, never by a stand-in (Arc lead, 25 Nov 2026).
    const activityPanel = document.getElementById("panel-activity") as HTMLElement;
    const tasksPanel = document.getElementById("panel-tasks") as HTMLElement;
    expect([...activityPanel.querySelectorAll(".lane .nm")].map((n) => n.textContent)).toEqual(["Lead chat", "Brand"]);
    expect(activityPanel.querySelectorAll(".mk")).toHaveLength(3);
    expect(activityPanel.querySelector('.lane[data-lane="brand-4c2f9a1b"] .mk.q')?.getAttribute("aria-label")).toContain("designer: Which logo?");
    // Running now sits at the top of Tasks, once only.
    expect([...tasksPanel.querySelectorAll(".rr h3")].map((n) => n.textContent)).toEqual(["Lead chat", "designer"]);
    expect(document.querySelectorAll(".lanes-sec")).toHaveLength(1);
    expect(document.querySelectorAll(".tk-running")).toHaveLength(1);
    expect(document.querySelectorAll(".tk-holds")).toHaveLength(1);
    // No Now tab, no Needs you card, no Write to the arc card, no answer controls anywhere in Live arc.
    expect(document.querySelectorAll(".nd-card, .rc-wait, .msg-card, .ans-area, .ni, .opt, .jump")).toHaveLength(0);
    expect(["ArcLiveNeeds", "ArcLiveQuestion", "ArcLiveLayout"].filter((name) => name in window)).toEqual([]);
    expect(text("#live-text")).toBe("Live · last entry 4 min ago");
  });

  it("writes agents' words as text, never as markup", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    // The only pictures are the agents' faces, from Arc's own avatars: the note's <img> is text.
    const pictures = [...document.querySelectorAll("img")];
    expect(pictures.length).toBeGreaterThan(0);
    for (const img of pictures) expect([img.parentElement?.classList.contains("av"), img.getAttribute("src")]).toEqual([true, "/__avatars__/main"]);
    expect([...document.querySelectorAll("b")].some((b) => b.textContent === "bold")).toBe(false);
    // The designer's own status line, which leads its card, as text.
    expect(text(".rows")).toContain("<b>bold</b> claims");
  });

  it("names an arc whose top chat has no title by its first line, never by its key or as Unnamed chat", async () => {
    start(`?chat=${encodeURIComponent(UNTITLED)}`);
    await settle();
    expect(text("#arc-title")).toBe("Draft the launch post");
  });

  it("names the page by its top chat's agent when every name the chat has is a key, never by the key", async () => {
    start(`?chat=${encodeURIComponent(KEYED)}`);
    await settle();
    expect(text("#arc-title")).toBe("main chat");
  });

  // Frank, 25 Nov 2026: nothing that reaches him shows an id. A lead's label reads as its division and its role, a
  // generated label never shows, and the page's own title is its top chat's name by the same rule.
  it("names a lead by its division and role and never shows a generated id, in the page's title or anywhere on Tasks", async () => {
    start(`?chat=${encodeURIComponent(NAMED)}`);
    await settle();
    expect(text("#arc-title")).toBe("Brand lead");
    expect([...document.querySelectorAll(".rr h3")].map((n) => n.textContent)).toEqual(["Brand lead", "ops chat"]);
    for (const id of ["4c2f9a1b0000", "89d554ad", "agent:"]) expect([id, document.body.textContent?.includes(id)]).toEqual([id, false]);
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
    // Live on a dev instance, 22 Nov 2026: a Claude Code session main started wrote nothing to the journal itself, so its tree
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
    expect([...document.querySelectorAll(".lane .nm")].map((n) => n.textContent)).toEqual(["Other arc"]);
  });

  // Frank, 25 Nov 2026: nothing shows an id, the choice of arc included: it names each arc as the page's title does.
  it("names the arcs it offers as the page names them: a lead by its division and role, a chat with only keys by its agent", async () => {
    start("", fakeGateway({ recent: [OPS_ARC, KEYED] }));
    await settle();
    const select = document.getElementById("arc-select") as HTMLSelectElement;
    expect([...select.options].map((option) => [option.value, option.textContent])).toEqual([
      [OPS_ARC, "Operations lead"],
      [KEYED, "main chat"],
    ]);
    expect(text("#arc-title")).toBe("Operations lead");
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

  it("drops a new entry into its lane on Activity, while the first read lands settled", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}&tab=activity`);
    await settle();
    expect(document.querySelectorAll(".mk.new")).toHaveLength(0);
    gw.journal.unshift(entry(10, 0, WORKER, "completed", "Logo picked", { taskId: "logo" }));
    gw.emit("arc.changed", { what: "journal", rootKey: LEAD, sessionKey: WORKER, divisionIds: [BRAND], entry: {} });
    vi.advanceTimersByTime(1_000);
    await settle();
    const dropped = [...document.querySelectorAll(".mk.new")];
    expect(dropped.map((mark) => mark.getAttribute("aria-label"))).toEqual(["just now, designer: Logo picked"]);
    expect(document.querySelector('.lane[data-lane="brand-4c2f9a1b"]')?.classList.contains("wrote")).toBe(true);
  });

  it("has no form anywhere on the page, and no script of the app makes one", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    expect(document.querySelectorAll("form")).toHaveLength(0);
    expect(document.querySelectorAll("button[type='submit']")).toHaveLength(0);
    const scripts = arcLiveScripts();
    for (const name of scripts) expect([name, /h\(\s*["']form["']|createElement\(\s*["']form["']|requestSubmit\(|\.submit\(\)/.test(arcLiveFile(name))]).toEqual([name, false]);
  });
});

describe("the way into a chat", () => {
  // Frank, 25 Nov 2026 12:05: a title, a name, a mark is the way into its chat; no separate Open the chat buttons.
  it("opens the chat a name or a mark is about: Running now on Tasks and the lanes on Activity", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const press = (el: Element | null | undefined) => (el as HTMLButtonElement).click();
    press([...document.querySelectorAll(".rr")].find((row) => row.getAttribute("aria-label") === "designer")?.querySelector("h3 .title-link"));
    press(document.querySelector('.lane[data-lane="brand-4c2f9a1b"] .mk'));
    press(document.querySelector('.lane[data-lane=""] .mk'));
    expect(gw.openChat.mock.calls).toEqual([[WORKER], [WORKER], [LEAD]]);
    expect(gw.open).not.toHaveBeenCalled();
  });
});

describe("Blocked and on hold, on Tasks", () => {
  const WAITING = [
    { id: 9, taskId: "logo", sessionKey: WORKER, note: "Which logo?", label: "designer", divisionId: BRAND, divisionName: "Brand", status: "waiting", urgency: "major", since: NOW - 4 * MIN },
    { id: 21, taskId: "shop-key", sessionKey: LEAD, note: "No key for the shop. Finance has to issue one.", label: "Lead chat", divisionId: null, divisionName: null, status: "blocked", urgency: "major", since: NOW - 20 * MIN },
  ];
  const rows = (label: string) =>
    [...document.querySelectorAll(`#panel-tasks [aria-label="${label}"] .xr`)].map((row) => [row.querySelector(".xr-title")?.textContent, row.querySelector(".xr-meta")?.textContent, row.querySelector(".xr-when")?.textContent]);
  const emptyHidden = () => ([...document.querySelectorAll("#panel-tasks p.quiet")].find((p) => p.textContent === "Nothing is blocked or on hold.") as HTMLElement).hidden;

  it("lists what is held up, the blocked apart from what waits, newest first", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}&tab=tasks`, fakeGateway({ waiting: WAITING }));
    await settle();
    expect(emptyHidden()).toBe(true);
    // The lead chat is in no division: its rows name it alone, with no division word after it.
    expect(rows("Blocked")).toEqual([["No key for the shop.", "Lead chat", "for 20 min"]]);
    expect(rows("On hold")).toEqual([["Which logo?", "designer · Brand", "for 4 min"]]);
  });

  // The Arc lead, 25 Nov 2026 16:36: on mai all 14 showed. The newest six show, blocked first, and the rest wait
  // behind a counted "N more" that opens them in place (Frank's list rule).
  it("shows the newest six held up, the blocked first, and opens the rest in place from a counted N more", async () => {
    const held = (i: number, status: string) => ({ ...WAITING[0], id: 100 + i, taskId: `t${i}`, note: `Held ${i}.`, status, since: NOW - (i + 1) * MIN });
    const gw = fakeGateway({ waiting: [held(1, "waiting"), held(2, "blocked"), held(3, "waiting"), held(4, "blocked"), held(5, "waiting"), held(6, "waiting"), held(7, "waiting"), held(8, "blocked"), held(9, "waiting")] });
    start(`?chat=${encodeURIComponent(LEAD)}&tab=tasks`, gw);
    await settle();
    const fold = document.querySelector("#panel-tasks .tk-holds .xr-fold") as HTMLButtonElement;
    const titlesIn = (label: string) => rows(label).map((row) => row[0]);
    expect(titlesIn("Blocked")).toEqual(["Held 2.", "Held 4.", "Held 8."]);
    expect(titlesIn("On hold")).toEqual(["Held 1.", "Held 3.", "Held 5."]);
    expect([fold.hidden, fold.textContent, fold.getAttribute("aria-expanded")]).toEqual([false, "3 more", "false"]);
    // The heading still counts them all.
    expect(fold.closest(".sec")?.querySelector("h2 small")?.textContent).toBe("9");
    fold.click();
    expect(titlesIn("On hold")).toEqual(["Held 1.", "Held 3.", "Held 5.", "Held 6.", "Held 7.", "Held 9."]);
    expect([fold.textContent, fold.getAttribute("aria-expanded")]).toEqual(["Show fewer", "true"]);
    fold.click();
    expect(titlesIn("On hold")).toEqual(["Held 1.", "Held 3.", "Held 5."]);
    expect(fold.textContent).toBe("3 more");
  });

  it("says so when nothing is held up", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}&tab=tasks`, fakeGateway({ waiting: [] }));
    await settle();
    expect(emptyHidden()).toBe(false);
    expect([(document.querySelector('[aria-label="Blocked"]') as HTMLElement).hidden, (document.querySelector('[aria-label="On hold"]') as HTMLElement).hidden]).toEqual([true, true]);
  });

  // Frank, 25 Nov 2026 12:05: the title is the click into the chat; a press elsewhere on the row opens it in place.
  it("opens a row's chat from its title, and its whole note in place from the rest of the row or its chevron", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}&tab=tasks`, fakeGateway({ waiting: WAITING }));
    await settle();
    const row = document.querySelector('[aria-label="Blocked"] .xr') as HTMLElement;
    const detail = row.querySelector(".xr-detail") as HTMLElement;
    const more = row.querySelector(".xr-more") as HTMLButtonElement;
    const shown = () => more.getAttribute("aria-expanded");
    expect(shown()).toBe("false");
    expect([more.getAttribute("aria-controls"), document.getElementById(detail.id) === detail]).toEqual([detail.id, true]);
    (row.querySelector(".xr-title") as HTMLButtonElement).click();
    expect(gw.openChat.mock.calls).toEqual([[LEAD]]);
    expect(shown()).toBe("false");
    (row.querySelector(".xr-meta") as HTMLElement).click();
    expect(shown()).toBe("true");
    expect(detail.hidden).toBe(false);
    expect(detail.querySelector(".xr-note")?.textContent).toBe("No key for the shop. Finance has to issue one.");
    expect(detail.textContent).toContain("Task shop-key");
    more.click();
    expect(shown()).toBe("false");
    more.click();
    expect(shown()).toBe("true");
    expect(gw.openChat).toHaveBeenCalledTimes(1);
  });

  it("moves a held row's time on with each read, on the same row", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}&tab=tasks`, fakeGateway({ waiting: WAITING }));
    await settle();
    const row = document.querySelector('[aria-label="Blocked"] .xr') as HTMLElement;
    expect(row.querySelector(".xr-when")?.textContent).toBe("for 20 min");
    vi.setSystemTime(NOW + 10 * MIN);
    gw.emit("arc.changed", { what: "journal", rootKey: LEAD, sessionKey: LEAD, divisionIds: [], entry: {} });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(document.querySelector('[aria-label="Blocked"] .xr')).toBe(row);
    expect(row.querySelector(".xr-when")?.textContent).toBe("for 30 min");
  });
});

describe("an agent's face", () => {
  type Dom = { face: (agentId: string, name: string, size: number) => HTMLElement; agentOfKey: (key: string) => string };

  // Frank, 25 Nov 2026: the agents' real avatars, not letters.
  it("draws an agent's own picture over its initials, from /__avatars__/<agentId>, and keeps the initials when it cannot load", async () => {
    start(`?chat=${encodeURIComponent(NAMED)}`);
    await settle();
    expect([...document.querySelectorAll(".rr .av img")].map((img) => img.getAttribute("src"))).toEqual(["/__avatars__/main", "/__avatars__/ops"]);
    const face = document.querySelectorAll(".rr .av")[1] as HTMLElement;
    const img = face.querySelector("img") as HTMLImageElement;
    // Decorative: the name is written beside it.
    expect([face.getAttribute("aria-hidden"), img.getAttribute("alt"), face.firstChild?.textContent]).toEqual(["true", "", "OC"]);
    img.dispatchEvent(new Event("error"));
    expect(face.querySelector("img")).toBeNull();
    expect(face.textContent).toBe("OC");
  });

  it("puts the faces of the chats working on a lane on it, their agents' own pictures", async () => {
    start(`?chat=${encodeURIComponent(NAMED)}`);
    await settle();
    const faces = document.querySelector(`.lane[data-lane="${BRAND_ID}"] .faces`) as HTMLElement;
    expect([...faces.querySelectorAll(".av img")].map((img) => img.getAttribute("src"))).toEqual(["/__avatars__/main", "/__avatars__/ops"]);
    expect(faces.getAttribute("title")).toBe("Brand lead, ops chat");
  });

  it("puts each running chat's face on its row", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    expect([...document.querySelectorAll(".rr")].map((row) => row.querySelector(".av img")?.getAttribute("src"))).toEqual(["/__avatars__/main", "/__avatars__/main"]);
  });

  // Attack what you build (2026-10-01): the picture's address is made from a session key, which a run's agent names.
  // Only an agent id as the runtime makes them (`routing/session-key.ts`) asks for a picture, never a path.
  it("asks for a face's picture only by an agent id, never by a path or what a key carries in", () => {
    runArcLiveScripts(["dom.js"]);
    const dom = (window as unknown as { ArcLiveDom: Dom }).ArcLiveDom;
    const picture = (agentId: string) => dom.face(agentId, "X", 18).querySelector("img")?.getAttribute("src") ?? null;
    for (const id of ["..", ".", "a/b", "%2e%2e", "../../api/secrets", "a\\b", "ops?x=1", "ops#x", "agent:main:x", "", "   ", "-ops"]) expect([id, picture(id)]).toEqual([id, null]);
    for (const key of ["agent:../../api/secrets:main", "agent:a/b?c=1#d:main", "agent:..:main", "agent:%2e%2e%2fx:main", "main"]) expect([key, picture(dom.agentOfKey(key))]).toEqual([key, null]);
    expect([picture("ops-2"), picture(dom.agentOfKey("agent:record_keeper:main"))]).toEqual(["/__avatars__/ops-2", "/__avatars__/record_keeper"]);
  });
});

describe("the row of the arc's pages", () => {
  const row = () => document.querySelector('[role="tablist"]') as HTMLElement;
  const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const selected = () => tabs().find((tab) => tab.getAttribute("aria-selected") === "true");
  const panel = (id: string) => document.getElementById(`panel-${id}`) as HTMLElement;
  const press = (key: string) => (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  // The row's own rules are pinned with Organization and Activity alone, so they hold independently of Tasks/Decisions.
  const RECORDS_PAGES = /^(records|tasks|decisions)/;
  const orgAndActivity = () => arcLiveScripts().filter((name) => !RECORDS_PAGES.test(name));
  const activityOnly = () => orgAndActivity().filter((name) => name !== "org.js" && name !== "org-tree.js");

  it("shows only built pages as one tab stop, with no tab or Coming soon for unbuilt pages", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway(), orgAndActivity());
    await settle();
    expect([row().hidden, row().getAttribute("aria-label")]).toEqual([false, "Arc pages"]);
    expect(tabs().map((tab) => [tab.id, tab.firstChild?.textContent])).toEqual([
      ["tab-organization", "Organization"],
      ["tab-activity", "Activity"],
    ]);
    for (const id of ["now", "tasks", "decisions"]) expect([id, document.getElementById(`tab-${id}`), document.getElementById(`panel-${id}`)]).toEqual([id, null, null]);
    expect(document.body.textContent).not.toMatch(/coming soon/i);
    expect(selected()?.id).toBe("tab-organization");
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([0, -1]);
    expect([panel("organization").hidden, panel("activity").hidden]).toEqual([false, true]);
    expect([panel("activity").getAttribute("role"), panel("activity").getAttribute("aria-labelledby")]).toEqual(["tabpanel", "tab-activity"]);
  });

  // The Chats page was removed on 16 Dec 2026.
  it("has no Chats page, and an old ?tab=chats link opens on the default page", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}&tab=chats`);
    await settle();
    expect([document.getElementById("tab-chats"), document.getElementById("panel-chats")]).toEqual([null, null]);
    expect(selected()?.id).toBe("tab-organization");
    expect(panel("organization").hidden).toBe(false);
  });

  // Frank, 17 Dec 2026: "the arc page still has the old inbox too". What waits on him is on the web app's Inbox page.
  it("has no Inbox page, and an old ?tab=inbox or ?entry= link opens on the default tab", async () => {
    for (const query of ["&tab=inbox", "&entry=req-1", "&tab=inbox&entry=req-1"]) {
      clearArcLiveGlobals();
      start(`?chat=${encodeURIComponent(LEAD)}${query}`);
      await settle();
      expect([query, document.getElementById("tab-inbox"), document.getElementById("panel-inbox")]).toEqual([query, null, null]);
      expect([query, selected()?.id, panel("organization").hidden]).toEqual([query, "tab-organization", false]);
    }
    expect(["ArcLiveInbox", "ArcLiveInboxEntry", "ArcLiveInboxModel"].filter((name) => name in window)).toEqual([]);
  });

  it("gives every page that is built a tab, in the row's order, with no Now tab, opening Organization by default", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const ids = tabs().map((tab) => tab.id);
    expect(ids).toEqual(["tab-organization", "tab-activity", "tab-tasks", "tab-decisions"]);
    expect([document.getElementById("tab-now"), document.getElementById("panel-now")]).toEqual([null, null]);
    for (const tab of tabs()) expect(document.getElementById(tab.getAttribute("aria-controls") ?? "")?.getAttribute("aria-labelledby")).toBe(tab.id);
    // Organization is the first remaining tab and opens by default.
    expect(selected()?.id).toBe("tab-organization");
    expect([panel("organization").hidden, panel("activity").hidden]).toEqual([false, true]);
  });

  it("lands old ?tab=now links on Activity and forgets the retired tab", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}&tab=now`);
    await settle();
    expect(selected()?.id).toBe("tab-activity");
    expect([panel("activity").hidden, panel("organization").hidden]).toEqual([false, true]);
    expect(gw.setView.mock.calls).toEqual([[`chat=${encodeURIComponent(LEAD)}&tab=activity`]]);

    clearArcLiveGlobals();
    const alone = start(`?chat=${encodeURIComponent(LEAD)}&tab=now&single=1`);
    await settle();
    expect(row().hidden).toBe(true);
    expect(selected()?.id).toBe("tab-activity");
    expect(panel("activity").hidden).toBe(false);
    expect(alone.setView.mock.calls).toEqual([[`chat=${encodeURIComponent(LEAD)}&tab=activity&single=1`]]);
  });

  it("has no row when only one page is built", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway(), activityOnly());
    await settle();
    expect(row().hidden).toBe(true);
    expect(tabs().map((tab) => tab.id)).toEqual(["tab-activity"]);
    expect(document.getElementById("panel-organization")).toBeNull();
    expect(panel("activity").hidden).toBe(false);
  });

  it("moves between the tabs with the arrow keys, Home and End, showing each as it goes, round from the last to the first", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway(), orgAndActivity());
    await settle();
    tabs()[0].focus();
    press("ArrowRight");
    expect([document.activeElement?.id, selected()?.id]).toEqual(["tab-activity", "tab-activity"]);
    expect([panel("organization").hidden, panel("activity").hidden]).toEqual([true, false]);
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([-1, 0]);
    press("ArrowRight");
    expect([document.activeElement?.id, selected()?.id]).toEqual(["tab-organization", "tab-organization"]);
    press("ArrowLeft");
    expect(selected()?.id).toBe("tab-activity");
    press("Home");
    expect(selected()?.id).toBe("tab-organization");
    press("End");
    expect(selected()?.id).toBe("tab-activity");
  });

  it("opens at the tab its address names, and on the default tab for a tab it does not know or that is not built", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}&tab=activity`, fakeGateway(), orgAndActivity());
    await settle();
    expect(selected()?.id).toBe("tab-activity");
    expect([panel("organization").hidden, panel("activity").hidden]).toEqual([true, false]);
    for (const tab of ["tasks", "admin"]) {
      clearArcLiveGlobals();
      start(`?chat=${encodeURIComponent(LEAD)}&tab=${tab}`, fakeGateway(), orgAndActivity());
      await settle();
      expect([tab, selected()?.id, panel("organization").hidden]).toEqual([tab, "tab-organization", false]);
    }
  });

  // Frank, 25 Nov 2026: both ways. The whole app can be a side panel, with its row, or one page a panel of its own.
  it("shows the page its address names alone, with no row, for single=1", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}&tab=activity&single=1`, fakeGateway(), orgAndActivity());
    await settle();
    expect(row().hidden).toBe(true);
    expect(document.documentElement.hasAttribute("data-single")).toBe(true);
    expect(selected()?.id).toBe("tab-activity");
    expect([panel("organization").hidden, panel("activity").hidden]).toEqual([true, false]);
  });

  it("aligns single=1 to the host page gutter and switches views when PlayerOne.onShow fires", async () => {
    let showHandler: ((view: string) => void) | null = null;
    const setCount = vi.fn();
    const gw = fakeGateway();
    window.history.replaceState(null, "", `/?chat=${encodeURIComponent(LEAD)}&tab=activity&single=1`);
    document.body.innerHTML = new DOMParser().parseFromString(arcLiveFile("index.html"), "text/html").body.innerHTML;
    (window as unknown as { PlayerOne: unknown }).PlayerOne = {
      connect: () => Promise.resolve(gw),
      onShow: (fn: (view: string) => void) => {
        showHandler = fn;
        return () => {};
      },
      setCount,
    };
    runArcLiveScripts();
    await settle();

    expect(document.documentElement.hasAttribute("data-single")).toBe(true);
    expect(row().hidden).toBe(true);
    expect([panel("activity").hidden, panel("tasks").hidden, panel("decisions").hidden]).toEqual([false, true, true]);

    const css = readFileSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live/pulse.css"), "utf8");
    expect(css).toContain(":root[data-single] .c { --g: 16px; max-width: none; }");
    expect(css).toContain("@media (min-width: 640px) { :root[data-single] .c { --g: 56px; } }");

    expect(showHandler).toBeTypeOf("function");
    showHandler?.("tasks");
    await settle();
    expect([row().hidden, panel("activity").hidden, panel("tasks").hidden]).toEqual([true, true, false]);
    expect(setCount).toHaveBeenCalledWith("tasks", expect.any(Number));

    showHandler?.("decisions");
    await settle();
    expect([row().hidden, panel("tasks").hidden, panel("decisions").hidden]).toEqual([true, true, false]);
  });

  it("says its view to the page on each change: the arc's chat, the tab when it is not default, and single=1 when it is alone", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway(), orgAndActivity());
    await settle();
    expect(gw.setView).not.toHaveBeenCalled();
    tabs()[1].click();
    expect(gw.setView.mock.calls).toEqual([[`chat=${encodeURIComponent(LEAD)}&tab=activity`]]);
    tabs()[0].click();
    expect(gw.setView.mock.calls.at(-1)).toEqual([`chat=${encodeURIComponent(LEAD)}`]);
    // A click on the tab already shown is no change.
    tabs()[0].click();
    expect(gw.setView).toHaveBeenCalledTimes(2);

    // One page alone: another arc chosen there keeps its tab and stays alone when the app opens again.
    clearArcLiveGlobals();
    const alone = start(`?chat=${encodeURIComponent(LEAD)}&tab=activity&single=1`, fakeGateway(), orgAndActivity());
    await settle();
    const select = document.getElementById("arc-select") as HTMLSelectElement;
    select.value = "agent:main:other";
    select.dispatchEvent(new Event("change"));
    expect(alone.setView.mock.calls.at(-1)).toEqual([`chat=${encodeURIComponent("agent:main:other")}&tab=activity&single=1`]);
  });

  // A place (a side panel tab, a window) that remembered a retired tab forgets it on opening.
  it("forgets a remembered retired tab or entry at once, and keeps a remembered tab that is only hidden for now", async () => {
    for (const [query, kept] of [
      ["&tab=inbox", ""],
      ["&tab=inbox&single=1", "&single=1"],
      ["&entry=req-1", ""],
      ["&tab=inbox&entry=req-1", ""],
    ] as const) {
      clearArcLiveGlobals();
      const gw = start(`?chat=${encodeURIComponent(LEAD)}${query}`);
      await settle();
      expect([query, selected()?.id]).toEqual([query, "tab-organization"]);
      expect([query, gw.setView.mock.calls]).toEqual([query, [[`chat=${encodeURIComponent(LEAD)}${kept}`]]]);
    }
    // A tab this app still has says nothing on opening, so a view held for later (Tasks with no arc) is not lost.
    clearArcLiveGlobals();
    const held = start(`?chat=${encodeURIComponent(LEAD)}&tab=tasks`);
    await settle();
    expect(held.setView).not.toHaveBeenCalled();
  });

  // Frank, 25 Nov 2026 15:09: switching tabs never moves the screen sideways, nor the other tabs.
  it("keeps each tab's room when it is chosen: its name reserves its own bold width, and the scrollbar's room never changes", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    for (const tab of tabs()) {
      const name = tab.querySelector(".tab-name") as HTMLElement;
      expect([tab.id, name.getAttribute("data-name"), name.textContent]).toEqual([tab.id, name.textContent, name.textContent]);
    }
    const css = readFileSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live/pulse.css"), "utf8");
    expect(css).toMatch(/html \{[^}]*scrollbar-gutter: stable/);
    expect(css).toMatch(/\.tabs \.tab-name::after \{[^}]*content: attr\(data-name\) \/ "";[^}]*font-weight: 500/);
  });

  it("explains the 300-chat tree limit only on tabs that read the tree, and hides it on Decisions", async () => {
    const truncatedTree = { ...TREE, truncated: true };
    const gw = fakeGateway();
    const baseRequest = gw.request.getMockImplementation()!;
    gw.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === "arc.tree" && params.limit !== 1) return { ok: true, payload: truncatedTree };
      return baseRequest(method, params);
    });
    start(`?chat=${encodeURIComponent(LEAD)}`, gw);
    await settle();
    const notice = document.getElementById("truncated") as HTMLElement;
    expect(notice.textContent).toBe("Showing the first 300 chats of this arc.");
    expect(notice.hidden).toBe(false);
    (document.getElementById("tab-decisions") as HTMLButtonElement).click();
    await settle();
    expect(notice.hidden).toBe(true);
    (document.getElementById("tab-tasks") as HTMLButtonElement).click();
    await settle();
    expect(notice.hidden).toBe(false);
    (document.getElementById("tab-activity") as HTMLButtonElement).click();
    await settle();
    expect(notice.hidden).toBe(false);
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
    runArcLiveScripts(["dom.js", "model.js", "lanes.js"]);
    const lanes = (window as unknown as { ArcLiveLanes: { mount: () => LanesView } }).ArcLiveLanes.mount();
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
