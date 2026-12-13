import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, arcLiveScripts, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * The filed decisions as lines of the live arc's Activity tab (A-1125-47, Frank 25 Nov 2026: Arc adds a short Activity
 * line by itself when a decision file is added, so nobody writes a decision twice). The tab reads the decisions through
 * the records feed as Decisions does (`arc.records.list`, `kind: "decision"`), and draws a line for each, in the day
 * its file is dated, from the file's own title, division and status, among the journal's entries. Nothing is written to
 * the journal. A line is the way to that decision on the Decisions page.
 */

const ROOT = "agent:main:lead";
const WORKER = "agent:designer:worker-1";
const BRAND = "brand-4c2f9a1b0000";
const OPS = "ops-abcdef012345";
const MIN = 60_000;
/** Noon in the viewer's own time, so a day is the same day in every time zone. */
const NOW = new Date(2026, 10, 25, 12, 0).getTime();

const ymd = (daysAgo: number) => {
  const d = new Date(NOW);
  d.setDate(d.getDate() - daysAgo);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const TREE = {
  rootKey: ROOT,
  truncated: false,
  divisions: [
    { id: BRAND, name: "Brand", leadKey: WORKER, managerKeys: [WORKER], counts: {} },
    { id: OPS, name: "Operations", leadKey: null, managerKeys: [], counts: {} },
  ],
  sessions: [
    { key: ROOT, parentKey: null, depth: 0, agentId: "main", title: "Lead chat", label: null, description: null, firstLine: null, role: "manager", state: "running", halted: false, divisionId: null, divisionName: null, statusLine: null, lastActiveAt: null, latestEntry: null },
    { key: WORKER, parentKey: ROOT, depth: 1, agentId: "designer", title: null, label: "designer", description: null, firstLine: null, role: "worker", state: "running", halted: false, divisionId: BRAND, divisionName: "Brand", statusLine: null, lastActiveAt: null, latestEntry: null },
  ],
};

type Entry = Record<string, unknown> & { id: number; at: number; note: string };
const entry = (id: number, at: number, note: string, extra: Record<string, unknown> = {}): Entry => ({
  id,
  at,
  who: "designer",
  sessionKey: WORKER,
  rootKey: ROOT,
  arc: ROOT,
  kind: "status",
  scale: "task",
  urgency: "notable",
  status: "active",
  taskId: null,
  note,
  files: [],
  divisions: [BRAND],
  runtime: false,
  currentStatus: null,
  ...extra,
});

/** A decision as the records feed answers it (`runtime/src/arc-live/records/parse.ts`). */
const decision = (id: string, title: string, division: string, date: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind: "decision",
  title,
  status: "decided",
  owner: null,
  division,
  date,
  summary: "",
  file: `${division}/decisions/${id}.md`,
  url: `https://github.com/acme/records/blob/HEAD/${division}/decisions/${id}.md`,
  ...extra,
});

/** Today and yesterday's journal: two entries each, newest first. */
const journal = (): Entry[] => [
  entry(4, NOW - 2 * MIN, "Drawing the logo."),
  entry(3, NOW - 90 * MIN, "Sent the proofs."),
  entry(2, NOW - 16 * 60 * MIN, "Chose the paper."),
  entry(1, NOW - 27 * 60 * MIN, "Started the brief."),
];

const DECISIONS = () => [
  decision("D-1111aaaa", "The wordmark is the logo", BRAND, ymd(0), { owner: "Frank (09:30, through Mai)", summary: "It reads at small sizes." }),
  decision("D-2222bbbb", "Ship on Fridays", OPS, ymd(0)),
  decision("D-3333cccc", "Retire the old site", BRAND, ymd(1), { status: "open", open: true }),
  decision("D-4444dddd", "An old ruling", OPS, ymd(60)),
  decision("D-5555eeee", "A ruling with no day", OPS, ""),
];

type Params = Record<string, unknown>;
const URGENCIES = ["routine", "notable", "major", "emergency"];
const UNKNOWN = { ok: false, error: { code: "INVALID_REQUEST", message: "unknown method" } };

/** `journal.query` as the journal answers it (its filters, newest first, a page at a time) and `arc.records.list` as the feed does. */
function fakeSdk(opts: { entries?: Entry[]; decisions?: unknown[] | "unknown" | "refused" } = {}) {
  const journalReads: Params[] = [];
  const recordReads: Params[] = [];
  const state = { entries: opts.entries ?? journal(), decisions: opts.decisions ?? DECISIONS() };
  const request = vi.fn(async (method: string, params: Params): Promise<unknown> => {
    if (method === "journal.query") {
      journalReads.push({ ...params });
      const least = URGENCIES.indexOf((params.minUrgency as string | undefined) ?? "routine");
      const needle = typeof params.text === "string" ? params.text.toLowerCase() : null;
      const matching = state.entries.filter(
        (e) =>
          (!params.status || e.status === params.status) &&
          (!params.kind || e.kind === params.kind) &&
          (!params.who || e.sessionKey === params.who) &&
          (!params.division || (e.divisions as string[]).includes(params.division as string)) &&
          (needle === null || e.note.toLowerCase().includes(needle)) &&
          URGENCIES.indexOf(e.urgency as string) >= least,
      );
      const from = params.cursor ? Number(params.cursor) : 0;
      const limit = Number(params.limit ?? 20);
      const next = from + limit < matching.length ? String(from + limit) : null;
      return { ok: true, payload: { ok: true, scope: "tree", project: null, entries: matching.slice(from, from + limit), nextCursor: next, next } };
    }
    if (method === "arc.records.list") {
      recordReads.push({ ...params });
      if (state.decisions === "unknown") return UNKNOWN;
      if (state.decisions === "refused") return { ok: true, payload: { ok: false, code: "no_record_repo", message: "The runtime's own words." } };
      const items = (state.decisions as Array<Record<string, unknown>>).map((d) => ({ ...d, open: d.open === true }));
      return { ok: true, payload: { ok: true, items, total: items.length, totals: {}, truncated: false } };
    }
    return UNKNOWN;
  });
  return { request, journalReads, recordReads, state };
}
type Sdk = ReturnType<typeof fakeSdk>;
type Page = { el: HTMLElement; update: (read: unknown, now: number) => void; shown: () => void };

const PAGE_SCRIPTS = ["dom.js", "model.js", "reads.js", "records-model.js", "records-read.js", "activity-model.js", "activity-rows.js", "activity.js"];
const GLOBALS = ["ArcLiveActivity", "ArcLiveActivityModel", "ArcLiveActivityRows", "ArcLiveRecordsModel", "ArcLiveRecordsRead", "ArcLiveRecordsRows", "PlayerOneUI"];

function mount(sdk: Sdk = fakeSdk()) {
  runArcLiveScripts(PAGE_SCRIPTS);
  const openChat = vi.fn();
  const showDecision = vi.fn();
  const ctx = { gw: () => sdk, chat: () => ROOT, openChat, open: vi.fn(), showDecision };
  const page = (window as unknown as { ArcLiveActivity: { mount: (ctx: unknown) => Page } }).ArcLiveActivity.mount(ctx);
  document.body.appendChild(page.el);
  const read = () => page.update({ tree: TREE, waiting: { items: [], truncated: false }, needs: { items: [], truncated: false }, entries: [] }, Date.now());
  return { page, sdk, openChat, showDecision, read };
}

async function settle() {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
}

async function shown(sdk: Sdk = fakeSdk()) {
  const app = mount(sdk);
  app.read();
  app.page.shown();
  await settle();
  return app;
}

/** The list as drawn, top to bottom: a day's line, a decision's line, an entry's row. */
const listed = () =>
  [...document.querySelectorAll<HTMLElement>(".act-list > li")].map((li) => {
    if (li.classList.contains("act-day")) return `# ${li.textContent}`;
    const title = li.querySelector(".act-t")?.textContent;
    return `${li.classList.contains("act-line") ? "decision" : "entry"}: ${title}`;
  });
const lines = () => [...document.querySelectorAll<HTMLElement>(".act-line")];
const lineTitles = () => lines().map((row) => row.querySelector(".act-t")?.textContent);
const buttonIn = (root: ParentNode, name: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name);
const chip = (name: string) => buttonIn(document.querySelector(".act-kinds") as HTMLElement, name) as HTMLButtonElement;
const searchBox = () => document.querySelector<HTMLInputElement>('.act input[type="search"]') as HTMLInputElement;

function choose(label: string, optionText: string) {
  const select = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`) as HTMLSelectElement;
  const option = [...select.options].find((o) => o.textContent === optionText);
  if (!option) throw new Error(`${label} has no ${optionText}: ${[...select.options].map((o) => o.textContent).join(", ")}`);
  select.value = option.value;
  select.dispatchEvent(new Event("change"));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  clearArcLiveGlobals();
  for (const name of GLOBALS) delete (window as unknown as Record<string, unknown>)[name];
});

describe("a filed decision stands in the Activity tab as a line of its own", () => {
  it("is drawn in the day its file is dated, ahead of that day's entries, from the file's title, division and status", async () => {
    await shown();
    expect(listed()).toEqual([
      "# Today",
      // The one with a time in its "Decided by" line first, as on the Decisions page; then the rest by title.
      "decision: The wordmark is the logo",
      "decision: Ship on Fridays",
      "entry: Drawing the logo.",
      "entry: Sent the proofs.",
      "# Yesterday",
      "decision: Retire the old site",
      "entry: Chose the paper.",
      "entry: Started the brief.",
    ]);
    const [wordmark, fridays, retire] = lines();
    const said = (row: HTMLElement) => [row.querySelector(".act-who")?.textContent, (row.querySelector(".act-dv") as HTMLElement).textContent, row.querySelector(".act-w")?.textContent];
    expect(said(wordmark)).toEqual(["Decision filed", "Brand", "decided"]);
    // "Decision filed · Brand": a dot between the two and none after, since a line has no time to follow.
    expect([...wordmark.querySelectorAll(".act-m .act-sep")].length).toBe(1);
    expect((wordmark.querySelector(".act-m") as HTMLElement).textContent).toBe("Decision filed·Branddecided");
    expect(said(fridays)).toEqual(["Decision filed", "Operations", "decided"]);
    // A decision not decided yet says so as the file does, in the tone Decisions gives it.
    expect(said(retire)).toEqual(["Decision filed", "Brand", "open"]);
    expect(retire.querySelector(".act-s .dot")?.className).toBe("dot warn");
    expect(wordmark.querySelector(".act-s .dot")?.className).toBe("dot done");
  });

  it("has no line for a decision more than a week old once the journal is read to its start, nor for one with no day", async () => {
    await shown();
    expect(lineTitles()).not.toContain("An old ruling");
    expect(lineTitles()).not.toContain("A ruling with no day");
  });

  it("writes nothing to the journal: it reads the feed, and only reads", async () => {
    const sdk = fakeSdk();
    await shown(sdk);
    const methods = sdk.request.mock.calls.map(([method]) => method);
    expect(new Set(methods)).toEqual(new Set(["journal.query", "arc.records.list"]));
  });

  it("reads the decisions as Decisions does, all of them newest first, when its tab is shown and at most once a minute after", async () => {
    const sdk = fakeSdk();
    const { page, read } = mount(sdk);
    read();
    await settle();
    expect(sdk.recordReads).toEqual([]);
    page.shown();
    await settle();
    expect(sdk.recordReads).toEqual([{ sessionKey: ROOT, kind: "decision", limit: 1000, order: "newest" }]);
    page.shown();
    read();
    await settle();
    expect(sdk.recordReads).toHaveLength(1);
    vi.advanceTimersByTime(61_000);
    read();
    await settle();
    expect(sdk.recordReads).toHaveLength(2);
  });

  it("brings in a decision filed since the last read, without anyone writing it in the journal", async () => {
    const sdk = fakeSdk();
    const { read } = await shown(sdk);
    expect(lineTitles()).not.toContain("A new ruling");
    (sdk.state.decisions as unknown[]).push(decision("D-6666ffff", "A new ruling", OPS, ymd(0)));
    vi.advanceTimersByTime(61_000);
    read();
    await settle();
    expect(lineTitles()).toContain("A new ruling");
  });

  it("is the journal alone where the records feed is refused or not there, with nothing said about it", async () => {
    for (const decisions of ["unknown", "refused"] as const) {
      document.body.innerHTML = "";
      clearArcLiveGlobals();
      for (const name of GLOBALS) delete (window as unknown as Record<string, unknown>)[name];
      await shown(fakeSdk({ decisions }));
      expect(lines()).toEqual([]);
      expect(listed()).toEqual(["# Today", "entry: Drawing the logo.", "entry: Sent the proofs.", "# Yesterday", "entry: Chose the paper.", "entry: Started the brief."]);
      expect((document.querySelector(".act-state") as HTMLElement).textContent).toBe("");
    }
  });

  it("shows a title as text, never as markup", async () => {
    const sdk = fakeSdk({ decisions: [decision("D-7777aaaa", "<img src=x onerror=alert(1)> Ship it", OPS, ymd(0))] });
    await shown(sdk);
    expect(lineTitles()).toEqual(["<img src=x onerror=alert(1)> Ship it"]);
    expect(document.querySelector(".act-line img")).toBeNull();
  });
});

describe("how far back the decision lines go", () => {
  /** Fifty recent entries across today and yesterday, then ten from twelve days ago, so the journal has an older page. */
  const longJournal = (): Entry[] => [
    ...Array.from({ length: 50 }, (_, i) => entry(100 - i, NOW - (i + 1) * 30 * MIN, `Recent step ${i}.`)),
    ...Array.from({ length: 10 }, (_, i) => entry(40 - i, NOW - (12 * 24 * 60 + i * 30) * MIN, `Old step ${i}.`)),
  ];
  const DEEP = () => [
    decision("D-8888aaaa", "Today's ruling", OPS, ymd(0)),
    decision("D-9999bbbb", "A ruling from five days ago", OPS, ymd(5)),
    decision("D-aaaa1111", "A ruling from eleven days ago", OPS, ymd(11)),
    decision("D-bbbb2222", "A ruling from twenty days ago", OPS, ymd(20)),
  ];

  it("goes as far back as the days the list has read, and 'Show older' brings the decisions of the days it reaches", async () => {
    await shown(fakeSdk({ entries: longJournal(), decisions: DEEP() }));
    // The oldest entry read is a day ago: a decision of five days ago is not in what the list covers yet.
    expect(lineTitles()).toEqual(["Today's ruling"]);
    (buttonIn(document, "Show older") as HTMLButtonElement).click();
    await settle();
    expect(lineTitles()).toEqual(["Today's ruling", "A ruling from five days ago", "A ruling from eleven days ago"]);
  });
});

describe("the filters of the Activity tab and the decision lines", () => {
  it.each([
    ["a status", () => chip("Working").click()],
    ["Notable and above", () => (buttonIn(document, "Notable and above") as HTMLButtonElement).click()],
    ["a kind", () => choose("Kind", "Events")],
    ["a person", () => choose("Person", "designer")],
  ])("hide the lines when %s is chosen, since a file has none of it", async (_name, act) => {
    await shown();
    expect(lines().length).toBeGreaterThan(0);
    act();
    await settle();
    expect(lines()).toEqual([]);
  });

  it("keep one division's lines when it is chosen, and its search words apply to a line's title and summary", async () => {
    await shown();
    choose("Division", "Brand");
    await settle();
    expect(lineTitles()).toEqual(["The wordmark is the logo", "Retire the old site"]);
    choose("Division", "All divisions");
    await settle();
    searchBox().value = "fridays";
    searchBox().dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(400);
    await settle();
    expect(lineTitles()).toEqual(["Ship on Fridays"]);
    // The words are found in a decision's summary too.
    searchBox().value = "small sizes";
    searchBox().dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(400);
    await settle();
    expect(lineTitles()).toEqual(["The wordmark is the logo"]);
  });

  it("show every line again once the filters are cleared", async () => {
    await shown();
    chip("Working").click();
    await settle();
    expect(lines()).toEqual([]);
    chip("All").click();
    await settle();
    expect(lineTitles()).toEqual(["The wordmark is the logo", "Ship on Fridays", "Retire the old site"]);
  });
});

describe("a decision line is the way to that decision on the Decisions page", () => {
  it("goes there from its title and from a press anywhere on the line, and opens no chat", async () => {
    const { showDecision, openChat } = await shown();
    const [wordmark, fridays] = lines();
    (wordmark.querySelector(".act-t") as HTMLButtonElement).click();
    expect(showDecision.mock.calls).toEqual([["rec:D-1111aaaa"]]);
    (fridays.querySelector(".act-h") as HTMLElement).click();
    expect(showDecision.mock.calls).toEqual([["rec:D-1111aaaa"], ["rec:D-2222bbbb"]]);
    expect(openChat).not.toHaveBeenCalled();
    // The title is a button, so the keyboard reaches it.
    expect(wordmark.querySelector(".act-t")?.tagName).toBe("BUTTON");
  });
});

describe("a decision line on the whole app", () => {
  const SETTLED_STEP = 24;
  /** Thirty settled decisions, one a day from a day ago, and a journal entry older than all of them. */
  const THIRTY = () => Array.from({ length: 30 }, (_, i) => decision(`D-${String(i + 1).padStart(4, "0")}aaaa`, `Ruling number ${i + 1}`, OPS, ymd(i + 1)));

  function gateway() {
    const sdk = fakeSdk({ entries: [entry(1, NOW - 40 * 24 * 60 * MIN, "The very first note.")], decisions: THIRTY() });
    const events: Record<string, Array<(payload: unknown) => void>> = {};
    const request = vi.fn(async (method: string, params: Params): Promise<unknown> => {
      if (method === "arc.records.list" && params.kind === "decision") {
        const feed = (await sdk.request(method, params)) as { payload: { items: Array<Record<string, unknown> & { open: boolean; date: string; id: string }> } };
        let items = feed.payload.items;
        if (typeof params.open === "boolean") items = items.filter((d) => d.open === params.open);
        // Newest first, as asked, then the page.
        items = [...items].sort((a, b) => b.date.localeCompare(a.date));
        const limit = typeof params.limit === "number" ? params.limit : 200;
        return { ok: true, payload: { ok: true, items: items.slice(0, limit), total: items.length, totals: {}, truncated: items.length > limit } };
      }
      if (method === "arc.tree") return { ok: true, payload: { ok: true, ...TREE } };
      if (method === "arc.waiting") return { ok: true, payload: { ok: true, rootKey: ROOT, truncated: false, items: [] } };
      if (method === "arc.needs") return { ok: true, payload: { ok: true, rootKey: ROOT, truncated: false, items: [] } };
      return sdk.request(method, params);
    });
    return {
      request,
      openChat: vi.fn(),
      open: vi.fn(),
      setView: vi.fn(),
      status: "connected",
      on: (event: string, fn: (payload: unknown) => void) => {
        (events[event] ??= []).push(fn);
        return () => {};
      },
      onStatus: () => () => {},
    };
  }

  function start(gw = gateway()) {
    window.history.replaceState(null, "", `/?chat=${encodeURIComponent(ROOT)}`);
    document.body.innerHTML = new DOMParser().parseFromString(arcLiveFile("index.html"), "text/html").body.innerHTML;
    (window as unknown as { PlayerOne: unknown }).PlayerOne = { connect: () => Promise.resolve(gw) };
    runArcLiveScripts(arcLiveScripts().filter((name) => !name.startsWith("__ui/") && !["org.js", "chats.js"].includes(name)));
    return gw;
  }

  afterEach(() => {
    for (const name of Object.keys(window)) if (name.startsWith("ArcLive")) delete (window as unknown as Record<string, unknown>)[name];
  });

  it("opens the decision it names on the Decisions page, reading on until that page lists it", async () => {
    start();
    await settle();
    (document.getElementById("tab-activity") as HTMLButtonElement).click();
    await settle();
    // The oldest of the thirty is further than the Decisions page's first 24 settled.
    const oldest = lines().find((row) => row.querySelector(".act-t")?.textContent === `Ruling number ${SETTLED_STEP + 6}`) as HTMLElement;
    expect(oldest).toBeTruthy();
    (oldest.querySelector(".act-t") as HTMLButtonElement).click();
    await settle();
    await settle();
    expect(document.getElementById("tab-decisions")?.getAttribute("aria-selected")).toBe("true");
    const row = [...document.querySelectorAll<HTMLElement>("#panel-decisions .rc")].find((r) => r.querySelector(".rc-title")?.textContent === `Ruling number ${SETTLED_STEP + 6}`) as HTMLElement;
    expect(row).toBeTruthy();
    expect(row.querySelector(".xr-more")?.getAttribute("aria-expanded")).toBe("true");
  });
});
