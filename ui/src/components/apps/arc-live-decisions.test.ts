import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, arcLiveScripts, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * The live arc's Decisions tab (`runtime/assets/apps/arc-live/decisions.js`) against a fake SDK: a record only (no
 * waiting list, badge or answer controls), the filed decisions (`arc.records.list`) settled newest first and those not
 * decided yet, a title that opens the chat holding a decision, a row that opens in place to what it replaces, the calm
 * line where the filed decisions cannot be read, faces, no ids, and lists that hold still while focus is on them.
 */

const LEAD = "agent:main:lead";
const WORKER = "agent:designer:worker-1";
const BRAND = "brand-4c2f9a1b0000";
const OPS = "ops-abcdef012345";
const NOW = Date.parse("2026-11-25T12:00:00Z");
const MIN = 60_000;
const SCRIPT = "<script>alert(1)</script> Which host";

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

const JOURNAL = [
  { id: 5, at: NOW - 5 * MIN, who: "Lead chat", sessionKey: LEAD, rootKey: LEAD, arc: LEAD, kind: "event", scale: "task", urgency: "routine", status: "completed", taskId: null, note: "Filed D-1111aaaa: the wordmark is the logo.", divisions: [], runtime: false },
];

/** What `arc.needs` answers for a question the designer asked the operator. */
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
};
/** The same question, not urgent: a press answers it at once. */
const ROUTINE = { ...QUESTION, urgency: "normal" };
const asking = (id: string, minAgo: number) => ({ ...QUESTION, id, question: `Question ${id}?`, context: null, options: [], urgency: "normal", since: NOW - minAgo * MIN });

const record = (id: string, title: string, status: string, owner: string | null, division: string, date: string, extra: Record<string, unknown> = {}) => {
  const file = `${division}/decisions/${id}.md`;
  return { id, kind: "decision", title, status, owner, division, date, summary: "", file, url: `https://github.com/acme/records/blob/HEAD/${file}`, ...extra };
};

const DECISIONS = [
  record("D-2222bbbb", "The monogram is the logo", "superseded", "designer", BRAND, "2026-11-20", { replacedBy: ["D-1111aaaa"] }),
  record("D-1111aaaa", "The wordmark is the logo", "decided", "Frank", BRAND, "2026-11-24", { summary: "It reads at small sizes; the monogram did not.", replaces: ["D-2222bbbb", "D-9999eeee"] }),
  record("D-3333cccc", SCRIPT, "open", null, OPS, "2026-11-23"),
  record("D-4444dddd", "Ship on Fridays", "decided", null, BRAND, ""),
];

/** The statuses the feed counts open in these tests (the runtime's rule is `records/open-decisions.ts`). */
const OPEN_STATUSES = new Set(["open", "proposed", "pending", "draft", "undecided"]);

/**
 * The feed's part of an answer, as `arc.records.list` does it since A-1126-12: each decision stamped open or not,
 * then the repo, open and order asked for, then the page from offset, with the total and each repo's count of what it
 * kept. A test gives the whole list; an answer that is no list (a refusal, an error) is answered as it is.
 */
/** A decision as the fake feed holds it: the fields a test gave, and the feed's stamp. */
type FeedItem = Record<string, unknown> & { open: boolean; source?: { repo?: string }; date?: unknown; id?: unknown; status?: unknown };

function asFeed(params: Record<string, unknown>, res: unknown): unknown {
  const answer = res as { ok?: boolean; payload?: { items?: Array<Record<string, unknown>> } & Record<string, unknown> };
  if (!answer || answer.ok !== true || !answer.payload || !Array.isArray(answer.payload.items)) return res;
  let items: FeedItem[] = answer.payload.items.map((d) => ({ ...d, open: typeof d.open === "boolean" ? d.open : OPEN_STATUSES.has(String(d.status ?? "").toLowerCase()) }));
  if (typeof params.repo === "string") items = items.filter((d) => d.source?.repo === params.repo);
  if (typeof params.open === "boolean") items = items.filter((d) => d.open === params.open);
  if (params.order === "newest") {
    // A copy sorted, not toSorted: the ui's lib is below es2023.
    items = [...items].sort((a, b) => {
      const [x, y] = [String(a.date ?? ""), String(b.date ?? "")];
      if (x !== y) return !x ? 1 : !y ? -1 : y.localeCompare(x);
      return String(a.id).localeCompare(String(b.id));
    });
  }
  const totals: Record<string, number> = {};
  for (const d of items) {
    const repo = d.source?.repo;
    if (repo) totals[repo] = (totals[repo] ?? 0) + 1;
  }
  const offset = typeof params.offset === "number" ? params.offset : 0;
  const limit = typeof params.limit === "number" ? params.limit : 200;
  return { ...answer, payload: { ...answer.payload, items: items.slice(offset, offset + limit), total: items.length, totals, truncated: items.length > offset + limit } };
}

const UNKNOWN_METHOD = { ok: false, error: { code: "INVALID_REQUEST", message: "unknown method: arc.records.list" } };
const refusal = (code: string) => ({ ok: true, payload: { ok: false, code, message: "The runtime's own words." } });

/**
 * `needs` are the questions; `needsRead` replaces the answer to `arc.needs`; `records` the whole list the feed holds
 * (paged and filtered as the feed does, `asFeed`), or a function of its params that gives its answer as it is;
 * `answerError` is the runtime's reason for refusing an answer.
 */
function fakeGateway(opts: { needs?: unknown[]; needsRead?: unknown; records?: unknown | ((params: Record<string, unknown>) => unknown); answerError?: string; journal?: unknown[] } = {}) {
  const events: Record<string, Array<(payload: unknown) => void>> = {};
  const ok = (payload: unknown) => ({ ok: true, payload });
  const needs = [...(opts.needs ?? [QUESTION])];
  const decisions = [...DECISIONS];
  const request = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (method === "arc.records.list") {
      if (typeof opts.records === "function") return opts.records(params);
      return asFeed(params, opts.records ?? ok({ ok: true, items: params.kind === "decision" ? decisions : [], truncated: false }));
    }
    if (method === "journal.query" && params.sessionKey) return ok({ ok: true, entries: opts.journal ?? JOURNAL, nextCursor: null });
    if (method === "journal.query") return ok({ ok: true, entries: [{ arc: LEAD, rootKey: LEAD }] });
    if (method === "arc.tree") return ok(params.limit === 1 ? { ...TREE, sessions: TREE.sessions.slice(0, 1) } : TREE);
    if (method === "arc.waiting") return ok({ ok: true, rootKey: LEAD, truncated: false, items: [] });
    if (method === "arc.needs") return opts.needsRead ?? ok({ ok: true, rootKey: LEAD, truncated: false, items: needs });
    // The runtime answers a refused answer with ok false and the reason in the payload (`respondToOperatorRequest`).
    if (method === "operator.respondToRequest") return opts.answerError ? { ok: false, payload: { ok: false, error: opts.answerError } } : ok({ ok: true });
    if (method === "operator.explainRequest") return ok({ ok: true, explained: true });
    return { ok: false, error: { code: "INVALID_REQUEST", message: `unknown method: ${method}` } };
  });
  return {
    request,
    needs,
    decisions,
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

function start(gw = fakeGateway()) {
  window.history.replaceState(null, "", `/?chat=${encodeURIComponent(LEAD)}`);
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

/** A question is asked, answered, cancelled or times out: the app reads the arc again after its short delay. */
async function asked(gw: ReturnType<typeof fakeGateway>) {
  gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "question" });
  vi.advanceTimersByTime(400);
  await settle();
}

const panel = () => document.getElementById("panel-decisions") as HTMLElement;
/** What the page sent that is not one of its reads. */
const READS = ["arc.tree", "arc.waiting", "arc.needs", "journal.query", "arc.records.list"];
const sent = (gw: ReturnType<typeof fakeGateway>) => gw.request.mock.calls.filter(([method]) => !READS.includes(method));
/** An element's words without the initials of the faces in it (the name is written beside each). */
const words = (el: Element | null | undefined) => {
  if (!el) return "";
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll(".av").forEach((face) => face.remove());
  return copy.textContent ?? "";
};
const titlesIn = (section: string) => [...panel().querySelectorAll(`.rc-sec[data-section="${section}"] .rc .rc-title`)].map((t) => t.textContent);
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
  clearArcLiveGlobals();
  // The pages' own globals too, so one test's app is not the next one's.
  for (const name of Object.keys(window)) if (name.startsWith("ArcLive")) delete (window as unknown as Record<string, unknown>)[name];
});

describe("Decisions is a record only", () => {
  it("shows no waiting list, no count, no badge, no Open Inbox link and no answer controls even when questions wait", async () => {
    const gw = start(fakeGateway({ needs: [ROUTINE, asking("plain", 2)] }));
    await settle();
    await openTab("decisions");
    expect(panel().querySelector(".rc-wait")).toBeNull();
    expect(panel().querySelector('[data-testid="arc-decisions-open-inbox"]')).toBeNull();
    expect(panel().textContent).not.toContain("Waiting on you");
    expect(panel().textContent).not.toContain(ROUTINE.question);
    expect(panel().querySelectorAll("input, textarea, .ans-area, .ni, .opt")).toHaveLength(0);
    const count = document.querySelector("#tab-decisions .count");
    expect(count === null || (count as HTMLElement).hidden).toBe(true);
    expect(document.getElementById("tab-decisions")?.getAttribute("aria-label")).toBeNull();
    expect(sent(gw)).toEqual([]);
  });
});

describe("the filed decisions", () => {
  // A-1126-12: the feed sorts and splits them, so the page reads the open ones whole and the settled 24 at a time,
  // never the thousand it read before (the Arc lead, 25 Nov 2026 17:58: 1000 drawn at once hung the page).
  it("reads them once the tab is shown: the open ones whole, the settled 24, both newest first", async () => {
    const gw = start();
    await settle();
    expect(gw.request.mock.calls.filter(([method, params]) => method === "arc.records.list" && params.kind === "decision")).toHaveLength(0);
    await openTab("decisions");
    expect(gw.request.mock.calls.filter(([method, params]) => method === "arc.records.list" && params.kind === "decision")).toEqual([
      ["arc.records.list", { sessionKey: LEAD, kind: "decision", limit: 1000, open: true, order: "newest" }],
      ["arc.records.list", { sessionKey: LEAD, kind: "decision", limit: 24, open: false, order: "newest" }],
    ]);
  });

  it("shows the newest 24 settled, counts all the feed holds, and reads the next 24 in place on each press", async () => {
    const own = Array.from({ length: 40 }, (_, i) => record(`D-${String(i).padStart(8, "a")}`, `Own decision ${i + 1}`, "decided", "Frank", OPS, `2026-10-${String(30 - Math.floor(i / 2)).padStart(2, "0")}`));
    const others = Array.from({ length: 10 }, (_, i) => record(`D-${String(i).padStart(8, "b")}`, `Tonight ${i + 1}`, "decided", "designer", BRAND, "2026-11-26"));
    const ok = (payload: unknown) => ({ ok: true, payload });
    const gw = start(fakeGateway({ records: ok({ ok: true, items: [...own, ...others], truncated: false }) }));
    await settle();
    await openTab("decisions");
    const fold = panel().querySelector('.rc-sec[data-section="settled"] .rc-fold') as HTMLButtonElement;
    const count = () => (panel().querySelector('.rc-sec[data-section="settled"] .rc-n') as HTMLElement).textContent;
    const settledReads = () => gw.request.mock.calls.filter(([method, params]) => method === "arc.records.list" && (params as { open?: boolean }).open === false).map(([, params]) => (params as { limit: number }).limit);
    const settled = titlesIn("settled");
    expect(settled).toHaveLength(24);
    // Tonight's lead the list.
    expect(settled.slice(0, 10).every((title) => /^Tonight /.test(title ?? ""))).toBe(true);
    expect([fold.hidden, fold.textContent, count()]).toEqual([false, "26 more", "50"]);
    fold.click();
    await settle();
    expect(titlesIn("settled")).toHaveLength(48);
    expect(fold.textContent).toBe("2 more");
    fold.click();
    await settle();
    expect(titlesIn("settled")).toHaveLength(50);
    expect([fold.textContent, fold.getAttribute("aria-expanded")]).toEqual(["Show fewer", "true"]);
    fold.click();
    await settle();
    expect(titlesIn("settled")).toHaveLength(24);
    // Each read asks for what is drawn, from the newest: never the thousand.
    expect(settledReads()).toEqual([24, 48, 72, 24]);
  });

  // Frank, 26 Nov 2026 01:33: the company's decisions beside the arc's, "can we group them please (tabs)".
  it("groups the decisions by where they are filed in tabs, All first, once they come from more than one record repo", async () => {
    const arc = { repo: "example-org/arc-records", name: "Arc" };
    const company = { repo: "example-org/company-records", name: "Company" };
    const items = [
      ...Array.from({ length: 4 }, (_, i) => record(`D-${String(i).padStart(8, "a")}`, `Arc decision ${i + 1}`, "decided", "Frank", OPS, `2026-11-2${i}`, { source: arc })),
      ...Array.from({ length: 2 }, (_, i) => record(`D-${String(i).padStart(8, "c")}`, `Company decision ${i + 1}`, "decided", "Frank", OPS, "2026-11-26", { source: company })),
    ];
    const ok = (payload: unknown) => ({ ok: true, payload });
    start(fakeGateway({ records: ok({ ok: true, items, total: 6, totals: { "example-org/arc-records": 4, "example-org/company-records": 2 }, truncated: false }) }));
    await settle();
    await openTab("decisions");
    const row = panel().querySelector(".rc-srcs") as HTMLElement;
    const tabs = () => [...row.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const said = () => tabs().map((tab) => [tab.textContent, tab.getAttribute("aria-selected")]);
    expect(row.hidden).toBe(false);
    expect(said()).toEqual([["All 6", "true"], ["Arc 4", "false"], ["Company 2", "false"]]);
    expect(titlesIn("settled")).toHaveLength(6);
    tabs()[2].click();
    await settle();
    expect(said().map(([, on]) => on)).toEqual(["false", "false", "true"]);
    expect(titlesIn("settled")).toEqual(["Company decision 1", "Company decision 2"]);
    // The arrow keys move between them, as the app's own tabs do.
    tabs()[2].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    await settle();
    expect(titlesIn("settled")).toHaveLength(4);
    expect(titlesIn("settled").every((title) => /^Arc /.test(title ?? ""))).toBe(true);
    tabs()[0].click();
    await settle();
    expect(titlesIn("settled")).toHaveLength(6);
  });

  it("keeps two decisions of one id from two record repos as two rows", async () => {
    const ok = (payload: unknown) => ({ ok: true, payload });
    const items = [
      record("D-1126-the-beta-ships", "The beta ships tonight", "decided", "Frank", OPS, "2026-11-26", { source: { repo: "example-org/arc-records", name: "Arc" } }),
      record("D-1126-the-beta-ships", "The company's beta note", "decided", "Frank", OPS, "2026-11-26", { source: { repo: "example-org/company-records", name: "Company" } }),
    ];
    start(fakeGateway({ records: ok({ ok: true, items, total: 2, truncated: false }) }));
    await settle();
    await openTab("decisions");
    expect([...titlesIn("settled")].sort()).toEqual(["The beta ships tonight", "The company's beta note"]);
  });

  // A-1126-12: the tabs count what the feed holds of each repo, and a repo's tab reads that repo alone, 24 at a time,
  // so Company never loses its decisions to Arc's newer ones (the Arc lead, 26 Nov 2026 01:51).
  it("counts each repo's decisions from the feed, and reads a repo's tab alone, from its newest", async () => {
    const arc = { repo: "example-org/arc-records", name: "Arc" };
    const company = { repo: "example-org/company-records", name: "Company" };
    const arcAll = Array.from({ length: 60 }, (_, i) => record(`D-${String(i).padStart(8, "a")}`, `Arc decision ${i + 1}`, "decided", "Frank", OPS, "2026-11-26", { source: arc }));
    const companyAll = Array.from({ length: 12 }, (_, i) => record(`D-${String(i).padStart(8, "c")}`, `Company decision ${i + 1}`, "decided", "Frank", OPS, "2026-11-20", { source: company }));
    const asked = record("D-0000000q", "Which host for the site?", "proposed", "Frank", OPS, "2026-11-01", { source: company });
    const ok = (payload: unknown) => ({ ok: true, payload });
    const gw = start(fakeGateway({ records: ok({ ok: true, items: [...arcAll, ...companyAll, asked], truncated: false }) }));
    await settle();
    await openTab("decisions");
    const tabs = () => [...panel().querySelectorAll<HTMLButtonElement>('.rc-srcs [role="tab"]')];
    // The settled each repo holds, and the question Company asks.
    expect(tabs().map((tab) => tab.textContent)).toEqual(["All 73", "Arc 60", "Company 13"]);
    const count = () => (panel().querySelector('.rc-sec[data-section="settled"] .rc-n') as HTMLElement).textContent;
    expect([count(), titlesIn("settled").length, titlesIn("open")]).toEqual(["72", 24, ["Which host for the site?"]]);
    tabs()[2].click();
    await settle();
    const last = gw.request.mock.calls.filter(([method]) => method === "arc.records.list").at(-1);
    expect(last).toEqual(["arc.records.list", { sessionKey: LEAD, kind: "decision", limit: 24, open: false, order: "newest", repo: company.repo }]);
    expect([count(), titlesIn("settled").length, titlesIn("open")]).toEqual(["12", 12, ["Which host for the site?"]]);
    // The tab counts stay All's while a repo's tab is shown.
    expect(tabs().map((tab) => tab.textContent)).toEqual(["All 73", "Arc 60", "Company 13"]);
    tabs()[1].click();
    await settle();
    expect([count(), titlesIn("settled").length, titlesIn("open")]).toEqual(["60", 24, []]);
  });

  it("draws a tab or the next 24 the person asked for at once, though the pointer is on the list", async () => {
    const ok = (payload: unknown) => ({ ok: true, payload });
    const items = Array.from({ length: 30 }, (_, i) => record(`D-${String(i).padStart(8, "d")}`, `Decision ${i + 1}`, "decided", "Frank", OPS, `2026-11-${String(26 - Math.floor(i / 3)).padStart(2, "0")}`));
    start(fakeGateway({ records: ok({ ok: true, items, truncated: false }) }));
    await settle();
    await openTab("decisions");
    const box = panel().querySelector(".rc-lists") as HTMLElement;
    const hovered = vi.spyOn(box, "matches").mockImplementation((selector: string) => selector === ":hover");
    const fold = panel().querySelector('.rc-sec[data-section="settled"] .rc-fold') as HTMLButtonElement;
    fold.focus();
    fold.click();
    await settle();
    expect(titlesIn("settled")).toHaveLength(30);
    expect((panel().querySelector(".rc-held .held-pill") as HTMLElement).hidden).toBe(true);
    hovered.mockRestore();
  });

  it("stamps nothing open itself: a status the feed does not call open is settled, whatever it says", async () => {
    const ok = (payload: unknown) => ({ ok: true, payload });
    const items = [record("D-5555eeee", "Under review by the trust lead", "under review", "Frank", OPS, "2026-11-25", { open: false }), record("D-6666ffff", "Still to settle", "decided", "Frank", OPS, "2026-11-24", { open: true })];
    start(fakeGateway({ records: ok({ ok: true, items, truncated: false }) }));
    await settle();
    await openTab("decisions");
    expect([titlesIn("settled"), titlesIn("open")]).toEqual([["Under review by the trust lead"], ["Still to settle"]]);
  });

  it("shows no tabs with one record repo, and says in one line which repo could not be read", async () => {
    const ok = (payload: unknown) => ({ ok: true, payload });
    const items = DECISIONS.map((d) => ({ ...d, source: { repo: "example-org/arc-records", name: "Arc" } }));
    start(fakeGateway({ records: ok({ ok: true, items, total: items.length, truncated: false, missing: [{ repo: "example-org/company-records", name: "Company", code: "not_found" }] }) }));
    await settle();
    await openTab("decisions");
    expect((panel().querySelector(".rc-srcs") as HTMLElement).hidden).toBe(true);
    expect([note().hidden, note().textContent]).toEqual([false, "The Company decisions are not shown: its repo was not found."]);
  });

  it("lists the settled ones newest first, then those not decided yet, each with who decided, its division and its day", async () => {
    start();
    await settle();
    await openTab("decisions");
    expect([...panel().querySelectorAll(".rc-sec:not([hidden]) h2")].map((h2) => h2.textContent)).toEqual(["Settled", "Not decided yet"]);
    expect(titlesIn("settled")).toEqual(["The wordmark is the logo", "The monogram is the logo", "Ship on Fridays"]);
    expect(titlesIn("open")).toEqual([SCRIPT]);
    const line = (title: string) => [rowOf(title).querySelector(".rc-chip")?.textContent, lineOf(rowOf(title))];
    expect(line("The wordmark is the logo")).toEqual(["decided", "Frank · Brand · yesterday"]);
    expect(line("The monogram is the logo")).toEqual(["superseded", "designer · Brand · Fri 20 Nov"]);
    expect(line("Ship on Fridays")).toEqual(["decided", "Brand"]);
    expect(line(SCRIPT)).toEqual(["open", "Operations · Mon 23 Nov"]);
  });

  // Frank, 25 Nov 2026 12:05: the title is the click, never a separate Open button.
  it("opens the chat that holds a decision from its title, and has no Open button anywhere", async () => {
    const gw = start();
    await settle();
    await openTab("decisions");
    // The journal names the wordmark's chat; the monogram's owner is a chat of the arc; nothing holds the last.
    (rowOf("The wordmark is the logo").querySelector(".rc-title > button.title-link") as HTMLButtonElement).click();
    (rowOf("The monogram is the logo").querySelector(".rc-title > button.title-link") as HTMLButtonElement).click();
    expect(gw.openChat.mock.calls).toEqual([[LEAD], [WORKER]]);
    expect(rowOf("Ship on Fridays").querySelector(".rc-title button")).toBeNull();
    // "Open Inbox" is the way to what waits (Mai, 17 Dec 2026), not a way into a decision: titles stay the way in.
    expect([...panel().querySelectorAll("button:not([data-testid='arc-decisions-open-inbox'])")].map((b) => b.textContent ?? "").filter((text) => /\bopen\b/i.test(text))).toEqual([]);
  });

  it("opens a decision in place to why, who decided, when, and what it replaces by title, and follows that to its row", async () => {
    start();
    await settle();
    await openTab("decisions");
    const wordmark = rowOf("The wordmark is the logo");
    const more = wordmark.querySelector(".rc-more") as HTMLButtonElement;
    const detail = wordmark.querySelector(".rc-detail") as HTMLElement;
    expect([more.getAttribute("aria-controls"), more.getAttribute("aria-expanded"), detail.hidden]).toEqual([detail.id, "false", true]);
    (wordmark.querySelector(".rc-line") as HTMLElement).click();
    expect([more.getAttribute("aria-expanded"), detail.hidden]).toEqual(["true", false]);
    expect(detail.querySelector(".rc-text")?.textContent).toBe("It reads at small sizes; the monogram did not.");
    expect(fieldsOf(wordmark)).toEqual([
      ["Decided by", "Frank"],
      ["Date", "yesterday"],
      ["Division", "Brand"],
      ["Status", "decided"],
      ["Replaces", "The monogram is the logo, and one not listed here"],
    ]);
    (wordmark.querySelector(".rc-fields .rc-ref") as HTMLButtonElement).click();
    const monogram = rowOf("The monogram is the logo");
    expect(monogram.querySelector(".rc-more")?.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(monogram.querySelector(".rc-more"));
    expect(fieldsOf(monogram).find(([name]) => name === "Replaced by")).toEqual(["Replaced by", "The wordmark is the logo"]);
  });

  it("says so when no decision is filed", async () => {
    start(fakeGateway({ records: { ok: true, payload: { ok: true, items: [], truncated: false } } }));
    await settle();
    await openTab("decisions");
    expect([...panel().querySelectorAll(".rc-sec:not([hidden])")]).toHaveLength(0);
    expect((panel().querySelector(".rc-empty") as HTMLElement).textContent).toBe("No decisions filed yet.");
  });

  it.each([
    ["the gateway does not know arc.records.list yet", UNKNOWN_METHOD, "From the journal for now: full records once the records feed is live. Decisions are filed in the arc's record repo, in its decisions folder."],
    ["no record repo is connected", refusal("no_record_repo"), "This project has no record repo connected, so its filed decisions are not shown."],
    ["the search stopped short", refusal("search_incomplete"), "Arc could not find the record repo in this project's workspaces, so its filed decisions are not shown."],
    ["the repo is in a protected folder", refusal("protected_path"), "The record repo is in a protected folder, so its filed decisions are not shown."],
    ["the chat is not known", refusal("unknown_session"), "This chat is not known here, so its arc's filed decisions are not shown."],
  ])("says why in one calm line when %s", async (_how, records, why) => {
    start(fakeGateway({ records }));
    await settle();
    await openTab("decisions");
    expect([note().hidden, note().textContent]).toEqual([false, why]);
    expect(panel().querySelectorAll(".rc")).toHaveLength(0);
    // With no filed decisions to show, the journal's last 7 days are searched, and say so when they hold none.
    expect((panel().querySelector(".rc-empty") as HTMLElement).textContent).toBe("No decision in the journal's last 7 days.");
    expect(panel().querySelector(".rc-wait")).toBeNull();
  });
});

// Arc lead, 25 Nov 2026: until the records feed (#191) is live, Decisions shows what the journal says was decided.
describe("the journal's decisions", () => {
  // The Arc lead, 25 Nov 2026 17:58: Settled 1018, most of it the journal's, with titles twice over.
  // A-1125-64 (Ops' live check, 25 Nov 2026): the journal still showed filed decisions again under other words. With
  // the feed live the files are the decisions (Frank, 15:31), so no journal row shows at all.
  it("with the records feed live, shows the filed decisions only, and no journal row, whatever it says", async () => {
    const at = (id: number, sessionKey: string, note: string) => ({ ...JOURNAL[0], id, at: NOW - id * MIN, sessionKey, who: sessionKey === LEAD ? "Lead chat" : "designer", note });
    const journal = [
      at(31, LEAD, "Decided: the launch page goes out on Friday. The copy is ready."),
      at(32, WORKER, "Decided: the launch page goes out on Friday. Relayed to the designer."),
      at(33, LEAD, "Frank 14:23 (direct): agreed, 24 chats a division and the rest behind a group."),
      at(34, WORKER, "Decided: the wordmark is the logo."),
    ];
    start(fakeGateway({ journal }));
    await settle();
    await openTab("decisions");
    const fromJournal = [...panel().querySelectorAll('.rc-sec[data-section="settled"] .rc')].filter((row) => row.textContent?.includes("from the journal")).map((row) => row.querySelector(".rc-title")?.textContent);
    expect(fromJournal).toEqual([]);
    expect(titlesIn("settled").length).toBeGreaterThan(0);
  });

  const decided = (id: number, sessionKey: string, note: string) => ({ ...JOURNAL[0], id, at: NOW - id * MIN, sessionKey, who: sessionKey === LEAD ? "Lead chat" : "designer", note });
  const JOURNAL_DECIDED = [...JOURNAL, decided(6, WORKER, "Decided: the launch page goes out on Friday. The copy is ready."), decided(7, LEAD, "Decided D-1111aaaa: the wordmark is the logo.")];

  it("shows each decision the journal records, settled and from the journal, while the records feed is not live", async () => {
    start(fakeGateway({ records: UNKNOWN_METHOD, journal: JOURNAL_DECIDED }));
    await settle();
    await openTab("decisions");
    expect([note().hidden, note().textContent]).toEqual([false, "From the journal for now: full records once the records feed is live. Decisions are filed in the arc's record repo, in its decisions folder."]);
    // No record id shows: one the page cannot name reads as "another decision". Both are today's, so they go by title.
    // A leading "Decided:" goes: the row's chip says decided.
    expect(titlesIn("settled")).toEqual(["Decided another decision: the wordmark is the logo.", "The launch page goes out on Friday."]);
    for (const row of panel().querySelectorAll('.rc-sec[data-section="settled"] .rc')) expect(row.textContent).toContain("from the journal");
    // Each says when it was written as the page says every moment, with the exact stamp on hover (Frank: human time).
    const times = [...panel().querySelectorAll('.rc-sec[data-section="settled"] .rc time')] as HTMLElement[];
    expect(times.map((t) => t.textContent)).toEqual(["7 min ago", "6 min ago"]);
    expect(times.every((t) => /2026/.test(t.title))).toBe(true);
    expect(panel().querySelector(".rc-wait")).toBeNull();
  });

  // Arc lead, 25 Nov 2026 15:01: today's decisions say "ruling" or quote Frank, and none began "Decided".
  it("takes rulings and Frank's quoted decisions from the last 7 days, status lines too, and leaves older ones and plain instructions", async () => {
    const said = (id: number, minAgo: number, note: string, kind = "event") => ({ ...JOURNAL[0], id, at: NOW - minAgo * MIN, sessionKey: LEAD, who: "Lead chat", kind, note });
    const week = [
      said(21, 30, "Ruling: the org view ships tab by tab."),
      said(22, 60, "Frank 14:23 (direct): agreed, 24 chats a division and the rest behind a group.", "status"),
      said(23, 90, "Frank 11:26 (direct): check the workers that restarted."),
      said(24, 6 * 24 * 60, "Ruled that the beta waits for the full org view."),
      said(25, 8 * 24 * 60, "Ruling: an old one, past the week."),
      said(26, 120, "Ruling: the org view ships tab by tab."),
    ];
    start(fakeGateway({ records: UNKNOWN_METHOD, journal: week }));
    await settle();
    await openTab("decisions");
    expect(titlesIn("settled")).toEqual([
      "Frank 14:23 (direct): agreed, 24 chats a division and the…",
      "The org view ships tab by tab.",
      "Ruled that the beta waits for the full org view.",
    ]);
  });

  it("leaves out a journal decision that names a filed one while the feed is not live, and names the filed one by its title", async () => {
    start(fakeGateway({ records: UNKNOWN_METHOD, journal: JOURNAL_DECIDED }));
    await settle();
    await openTab("decisions");
    const titles = titlesIn("settled");
    expect(titles).toContain("The launch page goes out on Friday.");
    expect(titles.filter((t) => /D-1111aaaa/.test(t ?? ""))).toEqual([]);
  });

  it("with the feed live, a journal decision the files lack waits for its record", async () => {
    start(fakeGateway({ journal: JOURNAL_DECIDED }));
    await settle();
    await openTab("decisions");
    expect(titlesIn("settled")).not.toContain("The launch page goes out on Friday.");
  });
});

describe("the whole Decisions page", () => {
  it("names nothing by an id, open rows included, and writes everyone's words as text, never as markup", async () => {
    start();
    await settle();
    await openTab("decisions");
    for (const more of panel().querySelectorAll<HTMLButtonElement>(".rc-more")) more.click();
    const text = words(panel());
    expect(text).not.toMatch(/\b[TD]-[0-9a-f]{6,}\b/);
    expect(text).not.toContain(BRAND);
    expect(text).not.toContain(OPS);
    expect(panel().querySelector("script, b")).toBeNull();
    for (const img of panel().querySelectorAll("img")) expect(img.parentElement?.classList.contains("av")).toBe(true);
    expect(rowOf(SCRIPT)).toBeTruthy();
    expect(panel().textContent).toContain(SCRIPT);
  });

  // Frank, 25 Nov 2026: the agents' real avatars, not letters.
  it("puts the face of who decided beside their name: an agent's own picture, the initials of a person with none", async () => {
    start();
    await settle();
    await openTab("decisions");
    expect(rowOf("The monogram is the logo").querySelector(".rc-meta .av img")?.getAttribute("src")).toBe("/__avatars__/designer");
    const frank = rowOf("The wordmark is the logo").querySelector(".rc-meta .av") as HTMLElement;
    expect([frank.querySelector("img"), frank.textContent]).toEqual([null, "FR"]);
  });

  // Frank, 23 Nov 2026: the screen never moves under someone typing or tapping. The settled decisions wait behind their
  // pill while focus is on one of them.
  it("holds the decisions still while focus is on one, and draws a new decision once focus leaves", async () => {
    const gw = start(fakeGateway({ needs: [ROUTINE] }));
    await settle();
    await openTab("decisions");
    const title = panel().querySelector<HTMLButtonElement>(".rc-lists .rc button") as HTMLButtonElement;
    title.focus();
    gw.decisions.push(record("D-5555eeee", "Launch on a Tuesday", "decided", "Frank", BRAND, "2026-11-25"));
    // The filed decisions are read again on a read of the arc once a minute has passed.
    vi.advanceTimersByTime(60_000);
    await asked(gw);
    expect(panel().querySelector(".rc-wait")).toBeNull();
    expect(titlesIn("settled")).not.toContain("Launch on a Tuesday");
    expect([...panel().querySelectorAll<HTMLButtonElement>(".held-pill")].filter((pill) => !pill.hidden).map((pill) => pill.textContent)).toEqual(["1 new"]);
    title.blur();
    vi.advanceTimersByTime(400);
    expect(titlesIn("settled")[0]).toBe("Launch on a Tuesday");
  });
});

// A-1125-66 (the Arc lead, 25 Nov 2026): while the filed decisions were read (~5 s on mai), the page showed the
// journal's, then swapped them for the files: a flash and a shift. Nothing shows while the feed reads; the journal's
// stand in only once it has answered that it is refused or not there.
describe("Decisions while the filed decisions are read", () => {
  const decidedNow = (id: number, note: string) => ({ ...JOURNAL[0], id, at: NOW - id * MIN, note });
  const journal = [...JOURNAL, decidedNow(41, "Decided: the launch page goes out on Friday.")];
  const settledRows = () => [...panel().querySelectorAll('.rc-sec[data-section="settled"] .rc')];
  const emptyLine = () => (panel().querySelector(".rc-empty") as HTMLElement | null)?.textContent ?? "";

  async function slowFeed() {
    let answer!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      answer = resolve;
    });
    start(fakeGateway({ records: pending, journal }));
    await settle();
    await openTab("decisions");
    return answer;
  }

  it("shows the loading line alone, no journal row and no empty line, then the filed decisions in their place", async () => {
    const answer = await slowFeed();
    expect([note().hidden, note().textContent]).toEqual([false, "Reading the filed decisions…"]);
    expect(settledRows()).toEqual([]);
    expect(emptyLine()).toBe("");

    answer({ ok: true, payload: { ok: true, items: DECISIONS, truncated: false } });
    await settle();
    expect(settledRows().length).toBeGreaterThan(0);
    expect(settledRows().some((row) => row.textContent?.includes("from the journal"))).toBe(false);
  });

  it("shows the journal's only once the feed answers that it is not there", async () => {
    const answer = await slowFeed();
    expect(settledRows()).toEqual([]);

    answer(UNKNOWN_METHOD);
    await settle();
    expect(titlesIn("settled")).toContain("The launch page goes out on Friday.");
    for (const row of settledRows()) expect(row.textContent).toContain("from the journal");
  });

  it("shows an answer in hand even when a forced read follows, and discards a stale answer for another repo tab", async () => {
    const arc = { repo: "example-org/arc-records", name: "Arc" };
    const company = { repo: "example-org/company-records", name: "Company" };
    const arcItems = [record("D-1111aaaa", "Arc rule one", "decided", "Alex", OPS, "2026-11-26", { source: arc })];
    const companyItems = [record("D-2222bbbb", "Company rule one", "decided", "Sam", OPS, "2026-11-25", { source: company })];
    const pending: Array<{ params: Record<string, unknown>; resolve: (value: unknown) => void }> = [];
    const gw = start(
      fakeGateway({
        records: (params) =>
          new Promise((resolve) => {
            pending.push({ params, resolve });
          }),
        journal,
      }),
    );
    await settle();
    await openTab("decisions");
    // A forced read arrives while the first read is still in flight (switch away and back).
    await openTab("tasks");
    await openTab("decisions");
    // First settled read answers: Decisions must show it right away while the follow-up read runs.
    const firstSettled = pending.find((p) => p.params.open === false)!;
    firstSettled.resolve(asFeed(firstSettled.params, { ok: true, payload: { ok: true, items: [...arcItems, ...companyItems], truncated: false } }));
    await settle();
    expect(titlesIn("settled")).toEqual(["Arc rule one", "Company rule one"]);
    // Settle follow-up All reads so the repo tabs are ready.
    while (pending.length) {
      const next = pending.shift()!;
      next.resolve(asFeed(next.params, { ok: true, payload: { ok: true, items: [...arcItems, ...companyItems], truncated: false } }));
    }
    await settle();

    // Switch to Company (held in flight), then immediately switch back to All (unfiltered) before Company answers.
    const tabs = () => [...panel().querySelectorAll<HTMLButtonElement>('.rc-srcs [role="tab"]')];
    tabs()[2].click();
    await settle();
    const staleCompany = pending.find((p) => p.params.repo === company.repo)!;
    tabs()[0].click();
    await settle();
    // Stale Company answer arrives while All tab is selected: must be discarded (never overwrite All with Company alone).
    staleCompany.resolve(asFeed(staleCompany.params, { ok: true, payload: { ok: true, items: companyItems, truncated: false } }));
    await settle();
    expect(titlesIn("settled")).not.toEqual(["Company rule one"]);
    const allRead = pending.filter((p) => !p.params.repo && p.params.open === false).at(-1)!;
    allRead.resolve(asFeed(allRead.params, { ok: true, payload: { ok: true, items: [...arcItems, ...companyItems], truncated: false } }));
    await settle();
    expect(titlesIn("settled")).toEqual(["Arc rule one", "Company rule one"]);
    expect(gw.request).toHaveBeenCalled();
  });

  it("keeps saying Still reading across 30 s timeouts until the gateway answers, and stops retrying when leaving the tab", async () => {
    let settledCalls = 0;
    let shouldSucceed = false;
    const gw = start(
      fakeGateway({
        records: (params) => {
          if (params.open === false) settledCalls += 1;
          if (shouldSucceed) return asFeed(params, { ok: true, payload: { ok: true, items: DECISIONS, truncated: false } });
          return new Promise((resolve) => {
            window.setTimeout(() => {
              resolve({ ok: false, error: { code: "timeout", message: "Request arc.records.list timed out" } });
            }, 30_000);
          });
        },
        journal,
      }),
    );
    await settle();
    await openTab("decisions");
    expect(settledCalls).toBe(1);
    expect(note().textContent).toBe("Reading the filed decisions…");

    // After 6 s, says something true about the slow read.
    vi.advanceTimersByTime(6_000);
    await settle();
    expect(note().textContent).toBe("Still reading the decisions. This can take a minute or two.");

    // At 30 s the first read times out: asks again and keeps saying "Still reading…", no Try again yet.
    vi.advanceTimersByTime(24_000);
    await settle();
    expect(settledCalls).toBe(2);
    expect([note().hidden, note().textContent]).toEqual([false, "Still reading the decisions. This can take a minute or two."]);
    const retry = panel().querySelector(".rc-retry") as HTMLButtonElement;
    expect(retry).toBeTruthy();
    expect(retry.hidden).toBe(true);

    // At 60 s the second read times out: asks a third time, which answers and shows the decisions.
    shouldSucceed = true;
    vi.advanceTimersByTime(30_000);
    await settle();
    expect(settledCalls).toBe(3);
    expect(titlesIn("settled")).toEqual(["The wordmark is the logo", "The monogram is the logo", "Ship on Fridays"]);
    expect(retry.hidden).toBe(true);
    expect(note().hidden).toBe(true);

    // Leaving the Decisions tab stops retrying when an in-flight read times out, and returning keeps the held list and reads again.
    shouldSucceed = false;
    vi.advanceTimersByTime(60_000);
    await asked(gw);
    expect(settledCalls).toBe(4);
    await openTab("tasks");
    vi.advanceTimersByTime(30_000);
    await settle();
    expect(settledCalls).toBe(4);
    await openTab("decisions");
    expect(settledCalls).toBe(5);
    expect(titlesIn("settled")).toEqual(["The wordmark is the logo", "The monogram is the logo", "Ship on Fridays"]);
    expect(note().hidden).toBe(true);
    expect(retry.hidden).toBe(true);
  });

  it("does not show an error if a read times out while the tab is hidden, and reads again on return", async () => {
    let settledCalls = 0;
    let shouldSucceed = false;
    start(
      fakeGateway({
        records: (params) => {
          if (params.open === false) settledCalls += 1;
          if (shouldSucceed) return asFeed(params, { ok: true, payload: { ok: true, items: DECISIONS, truncated: false } });
          return new Promise((resolve) => {
            window.setTimeout(() => {
              resolve({ ok: false, error: { code: "timeout", message: "Request arc.records.list timed out" } });
            }, 30_000);
          });
        },
        journal,
      }),
    );
    await settle();
    await openTab("decisions");
    expect(settledCalls).toBe(1);

    // Leave Decisions while the first read is still in flight; it times out at 30 s while hidden.
    await openTab("tasks");
    vi.advanceTimersByTime(30_000);
    await settle();
    expect(settledCalls).toBe(1);
    expect(note().hidden).toBe(true);

    // Return within a minute: starts reading again right away (no failure line) and shows rows once it answers.
    await openTab("decisions");
    expect(settledCalls).toBe(2);
    expect([note().hidden, note().textContent]).toEqual([false, "Reading the filed decisions…"]);
    const retry = panel().querySelector(".rc-retry") as HTMLButtonElement;
    expect(retry.hidden).toBe(true);

    shouldSucceed = true;
    vi.advanceTimersByTime(30_000);
    await settle();
    expect(settledCalls).toBe(3);
    expect(titlesIn("settled")).toEqual(["The wordmark is the logo", "The monogram is the logo", "Ship on Fridays"]);
  });

  it("stops waiting after 5 minutes of timeouts with Try again, and shows a refusal at once", async () => {
    let settledCalls = 0;
    let mode: "timeout" | "refused" = "timeout";
    start(
      fakeGateway({
        records: (params) => {
          if (params.open === false) settledCalls += 1;
          if (mode === "refused") return { ok: true, payload: { ok: false, code: "no_record_repo", message: "No record repo" } };
          return new Promise((resolve) => {
            window.setTimeout(() => {
              resolve({ ok: false, error: { code: "timeout", message: "Request arc.records.list timed out" } });
            }, 30_000);
          });
        },
        journal,
      }),
    );
    await settle();
    await openTab("decisions");
    expect(settledCalls).toBe(1);

    // Nine 30 s timeouts (270 s elapsed): keeps asking and keeps showing the slow reading line.
    for (let i = 0; i < 9; i += 1) {
      vi.advanceTimersByTime(30_000);
      await settle();
    }
    expect(settledCalls).toBe(10);
    const retry = panel().querySelector(".rc-retry") as HTMLButtonElement;
    expect([note().hidden, note().textContent]).toEqual([false, "Still reading the decisions. This can take a minute or two."]);
    expect(retry.hidden).toBe(true);

    // Tenth timeout hits 5 minutes (300 s): gives up with Try again and sends no further read.
    vi.advanceTimersByTime(30_000);
    await settle();
    expect(settledCalls).toBe(10);
    expect([note().hidden, note().textContent]).toEqual([false, "The decisions couldn't be read just now."]);
    expect([retry.hidden, retry.textContent]).toEqual([false, "Try again"]);
    expect(emptyLine()).toBe("");
    expect(settledRows()).toEqual([]);

    vi.advanceTimersByTime(30_000);
    await settle();
    expect(settledCalls).toBe(10);

    // A refusal on retry shows at once without looping.
    mode = "refused";
    retry.click();
    await settle();
    expect(settledCalls).toBe(11);
    expect(note().textContent).toContain("no record repo");
    expect(retry.hidden).toBe(true);
  });

  it("keeps decisions on screen when a 60 s re-read fails and while Try again reads, and removes them on refused", async () => {
    const pending: Array<{ params: Record<string, unknown>; resolve: (value: unknown) => void }> = [];
    const gw = start(
      fakeGateway({
        records: (params) =>
          new Promise((resolve) => {
            pending.push({ params, resolve });
          }),
        journal,
      }),
    );
    await settle();
    await openTab("decisions");
    while (pending.length) {
      const next = pending.shift()!;
      next.resolve(asFeed(next.params, { ok: true, payload: { ok: true, items: DECISIONS, truncated: false } }));
    }
    await settle();
    expect(titlesIn("settled")).toEqual(["The wordmark is the logo", "The monogram is the logo", "Ship on Fridays"]);

    // 60 s re-read fails: rows stay on screen with the failure line and Try again above them.
    vi.advanceTimersByTime(60_000);
    await asked(gw);
    expect(pending.length).toBeGreaterThan(0);
    while (pending.length) {
      pending.shift()!.resolve({ ok: false, error: { code: "connection_lost", message: "Connection closed" } });
    }
    await settle();
    expect(titlesIn("settled")).toEqual(["The wordmark is the logo", "The monogram is the logo", "Ship on Fridays"]);
    expect([note().hidden, note().textContent]).toEqual([false, "The decisions couldn't be read just now."]);
    const retry = panel().querySelector(".rc-retry") as HTMLButtonElement;
    expect([retry.hidden, retry.textContent]).toEqual([false, "Try again"]);

    // Clicking Try again keeps the rows on screen while reading (never blanks them).
    retry.click();
    await settle();
    expect(titlesIn("settled")).toEqual(["The wordmark is the logo", "The monogram is the logo", "Ship on Fridays"]);
    expect(note().textContent).toBe("Reading the filed decisions…");
    expect(retry.hidden).toBe(true);
    vi.advanceTimersByTime(6_000);
    await settle();
    expect(note().textContent).toBe("Still reading the decisions. This can take a minute or two.");
    expect(titlesIn("settled")).toEqual(["The wordmark is the logo", "The monogram is the logo", "Ship on Fridays"]);

    // A refused answer (no permission / no repo) still removes the filed rows.
    while (pending.length) {
      pending.shift()!.resolve({ ok: true, payload: { ok: false, code: "no_record_repo", message: "No record repo" } });
    }
    await settle();
    expect(titlesIn("settled")).not.toContain("The wordmark is the logo");
    expect(retry.hidden).toBe(true);
    expect(note().textContent).toContain("no record repo");
  });

  it("never shows another repo tab's rows when switching to a repo tab whose read fails", async () => {
    const arc = { repo: "example-org/arc-records", name: "Arc" };
    const company = { repo: "example-org/company-records", name: "Company" };
    const arcItems = [record("D-1111aaaa", "Arc rule one", "decided", "Alex", OPS, "2026-11-26", { source: arc })];
    const companyItems = [record("D-2222bbbb", "Company rule one", "decided", "Sam", OPS, "2026-11-25", { source: company })];
    let failCompany = true;
    start(
      fakeGateway({
        records: (params) => {
          if (params.repo === company.repo && failCompany) {
            return Promise.resolve({ ok: false, error: { code: "connection_lost", message: "Connection closed" } });
          }
          return Promise.resolve(asFeed(params, { ok: true, payload: { ok: true, items: [...arcItems, ...companyItems], truncated: false } }));
        },
        journal,
      }),
    );
    await settle();
    await openTab("decisions");
    expect(titlesIn("settled")).toEqual(["Arc rule one", "Company rule one"]);

    const tabs = () => [...panel().querySelectorAll<HTMLButtonElement>('.rc-srcs [role="tab"]')];
    tabs()[2].click();
    await settle();
    expect(titlesIn("settled")).toEqual([]);
    expect([note().hidden, note().textContent]).toEqual([false, "The decisions couldn't be read just now."]);
    const retry = panel().querySelector(".rc-retry") as HTMLButtonElement;
    expect(retry.hidden).toBe(false);
    expect(tabs()[2].getAttribute("aria-selected")).toBe("true");

    // Retrying on Company recovers Company's rows alone.
    failCompany = false;
    retry.click();
    await settle();
    expect(titlesIn("settled")).toEqual(["Company rule one"]);
    expect(retry.hidden).toBe(true);
  });
});
