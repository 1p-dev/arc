import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, arcLiveScripts, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * The live arc's Activity tab (`runtime/assets/apps/arc-live/activity.js`, `activity-rows.js`, `activity-model.js`),
 * mounted as the app mounts it, over a fake SDK that answers `journal.query` as the journal does (its filters, newest
 * first, a page at a time with a cursor) and keeps the params of every read. It pins Frank's rules for the page (25 Nov
 * 2026): chats and divisions named in words and never by an id, the agents' own faces, a title that opens its chat
 * while the rest of the row opens in place, no Open button, filters in plain words, a list that holds still under the
 * person, and agents' words as text, never markup.
 */

const ROOT = "agent:main:lead";
const WORKER = "agent:designer:worker-1";
const HELPER = "agent:main:helper";
/** A division's lead, known only by its label (`<division id>:lead`): "Ops lead", never the id. */
const OPS_LEAD = "agent:ops:lead";
/** A chat whose label is generated: named for its agent ("ops chat"), never by the label. */
const OPS_TEAM = "agent:ops:team-chat";
const BRAND = "brand-4c2f9a1b";
const OPS = "ops-abcdef012345";
const OPS_TEAM_LABEL = "team-chat-ops-manager-89d554ad";
const MIN = 60_000;
/** Noon in the viewer's own time: today, yesterday and the days before are the same days in every time zone. */
const NOW = new Date(2026, 10, 25, 12, 0).getTime();
/** A generated id, as `ArcLiveModel` spots one (8 or more hex digits with a letter among them): none may show. */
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
    session(ROOT, null, { title: "Lead chat" }),
    session(WORKER, ROOT, { label: "designer", divisionId: BRAND, divisionName: "Brand" }),
    session(HELPER, ROOT, { title: "Helper" }),
    session(OPS_LEAD, ROOT, { label: `${OPS}:lead`, divisionId: OPS, divisionName: "Ops" }),
    session(OPS_TEAM, OPS_LEAD, { label: OPS_TEAM_LABEL, divisionId: OPS, divisionName: "Ops" }),
  ],
};
/** What each chat's entries carry in `who`: its label when it has one, as the journal keeps it. */
const WHO: Record<string, string> = { [ROOT]: "Lead chat", [WORKER]: "designer", [HELPER]: "Helper", [OPS_LEAD]: `${OPS}:lead`, [OPS_TEAM]: OPS_TEAM_LABEL };
const DIVISIONS: Record<string, string[]> = { [WORKER]: [BRAND], [OPS_LEAD]: [OPS], [OPS_TEAM]: [OPS] };

/** A journal entry as `journal.query` answers it (`runtime/src/journal/rpc.ts`). */
type Entry = {
  id: number;
  at: number;
  who: string;
  sessionKey: string;
  rootKey: string;
  arc: string;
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
};

const entry = (id: number, minAgo: number, sessionKey: string, status: string, note: string, extra: Partial<Entry> = {}): Entry => ({
  id,
  at: NOW - minAgo * MIN,
  who: WHO[sessionKey] ?? sessionKey,
  sessionKey,
  rootKey: ROOT,
  arc: ROOT,
  kind: "status",
  scale: "task",
  urgency: "notable",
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
/** The arc's journal, newest first: a major wait with a headline, a long routine event, a task's earlier step, a run's start. */
const journal = (): Entry[] => [
  entry(5, 2, WORKER, "waiting", WAIT_NOTE, { taskId: "logo", headline: "Asks which logo to use", urgency: "major", files: ["brand/logo-wordmark.svg", "brand/logo-monogram.svg"] }),
  entry(4, 5, HELPER, "completed", LONG_NOTE, { urgency: "routine", kind: "event" }),
  entry(3, 9, WORKER, "active", "Drawing the logo. Two shapes so far.", { taskId: "logo", currentStatus: "waiting" }),
  entry(2, 12, ROOT, "active", "Run started", { runtime: true, urgency: "routine" }),
  entry(1, 20, ROOT, "blocked", "Waiting on the brand brief"),
];

type Params = Record<string, unknown>;
const URGENCIES = ["routine", "notable", "major", "emergency"];

/** `journal.query` over `entries`, with its filters and pages; `state.failure` makes every read answer that it failed. */
function fakeSdk(entries: Entry[] = journal()) {
  const reads: Params[] = [];
  const state = { entries, failure: null as string | null };
  const request = vi.fn(async (method: string, params: Params) => {
    if (method !== "journal.query") return { ok: false, error: { code: "UNKNOWN", message: "unknown" } };
    reads.push({ ...params });
    if (state.failure) return { ok: true, payload: { ok: false, code: "unavailable", message: state.failure } };
    const least = URGENCIES.indexOf((params.minUrgency as string | undefined) ?? "routine");
    const needle = typeof params.text === "string" ? params.text.toLowerCase() : null;
    const matching = state.entries.filter(
      (e) =>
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
    return { ok: true, payload: { ok: true, scope: "tree", project: null, entries: matching.slice(from, from + limit), nextCursor: next, next } };
  });
  return { request, reads, state };
}
type Sdk = ReturnType<typeof fakeSdk>;
type Page = { el: HTMLElement; update: (read: unknown, now: number) => void; shown: () => void };

const PAGE_SCRIPTS = ["dom.js", "model.js", "reads.js", "activity-model.js", "activity-rows.js", "activity.js"];
/** What this page and the app's other pages leave on `window`, beside the shared helper's list. */
const MORE_GLOBALS = ["ArcLiveActivity", "ArcLiveActivityModel", "ArcLiveActivityRows", "ArcLiveTabs", "ArcLiveOrg", "ArcLiveTasks", "ArcLiveDecisions", "ArcLiveChats", "PlayerOneUI"];

/** The page as `app.js` mounts it, with the scripts it needs, in the document so focus can sit in it. */
function mount(sdk: Sdk = fakeSdk()) {
  runArcLiveScripts(PAGE_SCRIPTS);
  const openChat = vi.fn();
  const ctx = { gw: () => sdk, chat: () => ROOT, openChat, open: vi.fn() };
  const page = (window as unknown as { ArcLiveActivity: { mount: (ctx: unknown) => Page } }).ArcLiveActivity.mount(ctx);
  document.body.appendChild(page.el);
  /** One read of the arc, as the app hands each to every page. */
  const read = () => page.update({ tree: TREE, waiting: { items: [], truncated: false }, needs: { items: [], truncated: false }, entries: [] }, NOW);
  return { page, sdk, openChat, read };
}

/** Lets the page's promise chains run out: it waits on nothing but the fake SDK's answers. */
async function settle() {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
}

/** The page with the arc read and its tab shown, its first page drawn. */
async function shown(sdk: Sdk = fakeSdk()) {
  const app = mount(sdk);
  app.read();
  app.page.shown();
  await settle();
  return app;
}

/** What every read of the list asks for: the arc's whole tree, superseded entries and the runtime's rows, fifty a page. */
const BASE = { sessionKey: ROOT, scope: "tree", history: true, runtime: true, limit: 50 };
const lastRead = (sdk: Sdk) => sdk.reads[sdk.reads.length - 1];
const rows = (root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(".act-row")];
const titles = (root: ParentNode = document) => rows(root).map((row) => row.querySelector(".act-t")?.textContent);
// A part the row hides (no division) is not on its line, nor its dot.
const meta = (row: HTMLElement) =>
  [...row.querySelectorAll<HTMLElement>(".act-who, .act-dv, .act-at")]
    .filter((n) => !n.hidden)
    .map((n) => n.textContent)
    .join(" · ");
const faceOf = (row: HTMLElement) => row.querySelector(".act-h > .av img")?.getAttribute("src") ?? null;
const buttonIn = (root: ParentNode, name: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name);
const chip = (name: string) => buttonIn(document.querySelector(".act-kinds") as HTMLElement, name) as HTMLButtonElement;
const searchBox = () => document.querySelector<HTMLInputElement>('.act input[type="search"]') as HTMLInputElement;
const pill = () => document.querySelector(".act .held-pill") as HTMLButtonElement;
const stateLine = () => (document.querySelector<HTMLElement>(".act-state") as HTMLElement).textContent;
const options = (label: string) => [...(document.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement).options].map((o) => o.textContent);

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
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  clearArcLiveGlobals();
  for (const name of MORE_GLOBALS) delete (window as unknown as Record<string, unknown>)[name];
  window.history.replaceState(null, "", "/");
});

describe("the live arc's Activity tab", () => {
  it("reads the arc's journal itself the first time its tab is shown, and not before", async () => {
    const { page, sdk, read } = mount();
    read();
    await settle();
    expect(sdk.reads).toEqual([]);
    page.shown();
    expect(stateLine()).toBe("Reading the journal…");
    await settle();
    expect(sdk.reads).toEqual([BASE]);
    page.shown();
    await settle();
    expect(sdk.reads).toHaveLength(1);
  });

  it("draws every entry newest first: its writer's own face, a short title, who · division · time, and its status as a dot and a word", async () => {
    await shown();
    // The headline, else the note's first sentence, cut at 60 characters (`ArcLiveModel.titleOf`).
    expect(titles()).toEqual(["Asks which logo to use", "Copied the press kit into the shared folder and checked…", "Drawing the logo.", "Run started", "Waiting on the brand brief"]);
    for (const title of titles()) expect(Array.from(title ?? "").length).toBeLessThanOrEqual(60);
    expect(rows().map(meta)).toEqual([
      "designer · Brand · 2 min ago",
      "Helper · 5 min ago",
      "designer · Brand · 9 min ago",
      "Lead chat · 12 min ago",
      "Lead chat · 20 min ago",
    ]);
    // A chat in no division has no division word on its row, and no dot for one (Arc lead, 25 Nov 2026).
    const helper = rows()[1];
    expect([(helper.querySelector(".act-dv") as HTMLElement).hidden, (helper.querySelector(".act-dvs") as HTMLElement).hidden]).toEqual([true, true]);
    // The time is a moment as a person says it, with the exact moment on hover (Frank, 25 Nov 2026: human time).
    const at = rows()[0].querySelector(".act-at") as HTMLElement;
    expect([at.tagName, at.getAttribute("datetime"), at.getAttribute("title")]).toEqual(["TIME", new Date(NOW - 2 * MIN).toISOString(), "Wed 25 Nov 2026, 11:58:00"]);
    expect(rows().map((row) => row.querySelector(".act-w")?.textContent)).toEqual(["waiting", "finished", "working", "working", "blocked"]);
    expect(rows().map((row) => row.querySelector(".act-s .dot")?.className)).toEqual(["dot warn", "dot done", "dot running", "dot running", "dot bad"]);
    // The agent's own picture, from the gateway, over the name's initials, which show only if it cannot load.
    expect(rows().map(faceOf)).toEqual(["/__avatars__/designer", "/__avatars__/main", "/__avatars__/designer", "/__avatars__/main", "/__avatars__/main"]);
    expect(rows().map((row) => row.querySelector(".act-h > .av")?.textContent)).toEqual(["DE", "HE", "DE", "LC", "LC"]);
    expect(rows().every((row) => row.querySelector(".act-h > .av img")?.getAttribute("alt") === "")).toBe(true);
    // Routine muted, notable plain, major raised; the runtime's own row muted, whatever its urgency.
    expect(rows().map((row) => row.dataset.u)).toEqual(["major", "routine", "notable", "runtime", "notable"]);
    expect(stateLine()).toBe("");
  });

  it("names every chat and division in words, never by an id: a lead's label as its division and role, a generated label never", async () => {
    const named = [
      entry(4, 1, OPS_LEAD, "active", "Planning the rota.", { taskId: "rota" }),
      entry(3, 2, OPS_TEAM, "active", "Paging the on-call.", { taskId: "page-7f3a9c2e1b" }),
      // Chats the tree no longer holds, named by what their entries carry.
      entry(2, 3, "agent:ops:gone", "completed", "Handed over.", { who: `${OPS}:lead`, divisions: [OPS] }),
      entry(1, 4, "agent:ops:other", "active", "Still here.", { who: "ops-manager-5e0f9a3c" }),
    ];
    await shown(fakeSdk(named));
    expect(rows().map(meta)).toEqual(["Ops lead · 1 min ago", "ops chat · Ops · 2 min ago", "Ops lead · 3 min ago", "Unnamed chat · 4 min ago"]);
    expect(rows().map(faceOf)).toEqual(["/__avatars__/ops", "/__avatars__/ops", "/__avatars__/ops", "/__avatars__/ops"]);
    expect(options("Division")).toEqual(["All divisions", "Lead chat", "Brand", "Ops"]);
    expect(options("Person")).toEqual(["Everyone", "Lead chat", "designer", "Helper", "Ops lead", "ops chat"]);
    // A task is named only when its id is a name.
    for (const row of rows()) (row.querySelector(".xr-more") as HTMLButtonElement).click();
    expect(rows().map((row) => row.querySelector(".act-task")?.textContent ?? null)).toEqual(["rota", null, null, null]);
    // Nothing on the page, its choices and its labels included, is an id or a key.
    const page = document.querySelector(".act") as HTMLElement;
    const words = [page.textContent ?? "", ...[...page.querySelectorAll("[aria-label], [title]")].flatMap((n) => [n.getAttribute("aria-label") ?? "", n.getAttribute("title") ?? ""])];
    for (const said of words) {
      expect(said).not.toMatch(MACHINE_ID);
      expect(said).not.toContain("agent:");
    }
  });

  it("opens a row's chat from its title, and the rest of the row in place to its whole note, task and files, with no Open button", async () => {
    const { openChat } = await shown();
    const [first, second, third] = rows();
    const title = first.querySelector(".act-t") as HTMLButtonElement;
    const more = first.querySelector(".xr-more") as HTMLButtonElement;
    const detail = first.querySelector(".act-d") as HTMLElement;
    // The title is a button that reads as the title: hover underline, the focus ring, and Enter, as a button has them.
    expect(title.tagName).toBe("BUTTON");
    expect(title.getAttribute("type")).toBe("button");
    expect(title.classList.contains("title-link")).toBe(true);
    title.click();
    expect(openChat).toHaveBeenCalledWith(WORKER);
    // Its press never opens or closes the row.
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(detail.hidden).toBe(true);
    // A press anywhere else on the row opens it in place.
    expect(more.getAttribute("aria-controls")).toBe(detail.id);
    expect(more.getAttribute("aria-label")).toBe("Show the whole note: Asks which logo to use");
    (first.querySelector(".act-m") as HTMLElement).click();
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(first.classList.contains("open")).toBe(true);
    expect(detail.hidden).toBe(false);
    expect(detail.querySelector(".act-n")?.textContent).toBe(WAIT_NOTE);
    expect(detail.querySelector(".act-task")?.textContent).toBe("logo");
    expect([...detail.querySelectorAll(".act-files li")].map((li) => li.textContent)).toEqual(["brand/logo-wordmark.svg", "brand/logo-monogram.svg"]);
    title.click();
    expect(openChat).toHaveBeenCalledTimes(2);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    // The chevron, the keyboard's way, closes it again.
    more.click();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(detail.hidden).toBe(true);
    // The titles are the way in: no button reads Open, and none carries it as a tip.
    const names = [...document.querySelectorAll<HTMLButtonElement>(".act button")].map((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim());
    expect(names.filter((name) => /^open\b/i.test(name))).toEqual([]);
    // No tooltip says Open; a time's own title is the exact moment it stands for (human time).
    expect(document.querySelectorAll(".act [title]:not(time)")).toHaveLength(0);
    for (const time of document.querySelectorAll(".act time[title]")) expect(time.getAttribute("title")).toMatch(/^\w{3} \d{1,2} \w{3} \d{4}, \d{2}:\d{2}:\d{2}$/);
    // An entry with no task has no task history; one its task has moved past says where the task is now.
    expect(buttonIn(second, "Task history")).toBeUndefined();
    expect(buttonIn(third, "Task history")).toBeDefined();
    expect(third.querySelector(".act-now")?.textContent).toBe("Its task is waiting now.");
  });

  it("asks the journal for each status choice, one tab stop whose arrows move and choose, and for none under All", async () => {
    const { sdk } = await shown();
    const group = document.querySelector('[role="radiogroup"][aria-label="Status"]') as HTMLElement;
    const radios = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios.map((r) => r.textContent)).toEqual(["All", "Working", "Waiting", "Blocked", "Done", "Failed"]);
    expect(radios.map((r) => r.tabIndex)).toEqual([0, -1, -1, -1, -1, -1]);
    const statuses: Array<[string, string]> = [
      ["Working", "active"],
      ["Waiting", "waiting"],
      ["Blocked", "blocked"],
      ["Done", "completed"],
      ["Failed", "failed"],
    ];
    for (const [name, status] of statuses) {
      chip(name).click();
      await settle();
      expect(lastRead(sdk)).toEqual({ ...BASE, status });
      expect(chip(name).getAttribute("aria-checked")).toBe("true");
      expect(chip(name).tabIndex).toBe(0);
      expect(chip("All").getAttribute("aria-checked")).toBe("false");
    }
    chip("Blocked").click();
    await settle();
    expect(titles()).toEqual(["Waiting on the brand brief"]);
    chip("Blocked").focus();
    key(chip("Blocked"), "ArrowRight");
    await settle();
    expect(document.activeElement).toBe(chip("Done"));
    expect(lastRead(sdk)).toEqual({ ...BASE, status: "completed" });
    key(chip("Done"), "End");
    key(chip("Failed"), "ArrowRight");
    await settle();
    expect(document.activeElement).toBe(chip("All"));
    expect(chip("All").getAttribute("aria-checked")).toBe("true");
    expect(lastRead(sdk)).toEqual(BASE);
    expect(titles()).toHaveLength(5);
  });

  it("asks the journal for the division, the person by chat, the kind and notable and above, each chosen by name", async () => {
    const { sdk } = await shown();
    expect(options("Kind")).toEqual(["All kinds", "Updates", "Events"]);
    choose("Division", "Brand");
    await settle();
    expect(lastRead(sdk)).toEqual({ ...BASE, division: BRAND });
    expect(titles()).toEqual(["Asks which logo to use", "Drawing the logo."]);
    choose("Person", "designer");
    await settle();
    expect(lastRead(sdk)).toEqual({ ...BASE, division: BRAND, who: WORKER });
    choose("Division", "All divisions");
    choose("Person", "Helper");
    await settle();
    expect(lastRead(sdk)).toEqual({ ...BASE, who: HELPER });
    expect(titles()).toEqual(["Copied the press kit into the shared folder and checked…"]);
    choose("Person", "Everyone");
    choose("Kind", "Events");
    await settle();
    expect(lastRead(sdk)).toEqual({ ...BASE, kind: "event" });
    expect(titles()).toEqual(["Copied the press kit into the shared folder and checked…"]);
    choose("Kind", "All kinds");
    const urgent = document.querySelector(".act-urg") as HTMLButtonElement;
    expect(urgent.textContent).toBe("Notable and above");
    urgent.click();
    await settle();
    expect(lastRead(sdk)).toEqual({ ...BASE, minUrgency: "notable" });
    expect(urgent.getAttribute("aria-pressed")).toBe("true");
    expect(titles()).toEqual(["Asks which logo to use", "Drawing the logo.", "Waiting on the brand brief"]);
    urgent.click();
    await settle();
    expect(lastRead(sdk)).toEqual(BASE);
  });

  it("keeps to the management chat's lane when it is chosen, which has no division id for the journal to filter by", async () => {
    const { sdk } = await shown();
    choose("Division", "Lead chat");
    await settle();
    expect(sdk.reads).toEqual([BASE, BASE]);
    expect(titles()).toEqual(["Copied the press kit into the shared folder and checked…", "Run started", "Waiting on the brand brief"]);
  });

  it("searches the notes once typing pauses, or at Enter, and draws what it found while the person is still in the box", async () => {
    const { sdk, read } = await shown();
    const box = searchBox();
    expect(box.getAttribute("aria-label")).toBe("Search the notes");
    box.focus();
    box.value = "logo";
    box.dispatchEvent(new Event("input"));
    await settle();
    expect(sdk.reads).toHaveLength(1);
    vi.advanceTimersByTime(300);
    await settle();
    expect(lastRead(sdk)).toEqual({ ...BASE, text: "logo" });
    // The person's own search is drawn at once, though the list holds still for anyone typing.
    expect(document.activeElement).toBe(box);
    expect(titles()).toEqual(["Asks which logo to use", "Drawing the logo."]);
    expect(pill().hidden).toBe(true);
    // What the arc brings while they type waits behind the pill, counted against what is on the list.
    sdk.state.entries = [entry(6, 1, WORKER, "completed", "Logo picked. The wordmark won."), ...sdk.state.entries];
    read();
    await settle();
    expect(lastRead(sdk)).toEqual({ ...BASE, text: "logo" });
    expect(titles()).toEqual(["Asks which logo to use", "Drawing the logo."]);
    expect(pill().hidden).toBe(false);
    expect(pill().textContent).toBe("1 new");
    // Enter reads at once; a control character is a space to the journal, and an empty box searches nothing.
    box.value = "brand\tbrief";
    key(box, "Enter");
    await settle();
    expect(lastRead(sdk)).toEqual({ ...BASE, text: "brand brief" });
    expect(titles()).toEqual(["Waiting on the brand brief"]);
    expect(pill().hidden).toBe(true);
    box.value = "  ";
    key(box, "Enter");
    await settle();
    expect(lastRead(sdk)).toEqual(BASE);
    expect(titles()).toHaveLength(6);
    expect(box.maxLength).toBe(200);
  });

  it("pages older entries with the journal's cursor, under the same filters, until there are none", async () => {
    const many = Array.from({ length: 60 }, (_, i) => entry(60 - i, i + 1, ROOT, "active", `Step ${60 - i}.`));
    const { sdk } = await shown(fakeSdk(many));
    chip("Working").click();
    await settle();
    expect(titles()).toHaveLength(50);
    const more = document.querySelector(".act-older") as HTMLButtonElement;
    expect(more.textContent).toBe("Show older");
    expect(more.hidden).toBe(false);
    more.click();
    await settle();
    expect(lastRead(sdk)).toEqual({ ...BASE, status: "active", cursor: "50" });
    expect(titles()).toHaveLength(60);
    expect(titles()[59]).toBe("Step 1.");
    expect(more.hidden).toBe(true);
  });

  it("shows every entry of a row's task inside the row, read by its task id, each writer by name", async () => {
    const { sdk } = await shown();
    const row = rows()[2];
    (row.querySelector(".xr-more") as HTMLButtonElement).click();
    const toggle = buttonIn(row, "Task history") as HTMLButtonElement;
    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe(row.querySelector(".act-hist")?.id);
    expect(row.querySelector(".act-hist")?.textContent).toBe("Reading the task's history…");
    await settle();
    expect(lastRead(sdk)).toEqual({ sessionKey: ROOT, scope: "tree", taskId: "logo", history: true, runtime: true, limit: 100 });
    const lines = [...row.querySelectorAll(".act-hist .act-hi")];
    expect(lines.map((li) => li.querySelector(".act-ht")?.textContent)).toEqual(["Asks which logo to use", "Drawing the logo."]);
    expect(lines.map((li) => li.querySelector(".act-hm")?.textContent)).toEqual(["designer · waiting · 2 min ago", "designer · working · 9 min ago"]);
    // The row it was opened from is marked in its task's history.
    expect(lines.map((li) => li.getAttribute("aria-current"))).toEqual([null, "true"]);
    toggle.click();
    expect((row.querySelector(".act-hist") as HTMLElement).hidden).toBe(true);
  });

  it("reads its first page again when the arc changes, and holds what is new while focus is in the list, behind a pill", async () => {
    const { sdk, read } = await shown();
    choose("Division", "Brand");
    await settle();
    const chevron = rows()[0].querySelector(".xr-more") as HTMLButtonElement;
    chevron.focus();
    expect(document.activeElement).toBe(chevron);
    sdk.state.entries = [entry(6, 1, WORKER, "completed", "Logo picked. The wordmark won.", { taskId: "logo" }), ...sdk.state.entries];
    read();
    await settle();
    expect(lastRead(sdk)).toEqual({ ...BASE, division: BRAND });
    expect(titles()).toEqual(["Asks which logo to use", "Drawing the logo."]);
    expect(pill().hidden).toBe(false);
    expect(pill().textContent).toBe("1 new");
    pill().click();
    expect(titles()).toEqual(["Logo picked.", "Asks which logo to use", "Drawing the logo."]);
    expect(pill().hidden).toBe(true);
    // With the person off the list, what is new goes straight in.
    (document.activeElement as HTMLElement).blur();
    sdk.state.entries = [entry(7, 0, WORKER, "active", "Exporting the wordmark."), ...sdk.state.entries];
    read();
    await settle();
    expect(titles()).toEqual(["Exporting the wordmark.", "Logo picked.", "Asks which logo to use", "Drawing the logo."]);
    expect(pill().hidden).toBe(true);
  });

  it("puts a line before each day: Today, Yesterday, then the weekday and the date", async () => {
    const days = [entry(3, 60, ROOT, "active", "This morning."), entry(2, 24 * 60, ROOT, "active", "Yesterday at noon."), entry(1, 48 * 60 + 30, ROOT, "completed", "Two days back.")];
    await shown(fakeSdk(days));
    const lines = [...document.querySelectorAll(".act-list > li")].map((li) => (li.classList.contains("act-day") ? `# ${li.textContent}` : li.querySelector(".act-t")?.textContent));
    expect(lines).toEqual(["# Today", "This morning.", "# Yesterday", "Yesterday at noon.", "# Mon 23 Nov", "Two days back."]);
    // Each row's own time follows the same rule: the hour first, then the day.
    expect(rows().map((row) => row.querySelector(".act-at")?.textContent)).toEqual(["an hour ago", "yesterday 12:00", "Mon 23 Nov"]);
  });

  it("says when nothing is written yet", async () => {
    await shown(fakeSdk([]));
    expect(stateLine()).toBe("Nothing written yet.");
    expect(rows()).toHaveLength(0);
    expect((document.querySelector(".act-older") as HTMLElement).hidden).toBe(true);
  });

  it("says when nothing matches the filters chosen", async () => {
    await shown();
    chip("Failed").click();
    await settle();
    expect(rows()).toHaveLength(0);
    expect(stateLine()).toBe("Nothing matches these filters.");
  });

  it("says when the journal could not be read, with the journal's own words", async () => {
    const sdk = fakeSdk();
    sdk.state.failure = "journal.db is locked";
    await shown(sdk);
    expect(rows()).toHaveLength(0);
    expect(stateLine()).toBe("The journal could not be read: journal.db is locked.");
  });

  it("writes what agents wrote as text, never as markup, and draws a face only for a real agent id", async () => {
    const hostile = [
      entry(2, 1, "agent:..:x", "active", "Unplaced.", { who: "<em>ghost</em>" }),
      entry(1, 2, WORKER, "active", "<img src=x onerror=alert(1)> done.", { headline: "<b>bold</b> claim", taskId: "<i>t</i>", files: ["<script>x()</script>"] }),
    ];
    await shown(fakeSdk(hostile));
    const row = rows()[1];
    (row.querySelector(".xr-more") as HTMLButtonElement).click();
    (buttonIn(row, "Task history") as HTMLButtonElement).click();
    await settle();
    const page = document.querySelector(".act") as HTMLElement;
    expect(page.querySelectorAll("script, i, em")).toHaveLength(0);
    expect([...page.querySelectorAll("b")].every((b) => b.classList.contains("act-who"))).toBe(true);
    // The only pictures are faces, from the gateway's own address; a key naming no agent id has its initials alone.
    expect([...page.querySelectorAll("img")].map((img) => img.getAttribute("src"))).toEqual(["/__avatars__/designer"]);
    expect(faceOf(rows()[0])).toBeNull();
    expect(titles()).toEqual(["Unplaced.", "<b>bold</b> claim"]);
    expect(rows()[0].querySelector(".act-who")?.textContent).toBe("<em>ghost</em>");
    expect(row.querySelector(".act-n")?.textContent).toBe("<img src=x onerror=alert(1)> done.");
    expect(row.querySelector(".act-task")?.textContent).toBe("<i>t</i>");
    expect(row.querySelector(".act-files li")?.textContent).toBe("<script>x()</script>");
    expect(row.querySelector(".act-hist .act-ht")?.textContent).toBe("<b>bold</b> claim");
  });
});

describe("the Activity tab's choices", () => {
  it("tells two chats of one name apart by their division, and by a number when they share that too", () => {
    runArcLiveScripts(["dom.js", "model.js", "activity-model.js"]);
    const act = (window as unknown as { ArcLiveActivityModel: { personChoices: (tree: unknown) => Array<{ value: string; name: string }> } }).ArcLiveActivityModel;
    const tree = {
      ...TREE,
      sessions: [
        ...TREE.sessions,
        session("agent:designer:ops", OPS_LEAD, { label: "designer", divisionId: OPS }),
        session("agent:designer:ops-2", OPS_LEAD, { label: "designer", divisionId: OPS }),
      ],
    };
    expect(act.personChoices(tree).map((c) => c.name)).toEqual(["Everyone", "Lead chat", "designer · Brand", "Helper", "Ops lead", "ops chat", "designer · Ops", "designer · Ops (2)"]);
    expect(act.personChoices(tree)[2].value).toBe(WORKER);
  });
});

describe("the Activity tab in the app", () => {
  it("stands in its tab, and reads its journal when the tab is first shown", async () => {
    const sdk = fakeSdk();
    const answer = (payload: Record<string, unknown>) => ({ ok: true, payload: { ok: true, ...payload } });
    const gw = {
      request: vi.fn(async (method: string, params: Params) => {
        // The page's own reads ask for fifty; the app's (Now's journal, and the arcs it offers) ask for more.
        if (method === "journal.query" && params.limit === 50) return sdk.request(method, params);
        if (method === "journal.query" && params.sessionKey) return answer({ entries: journal(), nextCursor: null });
        if (method === "journal.query") return answer({ entries: [{ arc: ROOT, rootKey: ROOT }], nextCursor: null });
        if (method === "arc.tree") return answer(TREE);
        if (method === "arc.waiting" || method === "arc.needs") return answer({ rootKey: ROOT, truncated: false, items: [] });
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
    (window as unknown as { PlayerOne: unknown }).PlayerOne = { connect: () => Promise.resolve(gw) };
    // The org chart Arc ships under `__ui/` is not this page's: the Organization tab draws its plain list without it.
    runArcLiveScripts(arcLiveScripts().filter((name) => !name.startsWith("__ui/")));
    await settle();
    const panel = document.getElementById("panel-activity") as HTMLElement;
    expect(panel.classList.contains("act")).toBe(true);
    expect(panel.getAttribute("role")).toBe("tabpanel");
    expect(panel.hidden).toBe(true);
    expect(sdk.reads).toEqual([]);
    (document.getElementById("tab-activity") as HTMLButtonElement).click();
    await settle();
    expect(panel.hidden).toBe(false);
    expect(sdk.reads).toEqual([BASE]);
    expect(titles(panel)).toHaveLength(5);
    // A title opens its chat through the app.
    (panel.querySelector(".act-t") as HTMLButtonElement).click();
    expect(gw.openChat).toHaveBeenCalledWith(WORKER);
  });
});
