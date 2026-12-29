import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, arcLiveScripts, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * The live arc's Activity tab (`runtime/assets/apps/arc-live/activity.js`, `activity-rows.js`, `activity-model.js`):
 *
 * - Default view (T-1215): project-scoped calm activity feed (`journal.query` with `scope: "all"`, never filtering on
 *   `arc` or `sessionKey`), one line per task updated in place, day groups, fixed verb set, filed task titles with
 *   journal headlines as expandable grey detail, lead-only milestones, missing role read as worker, pending asks from
 *   `arc.needs`, "You decided" from filed decisions, settled inbox seam ("You answered" / "You dismissed"), and
 *   input + scroll stability (`dom.held` with `scrollHold: true`).
 * - Quiet "Show everything" switch: reveals the full project log (`history: true, runtime: true`) with status,
 *   division, person, kind, notable and text filters plus task history for debugging.
 */

const ROOT = "agent:main:lead";
const WORKER = "agent:designer:worker-1";
const HELPER = "agent:main:helper";
const OPS_LEAD = "agent:ops:lead";
const OPS_TEAM = "agent:ops:team-chat";
const BRAND = "brand-4c2f9a1b";
const OPS = "ops-abcdef012345";
const OPS_TEAM_LABEL = "team-chat-ops-manager-89d554ad";
const MIN = 60_000;
/** Noon in the viewer's own time: today, yesterday and earlier days match in every time zone. */
const NOW = new Date(2026, 11, 15, 12, 0).getTime();
const MACHINE_ID = /(^|[^0-9a-z])(?=[0-9]*[a-f])[0-9a-f]{8,}($|[^0-9a-z])/i;

const session = (key: string, parentKey: string | null, fields: Record<string, unknown>) => ({
  key,
  parentKey,
  depth: parentKey ? 1 : 0,
  title: null,
  label: null,
  description: null,
  firstLine: null,
  agentId: key.split(":")[1],
  role: parentKey ? "worker" : "manager",
  state: "running",
  halted: false,
  divisionId: null,
  divisionName: null,
  statusLine: null,
  lastActiveAt: null,
  latestEntry: null,
  ...fields,
});

const TREE = {
  rootKey: ROOT,
  truncated: false,
  divisions: [
    { id: BRAND, name: "Brand", leadKey: WORKER, managerKeys: [WORKER] },
    { id: OPS, name: "Ops", leadKey: OPS_LEAD, managerKeys: [OPS_LEAD] },
  ],
  sessions: [
    session(ROOT, null, { title: "Arc lead", role: "manager" }),
    session(WORKER, ROOT, { label: "Ada", divisionId: BRAND, divisionName: "Brand", role: "worker" }),
    session(HELPER, ROOT, { title: "Wren", role: "worker" }),
    session(OPS_LEAD, ROOT, { label: `${OPS}:lead`, divisionId: OPS, divisionName: "Ops", role: "manager" }),
    session(OPS_TEAM, OPS_LEAD, { label: OPS_TEAM_LABEL, divisionId: OPS, divisionName: "Ops", role: "worker" }),
  ],
};

const WHO: Record<string, string> = {
  [ROOT]: "Arc lead",
  [WORKER]: "Ada",
  [HELPER]: "Wren",
  [OPS_LEAD]: `${OPS}:lead`,
  [OPS_TEAM]: OPS_TEAM_LABEL,
};
const DIVISIONS: Record<string, string[]> = { [WORKER]: [BRAND], [OPS_LEAD]: [OPS], [OPS_TEAM]: [OPS] };

type Entry = {
  id: number;
  at: number;
  who: string;
  sessionKey: string;
  rootKey: string;
  arc: string | null;
  role: string | null;
  kind: string;
  scale: string;
  urgency: string;
  status: string;
  taskId: string | null;
  note: string;
  files: string[];
  divisions: string[];
  runtime: boolean;
  currentStatus: string | null;
  headline?: string;
  waitsOn?: { kind: string; ref: string };
};

const entry = (id: number, minAgo: number, sessionKey: string, status: string, note: string, extra: Partial<Entry> = {}): Entry => ({
  id,
  at: NOW - minAgo * MIN,
  who: WHO[sessionKey] ?? sessionKey,
  sessionKey,
  rootKey: ROOT,
  arc: ROOT,
  role: sessionKey === ROOT || sessionKey === OPS_LEAD ? "manager" : "worker",
  kind: "status",
  scale: "task",
  urgency: "routine",
  status,
  taskId: null,
  note,
  files: [],
  divisions: DIVISIONS[sessionKey] ?? [],
  runtime: false,
  currentStatus: null,
  ...extra,
});

const WAIT_NOTE = "Which logo should the launch page use? The wordmark reads best on dark.\nI drew both.";
const LONG_NOTE = "Copied the press kit into the shared folder and checked every link in it twice over before handing it on.";

const sampleJournal = (): Entry[] => [
  // Task 1: filed task with worker start (90 min ago) and finish (5 min ago) → one line "Ada finished <filed title>", detail has headline + Ran 1 h 25
  entry(8, 5, WORKER, "completed", LONG_NOTE, { taskId: "T-1215-footer", headline: "Chat footer tests green", urgency: "routine" }),
  // Task 2: lead milestone completed → "Arc lead reached milestone Unified inbox plan settled"
  entry(7, 10, ROOT, "completed", "Plan agreed across divisions.", { taskId: "plan-inbox", scale: "milestone", headline: "Unified inbox plan settled" }),
  // Task 3: worker blocked with waitsOn → "Wren is blocked on Machine limit check", detail "Waiting on a lock"
  entry(6, 15, HELPER, "blocked", "Cannot proceed while runner lock held.", { taskId: "limit-check", headline: "Machine limit check", waitsOn: { kind: "lock", ref: "ci-slot-lock" }, role: null, arc: null }),
  // Noise: step-level entry → excluded from feed, shown in "Show everything"
  entry(5, 18, WORKER, "completed", "Removed stale comment.", { taskId: "step-noise", scale: "step", headline: "Small cleanup step" }),
  // Noise: runtime lifecycle row → excluded from feed, shown in "Show everything"
  entry(4, 20, ROOT, "active", "Started a task.", { runtime: true }),
  // Noise: no headline and no filed task → excluded from feed
  entry(3, 25, HELPER, "active", "Working on miscellaneous items.", { taskId: "no-headline" }),
  // Task 1 earlier start (same taskId) → collapses into Task 1 and provides run duration
  entry(2, 90, WORKER, "active", "Starting footer tidy-up.", { taskId: "T-1215-footer", headline: "Starting footer work", currentStatus: "completed" }),
  // Task 4: Ops lead waiting on a session → "Ops lead is waiting on Voice guard fix", detail "Waiting on Ada"
  entry(1, 30, OPS_LEAD, "waiting", WAIT_NOTE, { taskId: "voice-fix", headline: "Voice guard fix", waitsOn: { kind: "session", ref: WORKER }, urgency: "major", files: ["voice/guard.ts"] }),
];

const FILED_TASKS = [
  {
    id: "T-1215-footer",
    kind: "task",
    title: "Chat footer tidy-up",
    status: "done",
    owner: "Ada",
    division: BRAND,
    date: "2026-12-15",
    summary: "Split the chat footer and align team-chat chips.",
    file: "brand/tasks/T-1215-footer.md",
    section: "done",
  },
];

type Params = Record<string, unknown>;
const URGENCIES = ["routine", "notable", "major", "emergency"];

function fakeSdk(opts: { entries?: Entry[]; filedTasks?: unknown[]; filedDecisions?: unknown[] } = {}) {
  const reads: Params[] = [];
  const recordReads: Params[] = [];
  const state = {
    entries: opts.entries ?? sampleJournal(),
    filedTasks: opts.filedTasks ?? FILED_TASKS,
    filedDecisions: opts.filedDecisions ?? [],
    failure: null as string | null,
  };
  const request = vi.fn(async (method: string, params: Params) => {
    if (method === "journal.query") {
      reads.push({ ...params });
      if (state.failure) return { ok: true, payload: { ok: false, code: "unavailable", message: state.failure } };
      const least = URGENCIES.indexOf((params.minUrgency as string | undefined) ?? "routine");
      const needle = typeof params.text === "string" ? params.text.toLowerCase() : null;
      const matching = state.entries.filter(
        (e) =>
          (params.runtime === true || !e.runtime) &&
          (!params.status || e.status === params.status) &&
          (!params.kind || e.kind === params.kind) &&
          (!params.who || e.sessionKey === params.who) &&
          (!params.division || e.divisions.includes(params.division as string)) &&
          (!params.taskId || e.taskId === params.taskId) &&
          (needle === null || e.note.toLowerCase().includes(needle)) &&
          URGENCIES.indexOf(e.urgency) >= least,
      );
      const from = params.cursor ? Number(params.cursor) : 0;
      const limit = Number(params.limit ?? 20);
      const next = from + limit < matching.length ? String(from + limit) : null;
      return { ok: true, payload: { ok: true, scope: "all", project: "proj-1", entries: matching.slice(from, from + limit), nextCursor: next, next } };
    }
    if (method === "arc.records.list") {
      recordReads.push({ ...params });
      const pool = params.kind === "task" ? state.filedTasks : state.filedDecisions;
      const ids = Array.isArray(params.ids) ? new Set(params.ids as string[]) : null;
      const items = ids ? (pool as Array<{ id: string }>).filter((r) => ids.has(r.id)) : pool;
      return { ok: true, payload: { ok: true, items, total: items.length, totals: {}, truncated: false } };
    }
    return { ok: false, error: { code: "UNKNOWN", message: "unknown" } };
  });
  return { request, reads, recordReads, state };
}

type Sdk = ReturnType<typeof fakeSdk>;
type Page = {
  el: HTMLElement;
  update: (read: unknown, now: number) => void;
  shown: () => void;
  onChanged: (change?: unknown) => void;
  onProjectChange: () => void;
  setSettledInbox: (rows: unknown[]) => void;
};

const PAGE_SCRIPTS = ["dom.js", "model.js", "reads.js", "records-model.js", "records-read.js", "activity-model.js", "activity-rows.js", "activity.js"];
const MORE_GLOBALS = ["ArcLiveActivity", "ArcLiveActivityModel", "ArcLiveActivityRows", "ArcLiveRecordsModel", "ArcLiveRecordsRead", "ArcLiveRecordsRows", "ArcLiveTabs", "ArcLiveOrg", "ArcLiveTasks", "ArcLiveDecisions", "PlayerOneUI"];

function mount(sdk: Sdk = fakeSdk(), opts: { chat?: string | null; personName?: string; needs?: unknown[] } = {}) {
  runArcLiveScripts(PAGE_SCRIPTS);
  const openChat = vi.fn();
  const showTask = vi.fn();
  const showDecision = vi.fn();
  const showNeeds = vi.fn();
  const chatKey = opts.chat === undefined ? ROOT : opts.chat;
  const ctx = {
    gw: () => sdk,
    chat: () => chatKey,
    openChat,
    showTask,
    showDecision,
    showNeeds,
    personName: () => opts.personName ?? "Alex Morgan",
    open: vi.fn(),
  };
  const page = (window as unknown as { ArcLiveActivity: { mount: (ctx: unknown) => Page } }).ArcLiveActivity.mount(ctx);
  document.body.appendChild(page.el);
  const needs = opts.needs ?? [];
  const read = (nextNeeds?: unknown[]) =>
    page.update({ tree: chatKey ? TREE : null, waiting: { items: [], truncated: false }, needs: { items: nextNeeds ?? needs, truncated: false }, entries: [] }, NOW);
  return { page, sdk, openChat, showTask, showDecision, showNeeds, read };
}

async function settle() {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
}

async function shown(sdk: Sdk = fakeSdk(), opts: { chat?: string | null; personName?: string; needs?: unknown[] } = {}) {
  const app = mount(sdk, opts);
  if (opts.chat !== null) app.read();
  app.page.shown();
  await settle();
  return app;
}

const FEED_BASE = { scope: "all", history: true, runtime: false, limit: 100 };
const LOG_BASE = { scope: "all", history: true, runtime: true, limit: 50 };
const lastRead = (sdk: Sdk) => sdk.reads[sdk.reads.length - 1];
const feedRows = (root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(".act-f-row")];
const feedSummary = (row: HTMLElement) => `${row.querySelector(".act-f-who")?.textContent} | ${row.querySelector(".act-f-verb")?.textContent} | ${row.querySelector(".act-f-title")?.textContent}`;
const logRows = (root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(".act-row")];
const logTitles = (root: ParentNode = document) => logRows(root).map((r) => r.querySelector(".act-t")?.textContent);
const showEverythingSwitch = () => document.getElementById("act-show-everything") as HTMLButtonElement;
const stateLine = () => (document.querySelector<HTMLElement>(".act-state") as HTMLElement).textContent;
const feedPill = () => document.querySelectorAll<HTMLButtonElement>(".act .held-pill")[0];
const logPill = () => document.querySelectorAll<HTMLButtonElement>(".act .held-pill")[1];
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

function key(target: Element, name: string) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  Object.defineProperty(window, "scrollY", { value: 0, writable: true, configurable: true });
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  clearArcLiveGlobals();
  for (const name of MORE_GLOBALS) delete (window as unknown as Record<string, unknown>)[name];
  window.history.replaceState(null, "", "/");
});

describe("the live arc's Activity feed (T-1215)", () => {
  it("reads the project's journal with scope all (never filtering on arc or sessionKey) when first shown, including with no arc", async () => {
    const sdk = fakeSdk();
    const { page } = mount(sdk, { chat: null });
    await settle();
    expect(sdk.reads).toEqual([]);
    page.shown();
    expect(stateLine()).toBe("Reading activity…");
    await settle();
    expect(sdk.reads).toEqual([FEED_BASE]);
    expect(sdk.reads[0]).not.toHaveProperty("sessionKey");
    expect(sdk.reads[0]).not.toHaveProperty("arc");
    expect(sdk.recordReads).toEqual([]);
    expect(feedRows().length).toBeGreaterThan(0);
  });

  it("collapses tasks to one line, uses filed task titles with journal headlines as detail, keeps lead milestones, drops steps/runtime/unheadlined rows, and reads missing role as worker", async () => {
    const { showTask, openChat } = await shown();
    expect(feedRows().map(feedSummary)).toEqual([
      "Ada | finished | Chat footer tidy-up",
      "Arc lead | reached milestone | Unified inbox plan settled",
      "Wren | is blocked on | Machine limit check",
      "Ops lead | is waiting on | Voice guard fix",
    ]);

    // Kinds and visual markers: milestone and blocked have leading dots; normal does not.
    expect(feedRows().map((r) => r.dataset.kind)).toEqual(["normal", "milestone", "blocked", "normal"]);
    expect(feedRows().map((r) => (r.querySelector(".act-f-dot") as HTMLElement).hidden)).toEqual([true, false, false, true]);

    // Collapsed by default; expanding reveals single-line grey detail (never the raw multi-line note).
    const [footerRow, milestoneRow, blockedRow, waitingRow] = feedRows();
    expect((footerRow.querySelector(".act-f-detail-wrap") as HTMLElement).hidden).toBe(true);
    (footerRow.querySelector(".act-f-more") as HTMLButtonElement).click();
    expect((footerRow.querySelector(".act-f-detail-wrap") as HTMLElement).hidden).toBe(false);
    expect(footerRow.querySelector(".act-f-detail")?.textContent).toBe("Chat footer tests green · Ran 1 h 25");

    // Blocked row shows plain waitsOn detail; waiting row resolves session waitsOn to plain name.
    (blockedRow.querySelector(".act-f-more") as HTMLButtonElement).click();
    expect(blockedRow.querySelector(".act-f-detail")?.textContent).toBe("Waiting on a lock");
    (waitingRow.querySelector(".act-f-more") as HTMLButtonElement).click();
    expect(waitingRow.querySelector(".act-f-detail")?.textContent).toBe("Waiting on Ada");
    // Raw multi-line notes never leak into the feed detail.
    expect(document.querySelector(".act-feed-list")?.textContent).not.toContain("I drew both.");

    // Milestone row without extra detail hides its chevron spacer cleanly.
    expect((milestoneRow.querySelector(".act-f-more") as HTMLElement).hidden).toBe(true);

    // Clicking a filed task title opens Tasks; clicking an unfiled task title opens its chat.
    (footerRow.querySelector(".act-f-title") as HTMLButtonElement).click();
    expect(showTask).toHaveBeenCalledWith("rec:T-1215-footer");
    expect(openChat).not.toHaveBeenCalled();

    (blockedRow.querySelector(".act-f-title") as HTMLButtonElement).click();
    expect(openChat).toHaveBeenCalledWith(HELPER);

    // Time column shows local HH:MM with full date/time stamp on hover.
    const timeEl = footerRow.querySelector(".act-f-time") as HTMLElement;
    expect(timeEl.textContent).toBe("11:55");
    expect(timeEl.getAttribute("title")).toMatch(/^\w{3} \d{1,2} \w{3} \d{4}, 11:55:00$/);

    // No raw IDs or session keys appear anywhere on the page.
    const text = document.querySelector(".act")?.textContent ?? "";
    expect(text).not.toMatch(MACHINE_ID);
    expect(text).not.toContain("agent:");
  });

  it("treats a worker's milestone as a normal task line and skips same-status re-writes without moving the task", async () => {
    const entries = [
      // Worker writes a milestone → NOT styled as a lead milestone
      entry(4, 2, WORKER, "completed", "PR ready.", { taskId: "worker-mile", scale: "milestone", headline: "Worker check passed" }),
      // Same-status active re-write (1 min ago) after original start (20 min ago): must NOT move timestamp to 11:59, only update grey detail
      entry(3, 1, WORKER, "active", "Still running checks.", { taskId: "same-status", headline: "Running second pass" }),
      entry(2, 20, WORKER, "active", "Started work.", { taskId: "same-status", headline: "Router load checks" }),
      // Something in between (10 min ago) stays ABOVE "same-status" because the re-write didn't bump it!
      entry(1, 10, OPS_LEAD, "active", "Lead task.", { taskId: "lead-mid", headline: "Staging deploy prep" }),
    ];
    await shown(fakeSdk({ entries, filedTasks: [] }));
    expect(feedRows().map(feedSummary)).toEqual([
      "Ada | finished | Worker check passed",
      "Ops lead | started | Staging deploy prep",
      "Ada | started | Router load checks",
    ]);
    // Worker milestone is NOT kind="milestone" and verb is "finished", not "reached milestone".
    expect(feedRows()[0].dataset.kind).toBe("normal");
    // Same-status re-write kept timestamp at 11:40 (20 min ago) and updated detail quietly.
    expect(feedRows()[2].querySelector(".act-f-time")?.textContent).toBe("11:40");
    (feedRows()[2].querySelector(".act-f-more") as HTMLButtonElement).click();
    expect(feedRows()[2].querySelector(".act-f-detail")?.textContent).toBe("Running second pass");
  });

  it("shows pending asks from arc.needs and moves them on when settled, and renders You answered / You dismissed via the inbox seam", async () => {
    const needs = [
      { id: "req-1", sessionKey: OPS_LEAD, label: `${OPS}:lead`, divisionId: OPS, divisionName: "Ops", question: "Staging roll approval", since: NOW - 3 * MIN, urgency: "normal" },
      { id: "req-2", sessionKey: WORKER, label: "Ada", divisionId: BRAND, divisionName: "Brand", question: "Merge the footer fix?", since: NOW - 8 * MIN, urgency: "normal" },
    ];
    const { page, showNeeds, openChat } = await shown(fakeSdk({ entries: [], filedTasks: [] }), { needs });
    expect(feedRows().map(feedSummary)).toEqual([
      "Ops lead | is waiting on | Staging roll approval",
      "Ada | is waiting on | Merge the footer fix?",
    ]);
    (feedRows()[0].querySelector(".act-f-more") as HTMLButtonElement).click();
    expect(feedRows()[0].querySelector(".act-f-detail")?.textContent).toBe("Waiting on you");
    (feedRows()[0].querySelector(".act-f-title") as HTMLButtonElement).click();
    expect(showNeeds).toHaveBeenCalledTimes(1);
    // The line opens that ask in the Inbox, by its id.
    expect(showNeeds).toHaveBeenCalledWith("req-1");

    // When req-2 is answered and req-3 dismissed via the settled inbox seam:
    // - "You answered" and "You dismissed" appear with channel/agent detail
    // - req-2's stale "is waiting on" line is suppressed automatically!
    page.setSettledInbox([
      {
        id: "req-2",
        status: "answered",
        question: "Merge the footer fix?",
        answer: "Merge with fix",
        answeredAt: new Date(NOW - 2 * MIN).toISOString(),
        answeredVia: "telegram",
        source: { kind: "agent", agentId: "designer", sessionKey: WORKER },
      },
      {
        id: "req-3",
        status: "dismissed",
        question: "Prune old build logs",
        dismissedAt: new Date(NOW - 12 * MIN).toISOString(),
        source: { kind: "agent", agentId: "main", sessionKey: HELPER },
      },
    ]);
    expect(feedRows().map(feedSummary)).toEqual([
      "You | answered | Merge the footer fix?",
      "Ops lead | is waiting on | Staging roll approval",
      "You | dismissed | Prune old build logs",
    ]);
    (feedRows()[0].querySelector(".act-f-more") as HTMLButtonElement).click();
    expect(feedRows()[0].querySelector(".act-f-detail")?.textContent).toBe("Merge with fix · from Telegram");
    (feedRows()[2].querySelector(".act-f-more") as HTMLButtonElement).click();
    expect(feedRows()[2].querySelector(".act-f-detail")?.textContent).toBe("Wren was told");
    (feedRows()[0].querySelector(".act-f-title") as HTMLButtonElement).click();
    expect(openChat).toHaveBeenCalledWith(WORKER);
  });

  it("holds incoming updates behind a pill while scrolled away from the top or focused inside the list", async () => {
    const sdk = fakeSdk();
    const { page } = await shown(sdk);
    expect(feedRows()).toHaveLength(4);

    // Scroll down → live updates must be held, not shift rows!
    Object.defineProperty(window, "scrollY", { value: 240, writable: true, configurable: true });
    sdk.state.entries = [entry(20, 1, OPS_LEAD, "active", "New deploy.", { taskId: "deploy-new", headline: "Deploying build" }), ...sdk.state.entries];
    page.onChanged({ what: "journal" });
    vi.advanceTimersByTime(450);
    await settle();

    expect(feedRows()).toHaveLength(4);
    expect(feedPill().hidden).toBe(false);
    expect(feedPill().textContent).toBe("1 new");

    // Clicking the pill applies immediately and moves focus into the list (which keeps holding).
    feedPill().click();
    expect(feedRows()).toHaveLength(5);
    expect(feedSummary(feedRows()[0])).toBe("Ops lead | started | Deploying build");
    expect(feedPill().hidden).toBe(true);

    // Scroll back to top and leave focus inside the list: a new update is still held until focus leaves.
    Object.defineProperty(window, "scrollY", { value: 0, writable: true, configurable: true });
    window.dispatchEvent(new Event("scroll"));
    sdk.state.entries = [entry(21, 0, WORKER, "failed", "Tests red.", { taskId: "fail-1", headline: "Auth check failed" }), ...sdk.state.entries];
    page.onChanged({ what: "journal" });
    vi.advanceTimersByTime(450);
    await settle();
    expect(feedRows()).toHaveLength(5);
    expect(feedPill().hidden).toBe(false);

    // Focus leaves the list while at the top: held update applies after HOLD_AFTER_MS.
    (document.activeElement as HTMLElement | null)?.blur();
    document.querySelector(".act-feed-list")?.dispatchEvent(new Event("focusout", { bubbles: true }));
    vi.advanceTimersByTime(450);
    await settle();
    expect(feedSummary(feedRows()[0])).toBe("Ada | failed | Auth check failed");
    expect(feedRows()[0].dataset.kind).toBe("failed");
    expect(feedPill().hidden).toBe(true);
  });

  it("groups lines by day: Today, Yesterday, then weekday and date", async () => {
    const entries = [
      entry(3, 60, ROOT, "active", "Today.", { taskId: "d1", headline: "Today task" }),
      entry(2, 24 * 60, ROOT, "completed", "Yesterday.", { taskId: "d2", headline: "Yesterday task" }),
      entry(1, 48 * 60 + 30, ROOT, "completed", "Older.", { taskId: "d3", headline: "Older task" }),
    ];
    await shown(fakeSdk({ entries, filedTasks: [] }));
    const lines = [...document.querySelectorAll(".act-feed-list > li")].map((li) =>
      li.classList.contains("act-f-day") ? `# ${li.textContent}` : li.querySelector(".act-f-title")?.textContent,
    );
    expect(lines).toEqual(["# Today", "Today task", "# Yesterday", "Yesterday task", "# Sun 13 Dec", "Older task"]);
  });

  it("writes hostile agent text as text only, never as markup", async () => {
    const hostile = [
      entry(1, 2, WORKER, "blocked", "<script>alert(1)</script>", {
        taskId: "xss-1",
        headline: "<img src=x onerror=alert(1)> Check",
        who: "<em>ghost</em>",
      }),
    ];
    await shown(fakeSdk({ entries: hostile, filedTasks: [] }));
    const page = document.querySelector(".act") as HTMLElement;
    expect(page.querySelectorAll("script, img, em")).toHaveLength(0);
    expect(feedRows()[0].querySelector(".act-f-title")?.textContent).toBe("<img src=x onerror=alert(1)> Check");
  });

  it("clears and reloads on project switch", async () => {
    const sdk = fakeSdk();
    const { page } = await shown(sdk);
    expect(feedRows()).toHaveLength(4);
    sdk.state.entries = [entry(99, 1, ROOT, "active", "New project.", { taskId: "p2-t1", headline: "Fresh project task" })];
    page.onProjectChange();
    await settle();
    expect(feedRows().map(feedSummary)).toEqual(["Arc lead | started | Fresh project task"]);
  });

  it("reveals the full project log and filters when Show everything is switched on", async () => {
    const sdk = fakeSdk();
    const { openChat } = await shown(sdk);
    const sw = showEverythingSwitch();
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect((document.querySelector(".act-filters") as HTMLElement).hidden).toBe(true);
    expect((document.querySelector(".act-list") as HTMLElement).hidden).toBe(true);

    // Switch on "Show everything": reads runtime + history + steps, shows filters and detailed rows.
    sw.click();
    await settle();
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect((document.querySelector(".act-filters") as HTMLElement).hidden).toBe(false);
    expect((document.querySelector(".act-feed-list") as HTMLElement).hidden).toBe(true);
    expect((document.querySelector(".act-list") as HTMLElement).hidden).toBe(false);
    expect(lastRead(sdk)).toEqual(LOG_BASE);
    // All 8 entries (including runtime row, step entry, and unheadlined entry) appear in full-log mode.
    expect(logRows()).toHaveLength(8);

    // Filters work in full-log mode.
    chip("Blocked").click();
    await settle();
    expect(lastRead(sdk)).toEqual({ ...LOG_BASE, status: "blocked" });
    expect(logTitles()).toEqual(["Machine limit check"]);
    chip("All").click();
    await settle();

    choose("Division", "Brand");
    await settle();
    expect(lastRead(sdk)).toEqual({ ...LOG_BASE, division: BRAND });
    choose("Division", "All divisions");
    await settle();

    const box = searchBox();
    box.focus();
    box.value = "logo";
    key(box, "Enter");
    await settle();
    expect(lastRead(sdk)).toEqual({ ...LOG_BASE, text: "logo" });
    expect(logTitles()).toEqual(["Voice guard fix"]);
    expect(logPill().hidden).toBe(true);

    // Clicking title opens chat; expanding shows full note and Task history button.
    (logRows()[0].querySelector(".act-t") as HTMLButtonElement).click();
    expect(openChat).toHaveBeenCalledWith(OPS_LEAD);
    (logRows()[0].querySelector(".xr-more") as HTMLButtonElement).click();
    expect(logRows()[0].querySelector(".act-n")?.textContent).toBe(WAIT_NOTE);
    const histBtn = buttonIn(logRows()[0], "Task history") as HTMLButtonElement;
    histBtn.click();
    await settle();
    expect(lastRead(sdk)).toEqual({ scope: "all", taskId: "voice-fix", history: true, runtime: true, limit: 100 });

    // Switching "Show everything" back off returns cleanly to the calm feed.
    sw.click();
    await settle();
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect((document.querySelector(".act-filters") as HTMLElement).hidden).toBe(true);
    expect((document.querySelector(".act-feed-list") as HTMLElement).hidden).toBe(false);
    expect(feedRows()).toHaveLength(4);
  });

  it("reports empty and error states in plain words", async () => {
    const emptySdk = fakeSdk({ entries: [], filedTasks: [] });
    await shown(emptySdk);
    expect(stateLine()).toBe("No activity yet.");

    document.body.innerHTML = "";
    clearArcLiveGlobals();
    for (const name of MORE_GLOBALS) delete (window as unknown as Record<string, unknown>)[name];
    const failSdk = fakeSdk();
    failSdk.state.failure = "journal.db is locked";
    await shown(failSdk);
    expect(stateLine()).toBe("Activity could not be read: journal.db is locked.");
  });
});

describe("the Activity tab in the whole app", () => {
  it("stands in its tab, opens filed tasks on Tasks and unfiled tasks in chat", async () => {
    const sdk = fakeSdk();
    const answer = (payload: Record<string, unknown>) => ({ ok: true, payload: { ok: true, ...payload } });
    const gw = {
      request: vi.fn(async (method: string, params: Params) => {
        if (method === "journal.query" && params.scope === "all") return sdk.request(method, params);
        if (method === "journal.query" && params.sessionKey) return answer({ entries: sampleJournal(), nextCursor: null });
        if (method === "journal.query") return answer({ entries: [{ arc: ROOT, rootKey: ROOT }], nextCursor: null });
        if (method === "arc.tree") return answer(TREE);
        if (method === "arc.waiting" || method === "arc.needs") return answer({ rootKey: ROOT, truncated: false, items: [] });
        if (method === "arc.records.list") return sdk.request(method, params);
        return { ok: false, error: { code: "UNKNOWN", message: "unknown" } };
      }),
      openChat: vi.fn(),
      open: vi.fn(),
      setView: vi.fn(),
      status: "connected",
      on: () => () => {},
      onStatus: () => () => {},
    };
    window.history.replaceState(null, "", `/?chat=${encodeURIComponent(ROOT)}`);
    document.body.innerHTML = new DOMParser().parseFromString(arcLiveFile("index.html"), "text/html").body.innerHTML;
    (window as unknown as { PlayerOne: unknown }).PlayerOne = {
      connect: () => Promise.resolve(gw),
      context: () => ({ projectId: "proj-1", sessionKey: ROOT, person: { id: "c1", name: "Alex Morgan" } }),
    };
    runArcLiveScripts(arcLiveScripts().filter((name) => !name.startsWith("__ui/")));
    await settle();
    const panel = document.getElementById("panel-activity") as HTMLElement;
    expect(panel.hidden).toBe(true);
    (document.getElementById("tab-activity") as HTMLButtonElement).click();
    await settle();
    expect(panel.hidden).toBe(false);
    // The arc timeline sits at the top of Activity, above the feed wrapper.
    const lanesWrap = panel.querySelector(".act-lanes") as HTMLElement;
    const feedWrap = panel.querySelector(".act-wrap") as HTMLElement;
    expect(lanesWrap.hidden).toBe(false);
    expect(lanesWrap.compareDocumentPosition(feedWrap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lanesWrap.querySelector("h2")?.textContent).toContain("The arc, over time");
    expect([...lanesWrap.querySelectorAll(".lane .nm")].map((n) => n.textContent)).toEqual(["Arc lead", "Brand", "Ops"]);
    expect(feedRows(panel).map(feedSummary)[0]).toBe("Ada | finished | Chat footer tidy-up");
    // Clicking the filed task's title switches to the Tasks tab and opens that task!
    (feedRows(panel)[0].querySelector(".act-f-title") as HTMLButtonElement).click();
    await settle();
    expect(document.getElementById("tab-tasks")?.getAttribute("aria-selected")).toBe("true");
  });

  it("drops dotted task ids from records batch, shows agent name instead of Unnamed chat, leaves null-session rows plain text, and shows chevrons only when expandable", async () => {
    const UNLISTED_CODER = "agent:arc-coder:acp:30754128-01cc-49a1-a6fa-58dd4c14cb1e";
    const UNLISTED_OPS = "agent:daedalus:subagent:a2a-d93f5874-7eca-46cf-a22a-057828e07d80";
    const entries: Entry[] = [
      // Filed task beside a dotted taskId
      entry(11, 2, WORKER, "completed", "Done.", { taskId: "T-1215-footer", headline: "Footer done" }),
      // Dotted taskId written by an unlisted ACP coder -> dropped from records batch, falls back to chat, shows agent name
      entry(12, 3, UNLISTED_CODER, "completed", "Done.", { taskId: "T-0101-site.fix", headline: "Public-repo section up for review" }),
      // Earlier start so row 12 has duration detail (chevron visible)
      entry(13, 10, UNLISTED_CODER, "active", "Started.", { taskId: "T-0101-site.fix", headline: "Started public-repo section" }),
      // Unlisted subagent with machine-id who, no detail (chevron hidden)
      entry(14, 4, UNLISTED_OPS, "active", "Working.", { who: "team-chat-ops-manager-d06c9283", taskId: "ops-work", headline: "Preparing Fold update" }),
      // Row with null sessionKey and unfiled task -> plain static text, not underlined button, click does nothing
      {
        ...entry(15, 5, "", "completed", "Historical note.", { who: "team-chat-main-20ff0236", taskId: "legacy-work", headline: "Roll 33 target two done" }),
        sessionKey: null as unknown as string,
      },
    ];
    const sdk = fakeSdk({ entries, filedTasks: FILED_TASKS });
    const { openChat, showTask } = await shown(sdk);

    // Dotted taskId was dropped from the arc.records.list batch, keeping the valid filed task id.
    const taskBatches = sdk.recordReads.filter((p) => p.kind === "task").map((p) => p.ids);
    expect(taskBatches).toContainEqual(["T-1215-footer"]);

    const rows = feedRows();
    expect(rows.map(feedSummary)).toEqual([
      "Ada | finished | Chat footer tidy-up",
      "arc-coder | finished | Public-repo section up for review",
      "daedalus | started | Preparing Fold update",
      "Unnamed chat | finished | Roll 33 target two done",
    ]);

    // Filed task opens on Tasks; dotted taskId row falls back to opening its writing chat.
    (rows[0].querySelector(".act-f-title") as HTMLElement).click();
    expect(showTask).toHaveBeenCalledWith("rec:T-1215-footer");
    (rows[1].querySelector(".act-f-title") as HTMLElement).click();
    expect(openChat).toHaveBeenCalledWith(UNLISTED_CODER);

    // Row with null sessionKey renders as plain static span (not button), and clicking it does nothing.
    const staticTitle = rows[3].querySelector(".act-f-title") as HTMLElement;
    expect(staticTitle.tagName).toBe("SPAN");
    expect(staticTitle.classList.contains("is-static")).toBe(true);
    openChat.mockClear();
    staticTitle.click();
    expect(openChat).not.toHaveBeenCalled();

    // Chevrons appear only on rows with expandable detail (rows 0 & 1 have detail; rows 2 & 3 have none).
    const chevronVisible = rows.map((r) => !(r.querySelector(".act-f-more") as HTMLButtonElement).hidden);
    expect(chevronVisible).toEqual([true, true, false, false]);
  });

  it("gives the headline lines of its own in a narrow column, whole, and keeps the single line in a wide one", () => {
    const css = readFileSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live/pages.css"), "utf8");
    const narrow = /\n@container \(max-width: 520px\) \{\n([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    const rule = (sheet: string, selector: string) => new RegExp(`(?:^|\\n) *\\.${selector} \\{([^}]*)\\}`).exec(sheet)?.[1] ?? "";

    expect(rule(narrow, "act-f-line")).toMatch(/display: grid;.*height: auto;/);
    const title = rule(narrow, "act-f-title");
    expect(title).toContain("grid-column: 1 / -1;");
    expect(title).toContain("white-space: normal;");
    expect(title).toContain("overflow-wrap: anywhere;");
    expect(title).not.toContain("line-clamp");
    // A long name is cut short, so what the row says happened stays in sight beside it.
    expect(rule(narrow, "act-f-who")).toContain("text-overflow: ellipsis;");

    expect(rule(css, "act-f-line")).toMatch(/display: flex;.*height: 24px;/);
    expect(rule(css, "act-f-title")).toContain("white-space: nowrap;");
  });

  it("renders review waits in plain words without exposing session keys", () => {
    runArcLiveScripts(PAGE_SCRIPTS);
    const model = (
      window as unknown as {
        ArcLiveActivityModel: {
          waitsOnWords: (w: unknown, index: unknown, titles: Map<string, string>, now: number) => string;
        };
      }
    ).ArcLiveActivityModel;
    const index = {
      sessions: new Map([[WORKER, { sessionKey: WORKER, label: "Ada", agentId: "ada" }]]),
      names: new Map([["ada", "Ada"]]),
    };
    expect(model.waitsOnWords({ kind: "review", ref: WORKER }, index, new Map(), NOW)).toBe("Waiting on review by Ada");
    expect(model.waitsOnWords({ kind: "review", ref: "agent:robin:acp:1" }, null, new Map(), NOW)).toBe(
      "Waiting on review by robin",
    );
    expect(model.waitsOnWords({ kind: "review", ref: "" }, null, new Map(), NOW)).toBe("Waiting on a review");
  });
});
