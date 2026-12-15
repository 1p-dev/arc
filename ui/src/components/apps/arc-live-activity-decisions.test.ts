import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, arcLiveScripts, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * Filed decisions in Live arc's Activity tab (T-1215 + A-1125-47):
 * - In the default Activity feed, settled filed decisions decided by the operator render as "You decided <title>"
 *   (matched against `PlayerOne.context().person.name`, never hardcoded), and other settled decisions render as
 *   "<Author> decided <title>", ordered chronologically by their "Decided by" timestamp when present. Open decisions
 *   stay out of the calm feed. Clicking the title opens that decision on the Decisions tab.
 * - With "Show everything" switched on, the full-log decision lines appear alongside every journal entry and obey
 *   the full-log filters.
 */

const ROOT = "agent:main:lead";
const WORKER = "agent:designer:worker-1";
const BRAND = "brand-4c2f9a1b0000";
const OPS = "arc-000000000000";
const MIN = 60_000;
const NOW = new Date(2026, 11, 15, 12, 0).getTime();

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
  role: "worker",
  kind: "status",
  scale: "task",
  urgency: "notable",
  status: "active",
  taskId: `task-${id}`,
  headline: note,
  note,
  files: [],
  divisions: [BRAND],
  runtime: false,
  currentStatus: null,
  ...extra,
});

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

const journal = (): Entry[] => [
  entry(4, NOW - 2 * MIN, "Drawing the logo"),
  entry(3, NOW - 90 * MIN, "Sent the proofs"),
  entry(2, NOW - 16 * 60 * MIN, "Chose the paper"),
  entry(1, NOW - 27 * 60 * MIN, "Started the brief"),
];

const DECISIONS = () => [
  decision("D-1111aaaa", "The wordmark is the logo", BRAND, ymd(0), { owner: "Alex (09:30, through Lead)", summary: "It reads at small sizes." }),
  decision("D-2222bbbb", "Ship on Fridays", OPS, ymd(0), { owner: "Ops lead (11:15)", summary: "Weekly release train." }),
  decision("D-3333cccc", "Retire the old site", BRAND, ymd(1), { status: "open", open: true }),
  decision("D-4444dddd", "An old ruling", OPS, ymd(60)),
  decision("D-5555eeee", "A ruling with no day", OPS, ""),
];

type Params = Record<string, unknown>;
const URGENCIES = ["routine", "notable", "major", "emergency"];
const UNKNOWN = { ok: false, error: { code: "INVALID_REQUEST", message: "unknown method" } };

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
          (params.runtime === true || !e.runtime) &&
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
      return { ok: true, payload: { ok: true, scope: "all", project: "proj-1", entries: matching.slice(from, from + limit), nextCursor: next, next } };
    }
    if (method === "arc.records.list") {
      recordReads.push({ ...params });
      if (params.kind === "task") return { ok: true, payload: { ok: true, items: [], total: 0, totals: {}, truncated: false } };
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

function mount(sdk: Sdk = fakeSdk(), operatorName = "Alex Morgan") {
  runArcLiveScripts(PAGE_SCRIPTS);
  const openChat = vi.fn();
  const showDecision = vi.fn();
  const ctx = { gw: () => sdk, chat: () => ROOT, openChat, open: vi.fn(), showDecision, personName: () => operatorName };
  const page = (window as unknown as { ArcLiveActivity: { mount: (ctx: unknown) => Page } }).ArcLiveActivity.mount(ctx);
  document.body.appendChild(page.el);
  const read = () => page.update({ tree: TREE, waiting: { items: [], truncated: false }, needs: { items: [], truncated: false }, entries: [] }, Date.now());
  return { page, sdk, openChat, showDecision, read };
}

async function settle() {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
}

async function shown(sdk: Sdk = fakeSdk(), operatorName = "Alex Morgan") {
  const app = mount(sdk, operatorName);
  app.read();
  app.page.shown();
  await settle();
  return app;
}

const feedRows = () => [...document.querySelectorAll<HTMLElement>(".act-f-row")];
const decidedFeedRows = () => feedRows().filter((r) => r.querySelector(".act-f-verb")?.textContent === "decided");
const logDecisionLines = () => [...document.querySelectorAll<HTMLElement>(".act-line")];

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

describe("filed decisions in the Activity feed", () => {
  it("renders operator-decided settled decisions as 'You decided' and other settled decisions as '<Author> decided', in chronological order, skipping open/old/undated ones", async () => {
    const { showDecision, openChat } = await shown();
    const rows = decidedFeedRows();
    expect(
      rows.map((r) => ({
        time: r.querySelector(".act-f-time")?.textContent,
        who: r.querySelector(".act-f-who")?.textContent,
        verb: r.querySelector(".act-f-verb")?.textContent,
        title: r.querySelector(".act-f-title")?.textContent,
        kind: r.dataset.kind,
      })),
    ).toEqual([
      { time: "11:15", who: "Ops lead", verb: "decided", title: "Ship on Fridays", kind: "normal" },
      { time: "09:30", who: "You", verb: "decided", title: "The wordmark is the logo", kind: "you" },
    ]);

    // Expanding shows the decision summary as grey detail.
    (rows[1].querySelector(".act-f-more") as HTMLButtonElement).click();
    expect(rows[1].querySelector(".act-f-detail")?.textContent).toBe("It reads at small sizes.");

    // Clicking title opens Decisions tab, not a chat.
    (rows[1].querySelector(".act-f-title") as HTMLButtonElement).click();
    expect(showDecision).toHaveBeenCalledWith("rec:D-1111aaaa");
    expect(openChat).not.toHaveBeenCalled();
  });

  it("stays silent when the records feed is refused or unavailable", async () => {
    for (const decisions of ["unknown", "refused"] as const) {
      document.body.innerHTML = "";
      clearArcLiveGlobals();
      for (const name of GLOBALS) delete (window as unknown as Record<string, unknown>)[name];
      await shown(fakeSdk({ decisions }));
      expect(decidedFeedRows()).toEqual([]);
      expect((document.querySelector(".act-state") as HTMLElement).textContent).toBe("");
    }
  });

  it("keeps full-log decision lines in Show everything mode", async () => {
    await shown();
    (document.getElementById("act-show-everything") as HTMLButtonElement).click();
    await settle();
    expect(logDecisionLines().map((r) => r.querySelector(".act-t")?.textContent)).toEqual([
      "Ship on Fridays",
      "The wordmark is the logo",
      "Retire the old site",
    ]);
  });
});

describe("a decision line on the whole app", () => {
  const SETTLED_STEP = 24;
  const THIRTY = () =>
    Array.from({ length: 30 }, (_, i) =>
      decision(`D-${String(i + 1).padStart(4, "0")}aaaa`, `Ruling number ${i + 1}`, OPS, ymd(i + 1), { owner: "Alex" }),
    );

  function gateway() {
    const sdk = fakeSdk({ entries: [entry(1, NOW - 40 * 24 * 60 * MIN, "The very first note")], decisions: THIRTY() });
    const request = vi.fn(async (method: string, params: Params): Promise<unknown> => {
      if (method === "arc.records.list" && params.kind === "decision") {
        const feed = (await sdk.request(method, params)) as { payload: { items: Array<Record<string, unknown> & { open: boolean; date: string; id: string }> } };
        let items = feed.payload.items;
        if (typeof params.open === "boolean") items = items.filter((d) => d.open === params.open);
        items = [...items].sort((a, b) => b.date.localeCompare(a.date));
        const limit = typeof params.limit === "number" ? params.limit : 200;
        return { ok: true, payload: { ok: true, items: items.slice(0, limit), total: items.length, totals: {}, truncated: items.length > limit } };
      }
      if (method === "arc.tree") return { ok: true, payload: { ok: true, ...TREE } };
      if (method === "arc.waiting" || method === "arc.needs") return { ok: true, payload: { ok: true, rootKey: ROOT, truncated: false, items: [] } };
      return sdk.request(method, params);
    });
    return {
      request,
      openChat: vi.fn(),
      open: vi.fn(),
      setView: vi.fn(),
      status: "connected",
      on: () => () => {},
      onStatus: () => () => {},
    };
  }

  function start(gw = gateway()) {
    window.history.replaceState(null, "", `/?chat=${encodeURIComponent(ROOT)}`);
    document.body.innerHTML = new DOMParser().parseFromString(arcLiveFile("index.html"), "text/html").body.innerHTML;
    (window as unknown as { PlayerOne: unknown }).PlayerOne = {
      connect: () => Promise.resolve(gw),
      context: () => ({ projectId: "proj-1", sessionKey: ROOT, person: { id: "c1", name: "Alex Morgan" } }),
    };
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
    const oldest = decidedFeedRows().find((row) => row.querySelector(".act-f-title")?.textContent === `Ruling number ${SETTLED_STEP + 6}`) as HTMLElement;
    expect(oldest).toBeTruthy();
    expect(oldest.querySelector(".act-f-who")?.textContent).toBe("You");
    (oldest.querySelector(".act-f-title") as HTMLButtonElement).click();
    await settle();
    await settle();
    expect(document.getElementById("tab-decisions")?.getAttribute("aria-selected")).toBe("true");
    const row = [...document.querySelectorAll<HTMLElement>("#panel-decisions .rc")].find((r) => r.querySelector(".rc-title")?.textContent === `Ruling number ${SETTLED_STEP + 6}`) as HTMLElement;
    expect(row).toBeTruthy();
    expect(row.querySelector(".xr-more")?.getAttribute("aria-expanded")).toBe("true");
  });
});
