import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, arcLiveScripts, clearArcLiveGlobals, pinTimeZone, runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * The live arc's Tasks tab (`runtime/assets/apps/arc-live/tasks.js`) against a fake SDK: the filed tasks
 * (`arc.records.list`) merged with the journal's live state, sections by state with Done folded away, a title that
 * opens the chat that holds the task, a row that opens in place to its record and its history, the calm line where the
 * filed tasks cannot be read (a gateway without the method included), faces, no ids, and a list that holds still.
 */

const LEAD = "agent:main:lead";
const WORKER = "agent:designer:worker-1";
const BRAND = "brand-4c2f9a1b0000";
const OPS = "ops-abcdef012345";
const NOW = Date.parse("2026-11-25T12:00:00Z");
const MIN = 60_000;
// A moment two hours back is said by its clock time, in the viewer's zone: Malta's here, so NOW is 13:00.
pinTimeZone("Europe/Malta");
const MARKUP = "<img src=x onerror=alert(1)>";
const JOURNAL_ONLY = "The list is what the journal says.";

const TREE = {
  ok: true,
  rootKey: LEAD,
  truncated: false,
  divisions: [
    { id: BRAND, name: "Brand", leadKey: WORKER, managerKeys: [WORKER], counts: {} },
    { id: OPS, name: "Operations", leadKey: null, managerKeys: [], counts: {} },
  ],
  sessions: [
    { key: LEAD, parentKey: null, depth: 0, agentId: "main", title: "Lead chat", label: null, role: null, state: "running", halted: false, divisionId: null, statusLine: "Planning", lastActiveAt: new Date(NOW - MIN).toISOString(), latestEntry: null },
    { key: WORKER, parentKey: LEAD, depth: 1, agentId: "designer", title: null, label: "designer", role: "worker", state: "running", halted: false, divisionId: BRAND, statusLine: "Drawing", lastActiveAt: new Date(NOW - 2 * MIN).toISOString(), latestEntry: null },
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

/** The arc's journal, newest first. */
const journal = () => [
  entry(9, 4, WORKER, "waiting", "Which logo should the page use? I lean to the wordmark.", { taskId: "T-bbbb222222-logo", headline: "Which logo for the page" }),
  entry(8, 6, WORKER, "active", "Drawing the two logos.", { taskId: "T-bbbb222222-logo", currentStatus: "waiting" }),
  entry(7, 8, WORKER, "active", `${MARKUP} sketching. More later.`, { taskId: "sketch" }),
  entry(4, 20, LEAD, "blocked", "Waiting for the registrar to answer.", { taskId: "T-cccc333333" }),
  entry(3, 30, LEAD, "completed", "Hosting is set up. DNS points at it.", { taskId: "hosting" }),
  entry(2, 35, LEAD, "active", "The run started.", { taskId: "run-1", runtime: true }),
];

/** Every entry of each task id, superseded ones included, as `journal.query` with `taskId` and `history` answers. */
const HISTORY: Record<string, unknown[]> = {
  "T-bbbb222222-logo": [entry(9, 4, WORKER, "waiting", "Which logo should the page use?", { taskId: "T-bbbb222222-logo" }), entry(101, 90, WORKER, "active", "Started on the logo.", { taskId: "T-bbbb222222-logo" })],
  "T-bbbb222222": [entry(100, 120, LEAD, "active", "Filed the logo task for the designer.", { taskId: "T-bbbb222222" })],
};

const record = (id: string, title: string, status: string, owner: string | null, division: string, date: string, extra: Record<string, unknown> = {}) => {
  const file = `${division}/tasks/${id}.md`;
  return { id, kind: "task", title, status, owner, division, date, summary: `Why: ${title}.`, file, url: `https://github.com/acme/records/blob/HEAD/${file}`, ...extra };
};

const TASKS = [
  record("T-aaaa111111", "Write the launch page copy", "open", "copywriter", BRAND, "2026-11-22", { waitsOn: "T-bbbb222222, and T-dddd444444" }),
  record("T-bbbb222222", "Pick the logo", "active", "designer", BRAND, "2026-11-21", { partOf: "T-cccc333333", summary: "The page needs one logo before the copy is set." }),
  record("T-cccc333333", "Launch the site", "Open", "Lead chat", OPS, "2026-11-20"),
  record("T-dddd444444", "Audit the old brand", "Done", "designer", BRAND, "2026-11-10"),
  record("T-eeee555555", "<b>Move</b> the domain", "blocked", null, OPS, "2026-11-19", { blockedBy: "T-9999999999 at the registrar" }),
];

/** Where these tests' statuses put a filed task, as the feed stamps it (the runtime's rule is `records/task-sections.ts`). */
const FILED: Record<string, string> = { open: "open", active: "open", "in progress": "open", waiting: "waiting", "on hold": "waiting", blocked: "blocked", done: "done", completed: "done" };

/** A filed task as the fake feed holds it: the fields a test gave, and the feed's section. */
type FeedTask = Record<string, unknown> & { section: string; id?: unknown; title?: unknown; owner?: unknown; division?: unknown; date?: unknown };

/**
 * The feed's part of an answer for tasks, as `arc.records.list` does it since A-1126-23: each task stamped with its
 * section, the counts by section (before `section`) and by division (before the rest), then the sections, ids and words
 * asked for, newest first when asked, and the page from offset. An answer that is no list is answered as it is.
 */
function asFeed(params: Record<string, unknown>, res: unknown): unknown {
  const answer = res as { ok?: boolean; payload?: { items?: Array<Record<string, unknown>>; truncated?: boolean } & Record<string, unknown> };
  if (!answer || answer.ok !== true || !answer.payload || !Array.isArray(answer.payload.items)) return res;
  const all: FeedTask[] = answer.payload.items.map((t) => ({ ...t, section: typeof t.section === "string" ? t.section : (FILED[String(t.status ?? "").toLowerCase()] ?? "open") }));
  const divisions: Record<string, number> = {};
  for (const t of all) divisions[String(t.division ?? "")] = (divisions[String(t.division ?? "")] ?? 0) + 1;
  const words = typeof params.text === "string" ? params.text.trim().toLowerCase() : "";
  const ids = Array.isArray(params.ids) ? new Set(params.ids as string[]) : null;
  let items = all.filter(
    (t) =>
      (typeof params.division !== "string" || t.division === params.division) &&
      (ids === null || ids.has(String(t.id))) &&
      (!words || [t.title, t.owner, t.id].some((text) => String(text ?? "").toLowerCase().includes(words))),
  );
  const sections: Record<string, number> = { open: 0, waiting: 0, blocked: 0, done: 0 };
  for (const t of items) sections[t.section] += 1;
  if (Array.isArray(params.section)) items = items.filter((t) => (params.section as string[]).includes(t.section));
  if (params.order === "newest") {
    items = [...items].sort((a, b) => {
      const [x, y] = [String(a.date ?? ""), String(b.date ?? "")];
      if (x !== y) return !x ? 1 : !y ? -1 : y.localeCompare(x);
      return String(a.id).localeCompare(String(b.id));
    });
  }
  const offset = typeof params.offset === "number" ? params.offset : 0;
  const limit = typeof params.limit === "number" ? params.limit : 200;
  return {
    ...answer,
    payload: { ...answer.payload, items: items.slice(offset, offset + limit), total: items.length, sections, divisions, truncated: answer.payload.truncated === true || items.length > offset + limit },
  };
}

const UNKNOWN_METHOD = { ok: false, error: { code: "INVALID_REQUEST", message: "unknown method: arc.records.list" } };
const refusal = (code: string) => ({ ok: true, payload: { ok: false, code, message: "The runtime's own words." } });

/**
 * `records` is the whole list the feed holds (paged and filtered as the feed does, `asFeed`); with `holdRecords` every
 * read waits until `release(answer)`, which answers each as the feed would.
 */
function fakeGateway(opts: { records?: unknown; tasks?: unknown[]; holdRecords?: boolean; waiting?: unknown[] } = {}) {
  const events: Record<string, Array<(payload: unknown) => void>> = {};
  const ok = (payload: unknown) => ({ ok: true, payload });
  const entries = journal();
  const held: Array<(answer: unknown) => void> = [];
  const request = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (method === "arc.records.list" && opts.holdRecords) return new Promise((resolve) => held.push((answer) => resolve(asFeed(params, answer))));
    if (method === "arc.records.list") return asFeed(params, opts.records ?? ok({ ok: true, items: opts.tasks ?? TASKS, truncated: false }));
    if (method === "journal.query" && typeof params.taskId === "string") return ok({ ok: true, entries: HISTORY[params.taskId] ?? [], nextCursor: null });
    if (method === "journal.query" && params.sessionKey) return ok({ ok: true, entries, nextCursor: null });
    if (method === "journal.query") return ok({ ok: true, entries: [{ arc: LEAD, rootKey: LEAD }] });
    if (method === "arc.tree") return ok(params.limit === 1 ? { ...TREE, sessions: TREE.sessions.slice(0, 1) } : TREE);
    if (method === "arc.waiting") return ok({ ok: true, rootKey: LEAD, truncated: false, items: opts.waiting ?? [] });
    if (method === "arc.needs") return ok({ ok: true, rootKey: LEAD, truncated: false, items: [] });
    return { ok: false, error: { code: "INVALID_REQUEST", message: `unknown method: ${method}` } };
  });
  return {
    request,
    journal: entries,
    release: (answer: unknown) => held.splice(0).forEach((resolve) => resolve(answer)),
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

/**
 * The page's own scripts, in its order, without the other pages beside Now and the org chart the runtime serves
 * (`__ui/`, not a file of the app): these tests are about Tasks and Decisions alone.
 */
const OTHER_PAGES = ["org.js", "activity.js"];
const scripts = () => arcLiveScripts().filter((name) => !name.startsWith("__ui/") && !OTHER_PAGES.includes(name));

function start(gw = fakeGateway(), search = `/?chat=${encodeURIComponent(LEAD)}`) {
  window.history.replaceState(null, "", search);
  document.body.innerHTML = new DOMParser().parseFromString(arcLiveFile("index.html"), "text/html").body.innerHTML;
  (window as unknown as { PlayerOne: unknown }).PlayerOne = { connect: () => Promise.resolve(gw) };
  runArcLiveScripts(scripts());
  return gw;
}

/** Lets the app's promise chains run out: it waits on nothing but the fake gateway's answers. */
async function settle() {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
}

async function openTab(id: string) {
  (document.getElementById(`tab-${id}`) as HTMLButtonElement).click();
  await settle();
}

/** The arc changes: the app reads it again after its short delay, and hands the read to every page. */
async function changed(gw: ReturnType<typeof fakeGateway>) {
  gw.emit("arc.changed", { what: "journal", rootKey: LEAD, sessionKey: WORKER, divisionIds: [], entry: {} });
  vi.advanceTimersByTime(400);
  await settle();
}

const panel = () => document.getElementById("panel-tasks") as HTMLElement;
const recordReads = (gw: ReturnType<typeof fakeGateway>, kind: string) => gw.request.mock.calls.filter(([method, params]) => method === "arc.records.list" && params.kind === kind).length;
/** An element's words without the initials of the faces in it (the name is written beside each). */
const words = (el: Element | null | undefined) => {
  if (!el) return "";
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll(".av").forEach((face) => face.remove());
  return copy.textContent ?? "";
};
/** The sections shown, in order, each as its heading and its count. */
const sections = () => [...panel().querySelectorAll<HTMLElement>(".rc-sec:not([hidden])")].map((sec) => [sec.querySelector("h2")?.textContent, sec.querySelector(".rc-n")?.textContent]);
const titlesIn = (root: Element) => [...root.querySelectorAll(".rc .rc-title")].map((t) => t.textContent);
const sectionTitles = (id: string) => titlesIn(panel().querySelector(`.rc-sec[data-section="${id}"]`) as HTMLElement);
const rowOf = (title: string) => [...panel().querySelectorAll<HTMLElement>(".rc")].find((row) => row.querySelector(".rc-title")?.textContent === title) as HTMLElement;
const lineOf = (row: HTMLElement) => words(row.querySelector(".rc-meta"));
const fieldsOf = (row: HTMLElement) => [...row.querySelectorAll(".rc-fields dt")].map((dt) => [dt.textContent, words(dt.nextElementSibling)]);
const note = () => panel().querySelector(".rc-note") as HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("data-single");
  clearArcLiveGlobals();
  // The pages' own globals too, so one test's app is not the next one's.
  for (const name of Object.keys(window)) if (name.startsWith("ArcLive")) delete (window as unknown as Record<string, unknown>)[name];
});

describe("the Tasks tab", () => {
  it("has its look in the pages' shared stylesheet, and loads the pure model before the page", () => {
    // The pages beside Now share pages.css (an app holds at most 30 files); Tasks and Decisions have a section of it.
    expect(arcLiveFile("index.html")).toContain('href="pages.css"');
    // Read from disk: the app's file list holds its scripts and pages, not its stylesheets.
    expect(readFileSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live/pages.css"), "utf8")).toContain("/* ---- Tasks and Decisions");
    const order = arcLiveScripts();
    expect(order.indexOf("records-model.js")).toBeGreaterThan(order.indexOf("org.js"));
    expect(order.indexOf("records-model.js")).toBeLessThan(order.indexOf("tasks.js"));
    expect(order.indexOf("tasks.js")).toBeLessThan(order.indexOf("app.js"));
  });

  // A-1126-23: never the thousand. The tasks the journal names and those filed waiting or blocked are read whole, Open
  // 24 at a time; Done is read only once unfolded.
  it("reads the filed tasks once its tab is shown, a page at a time, then at most once a minute", async () => {
    const gw = start(fakeGateway(), `/?chat=${encodeURIComponent(LEAD)}&tab=decisions`);
    await settle();
    expect(recordReads(gw, "task")).toBe(0);
    const decisionsBefore = recordReads(gw, "decision");
    await openTab("tasks");
    const reads = gw.request.mock.calls.filter(([method, params]) => method === "arc.records.list" && params.kind === "task").map(([, params]) => params);
    expect(reads.slice(0, 3)).toEqual([
      { sessionKey: LEAD, kind: "task", limit: 1000, ids: ["T-bbbb222222", "T-cccc333333"] },
      { sessionKey: LEAD, kind: "task", limit: 1000, section: ["waiting", "blocked"], order: "newest" },
      { sessionKey: LEAD, kind: "task", limit: 24, section: ["open"], order: "newest" },
    ]);
    // Then the named read again, for the tasks those name ("Waits on T-dddd444444"), by id only; none asks for more.
    expect(reads.slice(3).every((params) => Object.keys(params as object).sort().join() === "ids,kind,limit,sessionKey")).toBe(true);
    expect((reads.at(-1) as { ids: string[] }).ids).toEqual(expect.arrayContaining(["T-dddd444444"]));
    const first = recordReads(gw, "task");
    await changed(gw);
    expect(recordReads(gw, "task")).toBe(first);
    vi.advanceTimersByTime(60_000);
    await changed(gw);
    expect(recordReads(gw, "task")).toBe(first + 3);
    expect(recordReads(gw, "decision")).toBe(decisionsBefore);
  });

  it("counts Open from the feed and reads its next 24 on each press; Done is read only once unfolded", async () => {
    const many = Array.from({ length: 60 }, (_, i) => record(`T-f${String(i).padStart(9, "0")}`, `Open task ${i + 1}`, "open", "Frank", BRAND, `2026-10-${String(30 - Math.floor(i / 3)).padStart(2, "0")}`));
    const finished = Array.from({ length: 30 }, (_, i) => record(`T-e${String(i).padStart(9, "0")}`, `Done task ${i + 1}`, "done", "Frank", OPS, "2026-09-01"));
    const gw = start(fakeGateway({ tasks: [...TASKS, ...many, ...finished] }));
    await settle();
    await openTab("tasks");
    const count = (id: string) => (panel().querySelector(`.rc-sec[data-section="${id}"] .rc-n`) as HTMLElement).textContent;
    const more = (id: string) => panel().querySelector(`.rc-sec[data-section="${id}"] .tk-more`) as HTMLButtonElement;
    const doneReads = () => gw.request.mock.calls.filter(([method, params]) => method === "arc.records.list" && JSON.stringify((params as { section?: string[] }).section) === '["done"]').length;
    // Filed open: 63, the 60 and three of TASKS; the journal holds two of those elsewhere (the logo Waiting, the launch
    // Blocked), so Open counts 61. "N more" is what the feed holds past what is read.
    expect(count("open")).toBe("61");
    expect(sectionTitles("open").length).toBeLessThanOrEqual(24);
    expect([more("open").hidden, more("open").textContent]).toEqual([false, `${63 - 24} more`]);
    more("open").click();
    await settle();
    expect(more("open").textContent).toBe(`${63 - 48} more`);
    // Done: counted from the feed, not read while folded.
    expect([count("done"), doneReads()]).toEqual(["32", 0]);
    const fold = panel().querySelector('.rc-sec[data-section="done"] .rc-fold') as HTMLButtonElement;
    fold.click();
    await settle();
    expect(doneReads()).toBe(1);
    expect([more("done").hidden, more("done").textContent]).toEqual([false, `${31 - 24} more`]);
  });

  it("asks the feed for the words searched and the division chosen, a moment after the last key", async () => {
    const gw = start();
    await settle();
    await openTab("tasks");
    const search = panel().querySelector(".rc-search") as HTMLInputElement;
    search.value = "logo";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    const last = () => gw.request.mock.calls.filter(([method]) => method === "arc.records.list").at(-1)?.[1];
    expect(last()).not.toHaveProperty("text");
    vi.advanceTimersByTime(300);
    await settle();
    expect(last()).toMatchObject({ section: ["open"], text: "logo" });
    const division = panel().querySelector(".rc-pick select") as HTMLSelectElement;
    division.value = "Brand";
    division.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(last()).toMatchObject({ section: ["open"], text: "logo", division: BRAND });
  });

  it("takes a task's filed section from the feed's stamp alone, whatever its status says", async () => {
    start(fakeGateway({ tasks: [record("T-abcd000001", "Says done, filed waiting", "done", "Frank", BRAND, "2026-11-20", { section: "waiting" })] }));
    await settle();
    await openTab("tasks");
    expect(sectionTitles("waiting")).toContain("Says done, filed waiting");
  });

  it("lists every task in sections by state, each with its count, and folds Done away behind a button", async () => {
    start();
    await settle();
    await openTab("tasks");
    expect(sections()).toEqual([
      ["Running", "1"],
      ["Waiting", "1"],
      ["Blocked", "2"],
      ["Open", "1"],
      ["Done", "2"],
    ]);
    expect(sectionTitles("running")).toEqual([`${MARKUP} sketching.`]);
    expect(sectionTitles("waiting")).toEqual(["Pick the logo"]);
    // The one that moved last first, then the one raised last.
    expect(sectionTitles("blocked")).toEqual(["Launch the site", "<b>Move</b> the domain"]);
    expect(sectionTitles("open")).toEqual(["Write the launch page copy"]);
    expect(sectionTitles("done")).toEqual(["Hosting is set up.", "Audit the old brand"]);
    const fold = panel().querySelector(".rc-fold") as HTMLButtonElement;
    const rows = document.getElementById(fold.getAttribute("aria-controls") as string) as HTMLElement;
    expect([fold.textContent, fold.getAttribute("aria-expanded"), rows.hidden]).toEqual(["Show 2 done", "false", true]);
    fold.click();
    expect([fold.textContent, fold.getAttribute("aria-expanded"), rows.hidden]).toEqual(["Hide done", "true", false]);
  });

  it("counts the tasks under way on its tab, quietly, as the page sorts them, and only Decisions turns red", async () => {
    start();
    await settle();
    await openTab("tasks");
    await settle();
    // Running 1, Waiting 1 and Blocked 2, from the sections above: open and done tasks are not under way.
    const count = (id: string) => document.querySelector(`#tab-${id} .count`) as HTMLElement;
    expect([count("tasks").textContent, count("tasks").hidden, count("tasks").classList.contains("quiet")]).toEqual(["4", false, true]);
    // Its words say what it counts, so "4" does not read as four running.
    expect(count("tasks").title).toBe("4 under way: running, waiting or blocked");
    expect(document.querySelector("#tab-tasks")?.getAttribute("aria-label")).toBe("Tasks, 4 under way: running, waiting or blocked");
  });

  it("reports PlayerOne.setCount('tasks', n) equal to the exact under-way rows drawn by the Tasks view", async () => {
    const setCount = vi.fn();
    const gw = fakeGateway();
    window.history.replaceState(null, "", `/?chat=${encodeURIComponent(LEAD)}&tab=tasks&single=1`);
    document.body.innerHTML = new DOMParser().parseFromString(arcLiveFile("index.html"), "text/html").body.innerHTML;
    (window as unknown as { PlayerOne: unknown }).PlayerOne = {
      connect: () => Promise.resolve(gw),
      setCount,
    };
    runArcLiveScripts(scripts());
    await settle();

    const drawnUnderWayRows = () =>
      (["running", "waiting", "blocked"] as const).reduce(
        (sum, id) => sum + panel().querySelectorAll(`.rc-sec[data-section="${id}"] .rc`).length,
        0,
      );
    const lastReportedCount = () => {
      const taskCalls = setCount.mock.calls.filter(([view]) => view === "tasks");
      return taskCalls.at(-1)?.[1];
    };

    // Initial load: Running (1) + Waiting (1) + Blocked (2) = 4 rows drawn, and host receives 4.
    expect(drawnUnderWayRows()).toBe(4);
    expect(lastReportedCount()).toBe(drawnUnderWayRows());

    // A new running task arrives in the journal: both the drawn rows and the reported host count move to 5.
    gw.journal.unshift(entry(25, 0, LEAD, "active", "Checking the release checklist.", { taskId: "release-check" }));
    await changed(gw);
    expect(drawnUnderWayRows()).toBe(5);
    expect(lastReportedCount()).toBe(drawnUnderWayRows());
  });

  it("reports filed waiting and blocked tasks via PlayerOne.setCount('tasks', n) on first load in single=1 mode before Tasks is shown", async () => {
    let showHandler: ((view: string) => void) | null = null;
    const setCount = vi.fn();
    const filedUnderWay = [
      record("T-1111111111", "Wait on design review", "waiting", "designer", BRAND, "2026-11-20"),
      record("T-2222222222", "Wait on domain transfer", "waiting", "Lead chat", OPS, "2026-11-19"),
      record("T-3333333333", "Blocked on CI credentials", "blocked", null, OPS, "2026-11-18"),
      record("T-4444444444", "Blocked on legal sign-off", "blocked", "Lead chat", BRAND, "2026-11-17"),
      record("T-5555555555", "Blocked on staging deploy", "blocked", null, OPS, "2026-11-16"),
      record("T-6666666666", "Open backlog item", "open", "copywriter", BRAND, "2026-11-15"),
      record("T-7777777777", "Finished setup", "done", "designer", BRAND, "2026-11-10"),
    ];
    const gw = fakeGateway({ tasks: filedUnderWay });
    // No active/waiting/blocked journal entries in the last hour: all 5 under-way tasks come from filed records.
    gw.journal.length = 0;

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
    // Load activity.js too (scripts() omits it) so ?tab=activity&single=1 actually mounts Activity as the active tab
    // and keeps Tasks hidden, matching Dashboard's hidden shared Live arc frame after Now's removal.
    runArcLiveScripts(arcLiveScripts().filter((name) => !name.startsWith("__ui/") && name !== "org.js"));
    await settle();

    // Still on Activity (Tasks panel hidden), yet the host already received the 5 filed waiting/blocked tasks.
    expect((document.getElementById("panel-activity") as HTMLElement).hidden).toBe(false);
    expect(panel().hidden).toBe(true);
    const taskCounts = setCount.mock.calls.filter(([view]) => view === "tasks").map(([, n]) => n);
    expect(taskCounts.at(-1)).toBe(5);
    // Open and Done sections are still deferred until the Tasks tab is actually shown.
    const readsBeforeShow = gw.request.mock.calls
      .filter(([method, params]) => method === "arc.records.list" && (params as { kind?: string }).kind === "task")
      .map(([, params]) => params as { section?: string[] });
    expect(readsBeforeShow.some((p) => JSON.stringify(p.section) === '["waiting","blocked"]')).toBe(true);
    expect(readsBeforeShow.some((p) => JSON.stringify(p.section) === '["open"]')).toBe(false);
    expect(readsBeforeShow.some((p) => JSON.stringify(p.section) === '["done"]')).toBe(false);

    // Opening Tasks loads the open section and keeps the reported count at 5.
    showHandler?.("tasks");
    await settle();
    expect(panel().hidden).toBe(false);
    const readsAfterShow = gw.request.mock.calls
      .filter(([method, params]) => method === "arc.records.list" && (params as { kind?: string }).kind === "task")
      .map(([, params]) => params as { section?: string[] });
    expect(readsAfterShow.some((p) => JSON.stringify(p.section) === '["open"]')).toBe(true);
    expect(setCount.mock.calls.filter(([view]) => view === "tasks").at(-1)?.[1]).toBe(5);
  });

  it("merges the journal's live state into a record: its latest entry says where it stands and who holds it", async () => {
    start();
    await settle();
    await openTab("tasks");
    // Filed active; the journal's latest entry of `T-bbbb222222-logo` says it waits.
    const logo = rowOf("Pick the logo");
    expect(logo.querySelector(".rc-chip")?.textContent).toBe("waiting");
    expect(lineOf(logo)).toBe("designer · Brand · moved 4 min ago");
    // Filed open; the journal says blocked.
    expect([rowOf("Launch the site").querySelector(".rc-chip")?.textContent, lineOf(rowOf("Launch the site"))]).toEqual(["blocked", "Lead chat · Operations · moved 20 min ago"]);
    // Nothing in the journal: what the file says, its owner, and when it was raised.
    expect(lineOf(rowOf("Write the launch page copy"))).toBe("copywriter · Brand · raised Sun 22 Nov");
    expect(lineOf(rowOf("<b>Move</b> the domain"))).toBe("Operations · raised Thu 19 Nov");
    // The journal's task ids that name a record are that record, never a row of their own.
    expect(titlesIn(panel())).not.toContain("Which logo for the page");
    expect(titlesIn(panel())).not.toContain("Waiting for the registrar to answer.");
  });

  it("shows the tasks the journal names that have no record, from the journal, and none the runtime's own rows name", async () => {
    start();
    await settle();
    await openTab("tasks");
    expect(lineOf(rowOf(`${MARKUP} sketching.`))).toBe("designer · Brand · moved 8 min ago · from the journal");
    expect(lineOf(rowOf("Hosting is set up."))).toBe("Lead chat · moved 30 min ago · from the journal");
    expect(rowOf("Hosting is set up.").querySelector(".rc-chip")?.textContent).toBe("finished");
    expect(titlesIn(panel())).not.toContain("The run started.");
  });

  it("shows the journal's tasks, with one calm line, when the gateway does not know arc.records.list yet", async () => {
    start(fakeGateway({ records: UNKNOWN_METHOD }));
    await settle();
    await openTab("tasks");
    expect([note().hidden, note().textContent]).toEqual([false, "From the journal for now: full records once the records feed is live."]);
    expect(sections()).toEqual([
      ["Running", "1"],
      ["Waiting", "1"],
      ["Blocked", "1"],
      ["Done", "1"],
    ]);
    expect(sectionTitles("waiting")).toEqual(["Which logo for the page"]);
    expect(sectionTitles("blocked")).toEqual(["Waiting for the registrar to answer."]);
    expect([...panel().querySelectorAll<HTMLElement>(".rc")].every((row) => lineOf(row).endsWith("from the journal"))).toBe(true);
  });

  it.each([
    ["no_record_repo", "This project has no record repo connected, so its filed tasks are not shown."],
    ["search_incomplete", "Arc could not find the record repo in this project's workspaces, so its filed tasks are not shown."],
    ["protected_path", "The record repo is in a protected folder, so its filed tasks are not shown."],
    ["unknown_session", "This chat is not known here, so its arc's filed tasks are not shown."],
  ])("says why in one calm line, and shows the journal's tasks, when the method refuses with %s", async (code, why) => {
    start(fakeGateway({ records: refusal(code) }));
    await settle();
    await openTab("tasks");
    expect(note().textContent).toBe(`${why} ${JOURNAL_ONLY}`);
    expect(sectionTitles("waiting")).toEqual(["Which logo for the page"]);
  });

  it("says it is reading the filed tasks until they come, with the journal's meanwhile, and when some are not shown", async () => {
    const gw = start(fakeGateway({ holdRecords: true }));
    await settle();
    await openTab("tasks");
    expect(note().textContent).toBe("Reading the filed tasks…");
    expect(panel().textContent).not.toContain("No task is filed");
    expect(sectionTitles("waiting")).toEqual(["Which logo for the page"]);
    gw.release({ ok: true, payload: { ok: true, items: TASKS, truncated: true } });
    await settle();
    expect(note().textContent).toBe("Some filed tasks are not shown here.");
    expect(sectionTitles("waiting")).toEqual(["Pick the logo"]);
  });

  it("says so when nothing is filed and the journal names no task", async () => {
    const gw = fakeGateway({ tasks: [] });
    gw.journal.splice(0, gw.journal.length);
    start(gw);
    await settle();
    await openTab("tasks");
    expect(sections()).toEqual([]);
    expect((panel().querySelector(".rc-empty") as HTMLElement).textContent).toBe("No task is filed yet, and the journal names none.");
  });

  // Frank, 25 Nov 2026 12:05: the title is the click, never a separate Open button.
  it("opens the chat that holds a task from its title, and the rest of the row in place, with no Open button anywhere", async () => {
    const gw = start();
    await settle();
    await openTab("tasks");
    const logo = rowOf("Pick the logo");
    const more = logo.querySelector(".rc-more") as HTMLButtonElement;
    const detail = logo.querySelector(".rc-detail") as HTMLElement;
    expect([more.getAttribute("aria-controls"), more.getAttribute("aria-expanded"), detail.hidden]).toEqual([detail.id, "false", true]);
    (logo.querySelector(".rc-title > button.title-link") as HTMLButtonElement).click();
    expect(gw.openChat.mock.calls).toEqual([[WORKER]]);
    // The title opened the chat, and not the row.
    expect(more.getAttribute("aria-expanded")).toBe("false");
    (logo.querySelector(".rc-line") as HTMLElement).click();
    expect([more.getAttribute("aria-expanded"), detail.hidden]).toEqual(["true", false]);
    expect(detail.querySelector(".rc-text")?.textContent).toBe("The page needs one logo before the copy is set.");
    expect(fieldsOf(logo)).toEqual([
      ["Held by", "designer"],
      ["Last said", "Which logo should the page use? I lean to the wordmark. · 4 min ago"],
      ["Owner", "designer"],
      ["Division", "Brand"],
      ["Filed as", "active"],
      ["Raised", "Sat 21 Nov"],
      ["Part of", "Launch the site"],
    ]);
    // Who holds it is the way into their chat, too.
    (logo.querySelector(".rc-fields dd .title-link") as HTMLButtonElement).click();
    expect(gw.openChat).toHaveBeenLastCalledWith(WORKER);
    // The chevron closes it again.
    more.click();
    expect([more.getAttribute("aria-expanded"), detail.hidden]).toEqual(["false", true]);
    // A task no chat holds has its title as text: a press on it opens the row.
    const copy = rowOf("Write the launch page copy");
    expect(copy.querySelector(".rc-title button")).toBeNull();
    (copy.querySelector(".rc-title") as HTMLElement).click();
    expect(copy.querySelector(".rc-more")?.getAttribute("aria-expanded")).toBe("true");
    expect([...panel().querySelectorAll("button")].map((b) => b.textContent ?? "").filter((text) => /\bopen\b/i.test(text))).toEqual([]);
  });

  it("reads an open task's whole history by each id it goes by, newest first, each entry's writer the way into their chat", async () => {
    const gw = start();
    await settle();
    await openTab("tasks");
    const logo = rowOf("Pick the logo");
    (logo.querySelector(".rc-more") as HTMLButtonElement).click();
    await settle();
    for (const taskId of ["T-bbbb222222", "T-bbbb222222-logo"]) expect(gw.request).toHaveBeenCalledWith("journal.query", { sessionKey: LEAD, scope: "tree", taskId, history: true, limit: 100 });
    const history = [...logo.querySelectorAll(".rc-he")].map((li) => [words(li.querySelector(".rc-hm")), li.querySelector(".rc-hn")?.textContent]);
    expect(history).toEqual([
      ["designer · 4 min ago · waiting", "Which logo should the page use?"],
      ["designer · an hour ago · working", "Started on the logo."],
      ["Lead chat · today 11:00 · working", "Filed the logo task for the designer."],
    ]);
    // Each moment has its exact stamp on hover.
    expect(logo.querySelector(".rc-he time")?.getAttribute("title")).toBe("Wed 25 Nov 2026, 12:56:00");
    (logo.querySelectorAll(".rc-he .title-link")[2] as HTMLButtonElement).click();
    expect(gw.openChat).toHaveBeenLastCalledWith(LEAD);
  });

  it("opens the task one names from its title, as a link to that row, and brings it into view with focus", async () => {
    start();
    await settle();
    await openTab("tasks");
    (rowOf("Pick the logo").querySelector(".rc-more") as HTMLButtonElement).click();
    await settle();
    (rowOf("Pick the logo").querySelector(".rc-fields .rc-ref") as HTMLButtonElement).click();
    const launch = rowOf("Launch the site");
    expect(launch.querySelector(".rc-more")?.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(launch.querySelector(".rc-more"));
  });

  // Frank, 26 Nov 2026 09:31: nothing, a read of the arc included, takes an input from the person using it.
  it("never rebuilds the division choice under the person choosing: a new division waits until they leave it", async () => {
    const tasks = [...TASKS];
    const gw = start(fakeGateway({ tasks }));
    await settle();
    await openTab("tasks");
    const select = panel().querySelector(".rc-pick select") as HTMLSelectElement;
    select.focus();
    select.value = "Operations";
    select.dispatchEvent(new Event("change"));
    const before = [...select.options];
    tasks.push(record("T-ffff666666", "Test the release", "active", null, "qa-1a2b3c4d5e6f", "2026-11-25"));
    vi.advanceTimersByTime(60_000);
    await changed(gw);
    // The same choice, the very same options (not drawn again), the same one chosen, and still focused.
    const same = select.options.length === before.length && [...select.options].every((option, i) => option === before[i]);
    expect([document.activeElement === select, select.value, same]).toEqual([true, "Operations", true]);
    select.blur();
    expect([...select.options].map((option) => option.textContent)).toEqual(["All divisions", "Brand", "Lead chat", "Operations", "Qa"]);
    expect(select.value).toBe("Operations");
  });

  it("filters by division and by a search over titles and names", async () => {
    start();
    await settle();
    await openTab("tasks");
    const select = panel().querySelector(".rc-pick select") as HTMLSelectElement;
    const search = panel().querySelector(".rc-search") as HTMLInputElement;
    expect([...select.options].map((option) => option.textContent)).toEqual(["All divisions", "Brand", "Lead chat", "Operations"]);
    select.value = "Operations";
    select.dispatchEvent(new Event("change"));
    expect(sections()).toEqual([["Blocked", "2"]]);
    select.value = "";
    select.dispatchEvent(new Event("change"));
    search.value = "LOGO";
    search.dispatchEvent(new Event("input"));
    expect(sections()).toEqual([["Waiting", "1"]]);
    search.value = "copywriter";
    search.dispatchEvent(new Event("input"));
    expect(sectionTitles("open")).toEqual(["Write the launch page copy"]);
    search.value = "nothing has this title";
    search.dispatchEvent(new Event("input"));
    expect([sections(), (panel().querySelector(".rc-empty") as HTMLElement).textContent]).toEqual([[], "No task matches."]);
  });

  it("names nothing by an id, open rows included: records by their titles, divisions by their names", async () => {
    start();
    await settle();
    await openTab("tasks");
    (panel().querySelector(".rc-fold") as HTMLButtonElement).click();
    for (const more of panel().querySelectorAll<HTMLButtonElement>(".rc-more")) more.click();
    await settle();
    const text = words(panel());
    expect(text).not.toMatch(/\b[TD]-[0-9a-f]{6,}\b/);
    expect(text).not.toContain(BRAND);
    expect(text).not.toContain(OPS);
    // What a task waits on and is blocked by is named by its title, or in words when it is not listed.
    expect(fieldsOf(rowOf("Write the launch page copy")).find(([name]) => name === "Waits on")).toEqual(["Waits on", "“Pick the logo”, and “Audit the old brand”"]);
    expect(fieldsOf(rowOf("<b>Move</b> the domain")).find(([name]) => name === "Blocked by")).toEqual(["Blocked by", "another task at the registrar"]);
  });

  // Frank, 25 Nov 2026: the agents' real avatars, not letters.
  it("puts the face of whoever holds a task beside their name, their agent's own picture", async () => {
    start();
    await settle();
    await openTab("tasks");
    expect(rowOf("Pick the logo").querySelector(".rc-meta .av img")?.getAttribute("src")).toBe("/__avatars__/designer");
    expect(rowOf("Launch the site").querySelector(".rc-meta .av img")?.getAttribute("src")).toBe("/__avatars__/main");
    // An owner the arc has no chat for has the initials of their name, and no picture to ask for.
    const copywriter = rowOf("Write the launch page copy").querySelector(".rc-meta .av") as HTMLElement;
    expect([copywriter.querySelector("img"), copywriter.textContent]).toEqual([null, "CO"]);
  });

  it("writes agents' words as text, never as markup", async () => {
    start();
    await settle();
    await openTab("tasks");
    for (const more of panel().querySelectorAll<HTMLButtonElement>(".rc-more")) more.click();
    await settle();
    expect(panel().querySelector("b, script")).toBeNull();
    for (const img of panel().querySelectorAll("img")) expect(img.parentElement?.classList.contains("av")).toBe(true);
    expect(panel().textContent).toContain(MARKUP);
    expect(panel().textContent).toContain("<b>Move</b> the domain");
  });

  // Frank, 23 Nov 2026: the screen never moves under someone typing or tapping.
  it("holds the list while focus is on it, a new task behind a pill, and draws it once focus leaves", async () => {
    const gw = start();
    await settle();
    await openTab("tasks");
    const more = rowOf("Pick the logo").querySelector(".rc-more") as HTMLButtonElement;
    more.focus();
    gw.journal.unshift(entry(20, 0, LEAD, "active", "Writing the press note.", { taskId: "press" }));
    await changed(gw);
    expect(titlesIn(panel())).not.toContain("Writing the press note.");
    const pill = panel().querySelector(".rc-held > .held-pill") as HTMLButtonElement;
    expect([pill.hidden, pill.textContent]).toEqual([false, "1 new"]);
    more.blur();
    vi.advanceTimersByTime(400);
    expect(sectionTitles("running")).toEqual(["Writing the press note.", `${MARKUP} sketching.`]);
    expect(pill.hidden).toBe(true);
  });

  it("shows Running now and Blocked and on hold at the top of Tasks, above the task filters", async () => {
    const gw = start(
      fakeGateway({
        waiting: [
          {
            id: 40,
            sessionKey: WORKER,
            label: "designer",
            divisionId: BRAND,
            divisionName: "Brand",
            status: "blocked",
            kind: "event",
            scale: "task",
            urgency: "routine",
            taskId: "T-cccc333333",
            headline: "Waiting for registrar",
            note: "Waiting for the registrar to answer.",
            since: NOW - 15 * MIN,
          },
        ],
      }),
    );
    await settle();
    await openTab("tasks");
    const runningWrap = panel().querySelector(".tk-running") as HTMLElement;
    const holdsWrap = panel().querySelector(".tk-holds") as HTMLElement;
    const tools = panel().querySelector(".rc-tools") as HTMLElement;
    expect(runningWrap.hidden).toBe(false);
    expect(holdsWrap.hidden).toBe(false);
    expect(runningWrap.compareDocumentPosition(holdsWrap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(holdsWrap.compareDocumentPosition(tools) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...runningWrap.querySelectorAll(".rr h3")].map((h) => h.textContent)).toEqual(["Lead chat", "designer"]);
    expect(holdsWrap.querySelector(".xr-title")?.textContent).toBe("Waiting for registrar");
    (runningWrap.querySelector(".rr h3 .title-link") as HTMLButtonElement).click();
    expect(gw.openChat).toHaveBeenCalledWith(LEAD);
  });

  it("keeps saying Still reading across a timeout until filed tasks answer, and shows Try again on a real failure", async () => {
    const gw = start(fakeGateway({ holdRecords: true }));
    await settle();
    await openTab("tasks");
    expect(note().textContent).toBe("Reading the filed tasks…");

    vi.advanceTimersByTime(6_000);
    await settle();
    expect(note().textContent).toBe("Still reading the tasks. This can take a minute or two.");

    // First read times out: stays on "Still reading…" and retries without showing Try again.
    vi.advanceTimersByTime(24_000);
    gw.release({ ok: false, error: { code: "timeout", message: "Request arc.records.list timed out" } });
    await settle();
    expect(note().textContent).toBe("Still reading the tasks. This can take a minute or two.");
    const retry = panel().querySelector(".rc-retry") as HTMLButtonElement;
    expect(retry).toBeTruthy();
    expect(retry.hidden).toBe(true);

    // A real failure (connection lost) shows the failure line and Try again at once.
    gw.release({ ok: false, error: { code: "connection_lost", message: "Connection closed" } });
    await settle();
    expect(note().textContent).toBe(`The tasks couldn't be read just now. ${JOURNAL_ONLY}`);
    expect([retry.hidden, retry.textContent]).toEqual([false, "Try again"]);

    retry.click();
    await settle();
    expect(note().textContent).toBe("Reading the filed tasks…");
    gw.release({ ok: true, payload: { ok: true, items: TASKS, truncated: false } });
    await settle();
    expect(retry.hidden).toBe(true);
    expect(sectionTitles("waiting")).toEqual(["Pick the logo"]);
  });

  it("keeps filed tasks on screen when a 60 s re-read fails and while Try again reads, and removes them on refused", async () => {
    const gw = start(fakeGateway({ holdRecords: true }));
    await settle();
    await openTab("tasks");
    gw.release({ ok: true, payload: { ok: true, items: TASKS, truncated: false } });
    await settle();
    expect(sectionTitles("waiting")).toEqual(["Pick the logo"]);
    expect(sectionTitles("open")).toContain("Write the launch page copy");

    // 60 s re-read fails: filed tasks stay on screen with the failure line (no JOURNAL_ONLY) and Try again.
    vi.advanceTimersByTime(60_000);
    gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "journal" });
    vi.advanceTimersByTime(400);
    await settle();
    gw.release({ ok: false, error: { code: "connection_lost", message: "Connection closed" } });
    await settle();
    expect(sectionTitles("waiting")).toEqual(["Pick the logo"]);
    expect(sectionTitles("open")).toContain("Write the launch page copy");
    expect(note().textContent).toBe("The tasks couldn't be read just now.");
    const retry = panel().querySelector(".rc-retry") as HTMLButtonElement;
    expect([retry.hidden, retry.textContent]).toEqual([false, "Try again"]);

    // Clicking Try again keeps the filed tasks on screen while reading (including past 6 s slow line).
    retry.click();
    await settle();
    expect(sectionTitles("waiting")).toEqual(["Pick the logo"]);
    expect(sectionTitles("open")).toContain("Write the launch page copy");
    expect(note().textContent).toBe("Reading the filed tasks…");
    expect(retry.hidden).toBe(true);
    vi.advanceTimersByTime(6_000);
    await settle();
    expect(note().textContent).toBe("Still reading the tasks. This can take a minute or two.");
    expect(sectionTitles("open")).toContain("Write the launch page copy");

    // Refused removes the filed tasks and falls back to journal with JOURNAL_ONLY.
    gw.release(refusal("no_record_repo"));
    await settle();
    expect(sectionTitles("open")).not.toContain("Write the launch page copy");
    expect(note().textContent).toContain(JOURNAL_ONLY);
    expect(retry.hidden).toBe(true);
  });
});
