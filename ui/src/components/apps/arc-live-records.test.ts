import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * What the live arc's Tasks and Decisions show, decided from what was read (`runtime/assets/apps/arc-live/
 * records-model.js`): an answer of `arc.records.list` read once, its refusals in words, the filed tasks merged with the
 * journal by task id, the decisions settled or not, and nothing named by an id. Pure, so it runs as it is.
 */

type Who = { name: string; sessionKey: string | null; agentId?: string };
type Filed = { id: string; title: string; status: string; owner: string; division: string; date: string; summary: string; replaces: string[]; replacedBy: string[]; partOf: string };
type State = { phase: string; code?: string; items?: Filed[]; truncated?: boolean; slow?: boolean };
type TaskRow = {
  key: string;
  title: string;
  section: string;
  status: string;
  filed: string;
  tone: string;
  chat: string | null;
  holder: Who | null;
  owner: Who | null;
  division: string;
  movedAt: number | null;
  date: string;
  summary: string;
  said: string;
  waitsOn: string;
  blockedBy: string;
  taskIds: string[];
  taskName: string;
  fromJournal: boolean;
};
type DecisionRow = { key: string; title: string; status: string; group: string; tone: string; replaced: boolean; chat: string | null; owner: Who | null; division: string; date: string; summary: string; replaces: string[]; replacedBy: string[] };
type RecordsModel = {
  answerOf: (res: unknown, kind: string) => State;
  noteOf: (state: State, kind: string) => string;
  canRetry: (state: State) => boolean;
  isDecisionNote: (note: unknown) => boolean;
  taskRows: (tree: unknown, entries: unknown[], records: Filed[]) => TaskRow[];
  decisionRows: (tree: unknown, entries: unknown[], records: Filed[], feedLive?: boolean) => DecisionRow[];
  readable: (text: string, titles: Map<string, string> | null, names: Map<string, string> | null) => string;
  byMoved: (a: TaskRow, b: TaskRow) => number;
  newestFirst: (a: DecisionRow, b: DecisionRow) => number;
  recordIdsNamedBy: (taskIds: string[], max: number) => string[];
};

const LEAD = "agent:main:lead";
const WORKER = "agent:designer:worker-1";
const BRAND = "brand-4c2f9a1b0000";
const OPS = "ops-abcdef012345";
const NOW = Date.parse("2026-11-25T12:00:00Z");
const MIN = 60_000;
/** Anything that reads as an id: a record's, or a division's. */
const AN_ID = /\b[TD]-[0-9a-f]{6,}\b|[0-9a-f]{12}/;

const session = (key: string, extra: Record<string, unknown>) => ({ key, parentKey: null, title: null, label: null, description: null, firstLine: null, agentId: key.split(":")[1], role: null, state: "idle", halted: false, divisionId: null, ...extra });
const TREE = {
  rootKey: LEAD,
  divisions: [
    { id: BRAND, name: "Brand", leadKey: WORKER, managerKeys: [WORKER] },
    { id: OPS, name: "Operations", leadKey: null, managerKeys: [] },
  ],
  sessions: [session(LEAD, { title: "Lead chat" }), session(WORKER, { parentKey: LEAD, label: "designer", divisionId: BRAND })],
};

const entry = (id: number, minAgo: number, sessionKey: string, status: string, note: string, extra: Record<string, unknown> = {}) => ({
  id,
  at: NOW - minAgo * MIN,
  who: sessionKey === LEAD ? "Lead chat" : "designer",
  sessionKey,
  status,
  taskId: null,
  note,
  divisions: sessionKey === WORKER ? [BRAND] : [],
  runtime: false,
  ...extra,
});

/**
 * Where these tests' statuses put a task, as the feed stamps it (the runtime's rule is `records/task-sections.ts`,
 * tested there): a fixture's stand-in, not the rule.
 */
const SECTION_OF: Record<string, string> = { open: "open", active: "open", "in progress": "open", waiting: "waiting", blocked: "blocked", done: "done" };

/** An item as `arc.records.list` answers it, a task with the feed's section. */
const item = (id: string, title: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind: id.startsWith("T-") ? "task" : "decision",
  title,
  status,
  ...(id.startsWith("T-") ? { section: SECTION_OF[status.toLowerCase()] ?? "open" } : {}),
  owner: null,
  division: BRAND,
  date: "2026-11-21",
  summary: "",
  file: `${BRAND}/tasks/${id}.md`,
  url: `https://github.com/acme/records/blob/HEAD/${BRAND}/tasks/${id}.md`,
  ...extra,
});
const ok = (items: unknown[], truncated = false) => ({ ok: true, payload: { ok: true, items, truncated } });
const refused = (code: string) => ({ ok: true, payload: { ok: false, code, message: "The runtime's own words." } });

let records: RecordsModel;
beforeAll(() => {
  runArcLiveScripts(["dom.js", "model.js", "records-model.js"]);
  records = (window as unknown as { ArcLiveRecordsModel: RecordsModel }).ArcLiveRecordsModel;
});

const filed = (items: unknown[], kind = "task") => records.answerOf(ok(items), kind).items as Filed[];
const rowsOf = (items: unknown[], entries: unknown[] = []) => records.taskRows(TREE, entries, filed(items));
const byTitle = (rows: Array<{ title: string }>, title: string) => rows.find((row) => row.title === title) as TaskRow;

describe("an answer of arc.records.list", () => {
  it("reads each record of its kind once, its fields as text, its status case-folded", () => {
    const got = records.answerOf(
      ok([
        item("T-aaaa111111", "Write the copy", "In Progress", { owner: "copywriter", waitsOn: "T-bbbb222222" }),
        item("T-aaaa111111", "A second copy of the same id", "done"),
        item("D-2222bbbb", "A decision in a list of tasks", "decided"),
        { id: "T-not-an-id", title: "No record", status: "open" },
        { id: 7, title: "No id" },
        null,
      ]),
      "task",
    );
    expect(got.phase).toBe("ok");
    expect(got.truncated).toBe(false);
    expect(got.items?.map((r) => [r.id, r.title, r.status, r.owner])).toEqual([["T-aaaa111111", "Write the copy", "in progress", "copywriter"]]);
  });

  it("accepts date-prefixed task ids alongside hex task ids, while still dropping non-ids", () => {
    const got = records.answerOf(
      ok([
        item("T-1201-confirm-places-test-mock-missing-store-export", "Fix confirm-places mock", "open"),
        item("T-261201-same-day-task", "Same-day task", "active"),
        { id: "T-not-an-id", title: "No record", status: "open" },
      ]),
      "task",
    );
    expect(got.phase).toBe("ok");
    expect(got.items?.map((r) => [r.id, r.title])).toEqual([
      ["T-1201-confirm-places-test-mock-missing-store-export", "Fix confirm-places mock"],
      ["T-261201-same-day-task", "Same-day task"],
    ]);
  });

  it("takes what a record replaces and what replaced it as lists of up to ten ids, and nothing else as one", () => {
    const many = Array.from({ length: 12 }, (_, i) => `D-${String(i).padStart(8, "a")}`);
    const [one, two, three] = filed(
      [
        item("D-1111aaaa", "The wordmark", "decided", { replaces: ["D-2222bbbb", "D-3333cccc", "D-2222bbbb", "not an id", 4], replacedBy: [] }),
        item("D-4444dddd", "Many", "decided", { replaces: many }),
        item("D-5555eeee", "As text", "decided", { replaces: "D-2222bbbb", replacedBy: "D-1111aaaa" }),
      ],
      "decision",
    );
    expect([one.replaces, one.replacedBy]).toEqual([["D-2222bbbb", "D-3333cccc"], []]);
    expect(two.replaces).toEqual(many.slice(0, 10));
    expect([three.replaces, three.replacedBy]).toEqual([[], []]);
  });

  it("says more are filed than shown when the answer is cut short, a file left out included", () => {
    expect(records.noteOf(records.answerOf(ok([], true), "task"), "task")).toBe("Some filed tasks are not shown here.");
    expect(records.noteOf(records.answerOf(ok([]), "decision"), "decision")).toBe("");
    expect(records.noteOf({ phase: "reading" }, "decision")).toBe("Reading the filed decisions…");
  });

  it.each([
    ["no_record_repo", "This project has no record repo connected, so its filed tasks are not shown."],
    ["search_incomplete", "Arc could not find the record repo in this project's workspaces, so its filed tasks are not shown."],
    ["protected_path", "The record repo is in a protected folder, so its filed tasks are not shown."],
    ["unknown_session", "This chat is not known here, so its arc's filed tasks are not shown."],
    ["a_new_code", "The filed tasks could not be read."],
  ])("says in words why the filed records are not shown when the method refuses with %s", (code, words) => {
    const state = records.answerOf(refused(code), "task");
    expect(state).toEqual({ phase: "refused", code });
    expect(records.noteOf(state, "task")).toBe(words);
  });

  it("says a search that stopped short could not find the record repo, never that there is none", () => {
    const words = records.noteOf(records.answerOf(refused("search_incomplete"), "decision"), "decision");
    expect(words).toContain("could not find the record repo");
    expect(words).not.toMatch(/no record repo|no repo/i);
  });

  it("reads a note as a decision when it begins Decided, Decision, Ruling or Ruled, or quotes Frank by the time and says so", () => {
    const yes = ["Decided: ship it.", "Decision on the logo: the wordmark.", "Ruling: tab by tab.", "ruled that it waits", "Frank 14:21: approved, ship it.", "Frank 9:05 (direct): decided to wait."];
    const no = ["We decided nothing yet.", "Frank 11:26 (direct): check the workers.", "Frank said yes.", ""];
    for (const note of yes) expect([note, records.isDecisionNote(note)]).toEqual([note, true]);
    for (const note of no) expect([note, records.isDecisionNote(note)]).toEqual([note, false]);
  });

  it("takes an error answer, as a gateway that does not know the method gives, as a records feed not live yet", () => {
    const unknown = records.answerOf({ ok: false, error: { code: "INVALID_REQUEST", message: "unknown method: arc.records.list" } }, "task");
    expect(unknown).toEqual({ phase: "unavailable", code: "INVALID_REQUEST" });
    expect(records.noteOf(unknown, "task")).toBe("From the journal for now: full records once the records feed is live.");
    const down = records.answerOf({ ok: false, error: { code: "UNAVAILABLE", message: "The record repository could not be read." } }, "decision");
    expect(records.noteOf(down, "decision")).toBe("The decisions couldn't be read just now.");
    const timedOut = records.answerOf({ ok: false, error: { code: "timeout", message: "Request arc.records.list timed out" } }, "decision");
    expect(records.noteOf(timedOut, "decision")).toBe("The decisions couldn't be read just now.");
    const lost = records.answerOf({ ok: false, error: { code: "connection_lost", message: "Connection closed" } }, "task");
    expect(records.noteOf(lost, "task")).toBe("The tasks couldn't be read just now.");
    expect(records.noteOf({ phase: "reading", slow: true }, "decision")).toBe("Still reading the decisions. This can take a minute or two.");
    expect(records.noteOf({ phase: "reading", slow: true }, "task")).toBe("Still reading the tasks. This can take a minute or two.");
    // An answer that holds no list is a read that failed, never an empty one.
    expect(records.answerOf({ ok: true, payload: { ok: true } }, "task").phase).toBe("unavailable");
    expect(records.answerOf(undefined, "task").phase).toBe("unavailable");
  });
});

describe("the tasks", () => {
  const JOURNAL = [
    entry(9, 4, WORKER, "waiting", "Which logo should the page use?", { taskId: "T-bbbb222222-logo", headline: "Which logo for the page" }),
    entry(8, 6, WORKER, "active", "Drawing the two logos.", { taskId: "T-bbbb222222-logo", currentStatus: "waiting" }),
    entry(7, 7, WORKER, "active", "Another task whose id runs on.", { taskId: "T-bbbb2222229" }),
    entry(6, 9, LEAD, "active", "The run started.", { taskId: "run-1", runtime: true }),
    entry(5, 30, LEAD, "completed", "Hosting is set up. DNS points at it.", { taskId: "hosting" }),
  ];

  it("merges each filed task with the latest journal entry that names it, by its id or its id with a part after it", () => {
    const rows = rowsOf([item("T-bbbb222222", "Pick the logo", "active", { owner: "designer" })], JOURNAL);
    const logo = byTitle(rows, "Pick the logo");
    expect([logo.section, logo.status, logo.filed, logo.tone]).toEqual(["waiting", "waiting", "active", "wait"]);
    expect([logo.holder?.name, logo.holder?.sessionKey, logo.chat, logo.movedAt]).toEqual(["designer", WORKER, WORKER, NOW - 4 * MIN]);
    expect(logo.taskIds).toEqual(["T-bbbb222222", "T-bbbb222222-logo"]);
    expect(logo.said).toBe("Which logo should the page use?");
    expect(logo.fromJournal).toBe(false);
    // An id that runs on in hex digits is another record's, and the runtime's own rows name no task.
    expect(rows.map((row) => [row.title, row.fromJournal])).toEqual([
      ["Pick the logo", false],
      ["Another task whose id runs on.", true],
      ["Hosting is set up.", true],
    ]);
  });

  it("lists a task only the journal names from the journal, by its headline or first sentence, with its division", () => {
    const hosting = byTitle(rowsOf([], JOURNAL), "Hosting is set up.");
    expect([hosting.section, hosting.status, hosting.holder?.name, hosting.division, hosting.taskName]).toEqual(["done", "finished", "Lead chat", "", "hosting"]);
    const logo = byTitle(rowsOf([], JOURNAL), "Which logo for the page");
    expect([logo.section, logo.division, logo.taskName]).toEqual(["waiting", "Brand", ""]);
  });

  it("puts a filed task the journal has not spoken of where the feed's section says, its status shown as filed", () => {
    // The rule is the runtime's (`records/task-sections.ts`, A-1126-23): the page reads the stamp, Open without one.
    const filedAs: Array<[string, string]> = [["Done", "done"], ["in progress", "open"], ["On Hold", "waiting"], ["blocked", "blocked"], ["Merged, day 2", "done"], ["planned", "open"], ["", "open"], ["stopped (closed 26 Nov 2026 by the Arc lead: its division's office was retired on 24 Nov; reopen by filing anew)", "done"]];
    const rows = rowsOf(filedAs.map(([status, section], i) => item(`T-${String(i).padStart(10, "c")}`, `Task ${i}`, status, { section })));
    expect(rows.map((row) => [row.section, row.status])).toEqual([
      ["done", "done"],
      ["open", "in progress"],
      ["waiting", "on hold"],
      ["blocked", "blocked"],
      ["done", "merged, day 2"],
      ["open", "planned"],
      ["open", "open"],
      ["done", "stopped (closed 26 nov 2026 by the arc lead: its division's office was retired on 24 nov; reopen by filing anew)"],
    ]);
  });

  it("takes a section the feed does not know, or none, as Open, and never Running", () => {
    const rows = rowsOf([item("T-dcba000001", "Says running", "active", { section: "running" }), item("T-dcba000002", "No stamp", "waiting", { section: undefined })]);
    expect(rows.map((row) => [row.title, row.section])).toEqual([
      ["Says running", "open"],
      ["No stamp", "open"],
    ]);
  });

  it("names the record ids the journal's task ids could be, for the feed", () => {
    expect(records.recordIdsNamedBy(["T-6147ada791e4-lint", "T-bbbb22222", "sketch", "T-6147ada791e4", "T-aaaa111111x", "D-1126-a-whole-name", "T-1201-confirm-places-mock"], 10)).toEqual(["T-6147ada791e4", "T-bbbb22222", "T-aaaa111111", "D-1126-a-whole-name", "T-1201-confirm-places-mock"]);
    expect(records.recordIdsNamedBy(Array.from({ length: 20 }, (_, i) => `T-${String(i).padStart(10, "a")}`), 5)).toHaveLength(5);
    // Dotted task ids are rejected by the runtime records handler (RECORD_ID_PARAM), so client queries drop them
    // rather than failing the whole batch, while keeping valid ids and valid hex prefixes.
    expect(records.recordIdsNamedBy(["T-0101-site.fix", "T-0101-good-id", "T-6147ada791e4.part1", "D-1125-plan.md"], 10)).toEqual(["T-0101-good-id", "T-6147ada791e4"]);
  });

  it("never puts a filed task in Running by its own status: active, in progress and the rest are Open, in Open's tone", () => {
    // Frank, 26 Nov 2026: "Active = open but idle". 96 files left at active by retired offices counted as running.
    const statuses = ["active", "Active", "in progress", "in review", "running", "working", "started", "active (PR #201 pending)"];
    const rows = rowsOf(statuses.map((status, i) => item(`T-${String(i).padStart(10, "e")}`, `Filed ${i}`, status)));
    expect(rows.map((row) => row.section)).toEqual(statuses.map(() => "open"));
    const openTone = rowsOf([item("T-ffffffffff", "Plain", "open")])[0].tone;
    expect(rows.map((row) => row.tone)).toEqual(statuses.map(() => openTone));
  });

  it("puts a filed task in Running only while the journal's latest entry for it says active", () => {
    const filed = [item("T-aaaa999999", "Worked on", "active"), item("T-bbbb999999", "Finished since", "active")];
    const journal = [entry(1, 2, WORKER, "active", "On it.", { taskId: "T-aaaa999999" }), entry(2, 3, WORKER, "completed", "Done.", { taskId: "T-bbbb999999" })];
    const rows = rowsOf(filed, journal);
    expect([byTitle(rows, "Worked on").section, byTitle(rows, "Worked on").tone]).toEqual(["running", "running"]);
    expect(byTitle(rows, "Finished since").section).toBe("done");
  });

  it("puts a task in Running only while the chat at work on it is alive: halted, killed or gone, it is Open", () => {
    const GONE = "agent:designer:worker-gone";
    const tree = (worker: Record<string, unknown>, truncated = false) => ({ ...TREE, truncated, sessions: [TREE.sessions[0], session(WORKER, { parentKey: LEAD, label: "designer", divisionId: BRAND, ...worker })] });
    const journal = [entry(1, 2, WORKER, "active", "Drawing.", { taskId: "draw" }), entry(2, 3, GONE, "active", "Sketching.", { taskId: "sketch" }), entry(3, 4, LEAD, "waiting", "Which one?", { taskId: "ask" })];
    const sections = (t: unknown) => Object.fromEntries(records.taskRows(t, journal, []).map((row) => [row.taskName || row.taskIds[0], [row.section, row.status]]));
    // Between turns ("done") a chat is still at work on its task; a chat missing from a whole tree has ended.
    expect(sections(tree({ state: "done" }))).toEqual({ draw: ["running", "working"], sketch: ["open", "its chat ended"], ask: ["waiting", "waiting"] });
    expect(sections(tree({ state: "running", halted: true })).draw).toEqual(["open", "its chat ended"]);
    expect(sections(tree({ state: "killed" })).draw).toEqual(["open", "its chat ended"]);
    // A tree read cut short may have left the chat out: it is not taken for ended.
    expect(sections(tree({ state: "running" }, true)).sketch).toEqual(["running", "working"]);
  });

  it("makes no task of an entry that names none: an active, waiting or blocked entry with no task id is no row", () => {
    // On mai, 26 Nov 2026, 25 entries in the arc's tree said active with no task id: none may count on Tasks.
    const journal = ["active", "waiting", "blocked", "failed"].flatMap((status, i) => [
      entry(10 + i, i + 1, WORKER, status, `No task ${status}.`),
      entry(20 + i, i + 1, WORKER, status, `Empty task ${status}.`, { taskId: "" }),
      entry(30 + i, i + 1, WORKER, status, `Not a string ${status}.`, { taskId: 7 }),
    ]);
    expect(records.taskRows(TREE, journal, [])).toEqual([]);
    // And beside a filed task, they move nothing.
    const filed = rowsOf([item("T-cccc777777", "Filed and quiet", "open")], journal);
    expect(filed.map((row) => [row.title, row.section, row.holder])).toEqual([["Filed and quiet", "open", null]]);
  });

  it("tones Open filled amber and Waiting a hollow amber ring, so the two never look alike (Frank, 26 Nov 2026)", () => {
    const rows = rowsOf([item("T-abab111111", "Filed and idle", "active")], [entry(1, 2, WORKER, "waiting", "Which one?", { taskId: "ask" }), entry(2, 3, WORKER, "active", "On it.", { taskId: "work" }), entry(3, 4, WORKER, "completed", "Done.", { taskId: "done" }), entry(4, 5, WORKER, "blocked", "Stuck.", { taskId: "stuck" })]);
    const tone = (section: string) => rows.find((row) => row.section === section)?.tone;
    expect(["open", "waiting", "running", "done", "blocked"].map(tone)).toEqual(["warn", "wait", "running", "done", "bad"]);
  });

  it("orders a section by the one that moved last, then the one raised last", () => {
    const rows = rowsOf(
      [item("T-aaaa111111", "Raised first", "open", { date: "2026-11-01" }), item("T-aaaa222222", "Raised last", "open", { date: "2026-11-20" }), item("T-aaaa333333", "Moved", "open", { date: "2026-10-01" })],
      [entry(1, 3, LEAD, "waiting", "Moved.", { taskId: "T-aaaa333333" })],
    );
    expect(rows.sort(records.byMoved).map((row) => row.title)).toEqual(["Moved", "Raised last", "Raised first"]);
  });

  it("names nothing by an id: a record by its title or its summary, a division by its name, an id in words by its title", () => {
    const rows = rowsOf([
      item("T-aaaa111111", "Write the launch page copy", "open", { owner: `${OPS} manager`, waitsOn: "T-dddd444444 and T-9999999999", blockedBy: `${BRAND} review` }),
      item("T-dddd444444", "T-dddd444444", "done", { summary: "Audit the old brand before the launch. Then file it.", division: "arc-ui-1a2b3c4d5e6f" }),
      item("T-eeee555555", "Follow up T-aaaa111111", "open"),
      item("T-abcdef1234", "T-abcdef1234", "open", { summary: "" }),
      item("T-ffff666666", "Ship it", "open", { owner: "designer", division: OPS }),
    ]);
    const copy = byTitle(rows, "Write the launch page copy");
    expect([copy.owner?.name, copy.waitsOn, copy.blockedBy]).toEqual(["Operations manager", "“Audit the old brand before the launch.” and another task", "Brand review"]);
    const audit = rows[1];
    expect([audit.title, audit.division]).toEqual(["Audit the old brand before the launch.", "Arc ui"]);
    expect(rows[2].title).toBe("Follow up “Write the launch page copy”");
    expect(rows[3].title).toBe("Untitled task");
    // An owner the tree knows by that name is that chat, for its face and its way in.
    const ship = byTitle(rows, "Ship it");
    expect([ship.owner, ship.division, ship.chat]).toEqual([{ name: "designer", sessionKey: WORKER, agentId: "designer" }, "Operations", WORKER]);
    for (const row of rows) expect([row.title, row.division, row.owner?.name, row.summary, row.waitsOn, row.blockedBy].join(" ")).not.toMatch(AN_ID);
  });
});

describe("the decisions", () => {
  const DECISIONS = [
    item("D-2222bbbb", "The monogram is the logo", "superseded", { owner: "designer", date: "2026-11-20", replacedBy: ["D-1111aaaa"] }),
    item("D-1111aaaa", "The wordmark is the logo", "decided", { owner: "Frank", date: "2026-11-24", summary: "It reads small; D-2222bbbb did not.", replaces: ["D-2222bbbb"] }),
    // Open as the feed stamps it (the rule is the runtime's, `records/open-decisions.ts`).
    item("D-3333cccc", "Which host", "Open", { date: "2026-11-23", division: OPS, open: true }),
    item("D-4444dddd", "Ship on Fridays", "decided", { date: "" }),
    item("D-5555eeee", "Old rule", "decided", { date: "2026-11-01", replacedBy: ["D-4444dddd"] }),
  ];
  const JOURNAL = [entry(3, 5, LEAD, "completed", "Filed D-1111aaaa: the wordmark is the logo."), entry(2, 9, WORKER, "active", "D-1111aaaab is another id.")];

  it("takes open or settled from the feed's stamp alone, whatever the status says", () => {
    const rows = records.decisionRows(TREE, [], filed([item("D-7777aaaa", "Says open, stamped settled", "open", { date: "2026-11-20", open: false }), item("D-8888bbbb", "Says decided, stamped open", "decided", { date: "2026-11-21", open: true }), item("D-9999cccc", "No stamp", "proposed", { date: "2026-11-22" })], "decision"));
    expect(rows.map((row) => [row.title, row.group])).toEqual([
      ["Says open, stamped settled", "settled"],
      ["Says decided, stamped open", "open"],
      ["No stamp", "settled"],
    ]);
  });

  it("puts each decision as settled or not decided yet, replaced when another took its place, with its replaces as lists", () => {
    const rows = records.decisionRows(TREE, JOURNAL, filed(DECISIONS, "decision"));
    expect(rows.map((row) => [row.title, row.group, row.tone, row.replaced])).toEqual([
      ["The monogram is the logo", "settled", "off", true],
      ["The wordmark is the logo", "settled", "done", false],
      ["Which host", "open", "warn", false],
      ["Ship on Fridays", "settled", "done", false],
      ["Old rule", "settled", "off", true],
    ]);
    const wordmark = rows[1];
    expect([wordmark.replaces, wordmark.replacedBy, wordmark.owner?.name, wordmark.division]).toEqual([["D-2222bbbb"], [], "Frank", "Brand"]);
    expect(wordmark.summary).toBe("It reads small; “The monogram is the logo” did not.");
    expect(rows[2].division).toBe("Operations");
  });

  it("opens a decision's chat where the journal names it, else its owner's chat, else none", () => {
    const rows = records.decisionRows(TREE, JOURNAL, filed(DECISIONS, "decision"));
    expect(rows.map((row) => row.chat)).toEqual([WORKER, LEAD, null, null, null]);
  });

  it("orders them newest first, one with no date after every dated one", () => {
    const rows = records.decisionRows(TREE, [], filed(DECISIONS, "decision"));
    expect(rows.sort(records.newestFirst).map((row) => row.title)).toEqual(["The wordmark is the logo", "Which host", "The monogram is the logo", "Old rule", "Ship on Fridays"]);
  });
});

// A-1125-60 (25 Nov 2026, mai): a decision written in prose is filed under its whole name, and the method answers that
// name as its id (`D-1125-arc-skills-plan-approved`, `runtime/src/arc-live/records/parse.ts`). The page kept only hex
// ids, so with the newest 50 read, all 21 of the day's decisions were dropped and the journal's showed alone.
describe("decisions filed under their whole name", () => {
  // Real ids from mai's record repo.
  const TODAY = [
    ["D-1125-arc-skills-plan-approved", "The arc-skills plan for Live arc is approved"],
    ["D-1125-ask-before-franks-brave", "Agents ask Frank before using his own Brave browser"],
    ["D-1125-decisions-live-in-files", "Decisions live in the arc's decision files; the journal is the live log"],
    ["D-1125-beta-round", "The Arc stable round closes, and a Beta round opens"],
  ];
  const day = { date: "2026-11-25", file: `${BRAND}/decisions/x.md` };

  it("are read with their whole name as their id, beside hex ids", () => {
    const got = filed(
      [...TODAY.map(([id, title]) => item(id, title, "decided", day)), item("D-167ee89880cc", "The blur rule is retired", "decided", day)],
      "decision",
    );
    expect(got.map((r) => r.id)).toEqual([...TODAY.map(([id]) => id), "D-167ee89880cc"]);
  });

  it("leaves non-date prose tasks out, and rejects a space, a slash, a hidden slug or past 255 characters", () => {
    expect(filed([item("T-not-a-task", "No", "open")], "task")).toEqual([]);
    // At most 252: the file name's 255 bytes less `.md`, as the runtime reads it.
    expect(filed([item(`D-${"a".repeat(250)}`, "Longest", "decided", day)], "decision")).toHaveLength(1);
    expect(filed([item(`T-1201-${"a".repeat(245)}`, "Longest task", "open")], "task")).toHaveLength(1);
    for (const id of ["D-1125 two words", "D-1125/../x", `D-${"a".repeat(251)}`, "D-", "D-.hidden"]) {
      expect(filed([item(id, "No", "decided", day)], "decision"), id).toEqual([]);
    }
    for (const id of ["T-1201 two words", "T-1201/../x", `T-1201-${"a".repeat(246)}`, "T-1201-", "T-1201-.hidden", "T-1201"]) {
      expect(filed([item(id, "No", "open")], "task"), id).toEqual([]);
    }
  });

  it("link from Replaces by their whole name", () => {
    const [one] = filed([item("D-1125-beta-round", "Beta", "decided", { replaces: ["D-1125-arc-skills-plan-approved", "D-004d51d6b7c2"] })], "decision");
    expect(one.replaces).toEqual(["D-1125-arc-skills-plan-approved", "D-004d51d6b7c2"]);
  });

  it("lead the journal's decisions of the same day, then title order; an older day comes after both", () => {
    const journal = [
      entry(1, 30, LEAD, "completed", "Decided: Agents ask before using Frank's browser"),
      entry(2, 20, LEAD, "completed", "Decided: All tests happen in the Testing project"),
    ];
    const rows = records
      .decisionRows(
        TREE,
        journal,
        filed(
          [
            ...TODAY.map(([id, title]) => item(id, title, "decided", day)),
            item("D-0000aaaa1111", "An older one", "decided", { date: "2026-11-24" }),
          ],
          "decision",
        ),
        // The model's order over a mix; the page itself shows no journal row while the feed is live (A-1125-64).
        false,
      )
      .slice()
      .sort(records.newestFirst);
    expect(rows.map((row) => [row.title, (row as { fromJournal?: boolean }).fromJournal === true])).toEqual([
      ["Agents ask Frank before using his own Brave browser", false],
      ["Decisions live in the arc's decision files; the journal is the live log", false],
      ["The Arc stable round closes, and a Beta round opens", false],
      ["The arc-skills plan for Live arc is approved", false],
      ["Agents ask before using Frank's browser", true],
      ["All tests happen in the Testing project", true],
      ["An older one", false],
    ]);
  });

  it("are named by their title in words, and a word that only starts like one is left as written", () => {
    const titles = new Map([["D-1125-beta-round", "Beta"], ["D-004d51d6b7c2", "Records are local"]]);
    expect(records.readable("Replaces D-1125-beta-round, and D-004d51d6b7c2-slug.", titles, null)).toBe("Replaces “Beta”, and “Records are local”-slug.");
    expect(records.readable("On D-Day, T-shirts; D-cb093dd594ac too.", titles, null)).toBe("On D-Day, T-shirts; another decision too.");
  });

  it("stay linear on a worst-case line: 20 runs of each in under 200 ms", () => {
    const time = (run: () => unknown) => {
      const start = performance.now();
      for (let i = 0; i < 20; i += 1) run();
      return performance.now() - start;
    };
    const N = 20_000;
    expect(time(() => records.answerOf(ok([item(`D-${"a".repeat(N)}`, "x", "decided"), item(`D-${"0".repeat(N)}!`, "x", "decided")]), "decision"))).toBeLessThan(200);
    expect(time(() => records.readable("D-".repeat(N / 2), new Map(), null))).toBeLessThan(200);
    expect(time(() => records.readable(`D-${"a".repeat(250)} `.repeat(N / 252), new Map(), null))).toBeLessThan(200);
    expect(time(() => records.readable(`D-${"0".repeat(64)}`.repeat(N / 66), new Map(), null))).toBeLessThan(200);
  });
});

// The Arc lead, 25 Nov 2026: a file has a date only, so the day's filed decisions sorted by title. Most say when in
// their "Decided by" line: the first time there orders them, newest first; one with none comes after the timed ones.
describe("the day's filed decisions, by the time their Decided by line gives", () => {
  // Every decision filed on 25 Nov 2026 in mai's record repo, with its "Decided by" line as the method answers it.
  const REAL: Array<[string, string]> = [
    ["D-1125-arc-skills-plan-approved", "Frank (15:39)"],
    ["D-1125-ask-before-franks-brave", "Frank (15:41)"],
    ["D-1125-beta-round", "Frank (15:42)"],
    ["D-1125-decisions-live-in-files", "Frank (15:16 and 15:31, through Mai)"],
    ["D-1125-gemini-test-on-wsl", "Frank (15:40, 15:49)"],
    ["D-1125-human-time", "Frank (14:21)"],
    ["D-1125-job-origin-one-hop", "the Arc lead (13:16 Malta), applying Frank's rule"],
    ["D-1125-live-arc-chats-rows", "Frank (15:05 to 15:10)"],
    ["D-1125-merge-during-github-outage", "Frank (17:16, through Mai)"],
    ["D-1125-now-keeps-what-waits", "Frank (15:35)"],
    ["D-1125-one-app-menu", "Frank (14:57, 15:00-15:01)"],
    ["D-1125-open-source-shape", 'Frank (15:41, from Live arc\'s Now: "Agree with all three")'],
    ["D-1125-org-chart-recent-per-division", "Frank (14:23)"],
    ["D-1125-restart-safeguard-release", "Frank (15:14, answered from Live arc's Now page; 17:12)"],
    ["D-1125-skill-changes-plan-first", "Frank (15:16; 15:35)"],
    ["D-1125-status-page-retired", "Frank (15:37)"],
    ["D-1125-telemetry-off", "Frank (14:27 to 14:46)"],
    ["D-1125-tests-in-testing-project", "Frank (15:54)"],
    ["D-1125-windows-powershell-skill", "Frank (14:21; reviewed 15:18)"],
    ["D-167ee89880cc", "Frank, relayed by the Arc lead"],
    ["D-1a357ebe0c41", "Frank, relayed by the Arc lead"],
  ];

  /** A title from the file's slug, since a title that is an id is shown as no title; the two hex-named ones are their own. */
  const titleOf = (id: string) =>
    ({ "D-167ee89880cc": "The blur rule is retired", "D-1a357ebe0c41": "UI principles for any UI we make" })[id] ??
    id.replace(/^D-1125-/, "").replaceAll("-", " ");

  it("come newest first by that time, those with none after them, and the journal's of the day after all of them", () => {
    // Titled so that title order is the reverse of time order: only the time can put the late one first.
    const journal = [
      entry(1, 300, LEAD, "completed", "Decided: An early journal decision"),
      entry(2, 10, LEAD, "completed", "Decided: A late journal decision"),
    ];
    const rows = records
      .decisionRows(
        TREE,
        journal,
        filed(
          REAL.map(([id, owner]) => item(id, titleOf(id), "decided", { owner, date: "2026-11-25", file: `${BRAND}/decisions/${id}.md` })),
          "decision",
        ),
        // The model's order over a mix; the page itself shows no journal row while the feed is live (A-1125-64).
        false,
      )
      .slice()
      .sort(records.newestFirst);
    expect(rows.map((row) => row.title)).toEqual([
      "merge during github outage", // 17:16
      "tests in testing project", // 15:54
      "beta round", // 15:42
      "ask before franks brave", // 15:41, then by title
      "open source shape", // 15:41
      "gemini test on wsl", // 15:40
      "arc skills plan approved", // 15:39
      "status page retired", // 15:37
      "now keeps what waits", // 15:35
      "decisions live in files", // 15:16
      "skill changes plan first", // 15:16
      "restart safeguard release", // 15:14
      "live arc chats rows", // 15:05
      "one app menu", // 14:57
      "telemetry off", // 14:27
      "org chart recent per division", // 14:23
      "human time", // 14:21
      "windows powershell skill", // 14:21
      "job origin one hop", // 13:16
      "The blur rule is retired", // no time
      "UI principles for any UI we make", // no time
      "A late journal decision", // the journal's of the day, by title as before
      "An early journal decision",
    ]);
  });

  it("reads no time from a number that is not one, and stays linear on a worst line", () => {
    const one = (owner: string) =>
      records
        .decisionRows(TREE, [], filed([item("D-1125-x", "x", "decided", { owner, date: "2026-11-25" })], "decision"), true)
        .map((row) => (row as unknown as { minute: number }).minute)[0];
    expect(one("Frank (24:10, 9:75, 123:45)")).toBe(-1);
    expect(one("Frank at 9:05")).toBe(545);
    expect(one("Frank (1:23:45)")).toBe(83);
    const start = performance.now();
    for (let i = 0; i < 20; i += 1) {
      one("9".repeat(50_000));
      one("1:".repeat(25_000));
    }
    expect(performance.now() - start).toBeLessThan(200);
  });
});

// A-1125-64 (Ops' live check, 25 Nov 2026): with the records feed live, the journal's decisions showed beside their
// filed ones under other words. Frank, 15:31: the files are the decisions, the journal is the log.
describe("the journal's decisions while the records feed is live", () => {
  const journal = [
    entry(1, 30, LEAD, "completed", "Decided: Agents ask before using Frank's browser"),
    entry(2, 20, LEAD, "completed", "Ruling: a decision no file holds yet"),
  ];
  // Read in each test: the model is loaded in `beforeAll`, after the describe blocks are collected.
  const one = () => filed([item("D-1125-ask-before-franks-brave", "Agents ask Frank before using his own Brave browser", "decided", { date: "2026-11-25" })], "decision");

  it("are not shown at all: only the filed decisions are", () => {
    const rows = records.decisionRows(TREE, journal, one(), true);
    expect(rows.map((row) => row.title)).toEqual(["Agents ask Frank before using his own Brave browser"]);
  });

  it("stand in while the feed is not live", () => {
    expect(records.decisionRows(TREE, journal, [], false).map((row) => row.title)).toEqual([
      "Agents ask before using Frank's browser",
      "A decision no file holds yet",
    ]);
  });
});

// The Arc lead, 25 Nov 2026: "Some filed decisions are not shown here." showed above Settled whenever the page held only
// its first page, and read as an error. With the method's total (#327), paging is the page's own "more"; the line stays
// for files the walk left out.
describe("the line that says some filed records are not shown", () => {
  const answer = (items: unknown[], truncated: boolean, total?: number) => ({
    ok: true,
    payload: { ok: true, items, truncated, ...(total === undefined ? {} : { total }) },
  });
  const two = [item("D-1111aaaa", "One", "decided"), item("D-2222bbbb", "Two", "decided")];
  const noteFor = (res: unknown) => records.noteOf(records.answerOf(res, "decision"), "decision");

  it("is not shown for a first page of many: more pages follow, and the page's own more says so", () => {
    expect(noteFor(answer(two, true, 3070))).toBe("");
    // Still truncated, for the page's own paging.
    expect(records.answerOf(answer(two, true, 3070), "decision").truncated).toBe(true);
  });

  it("is shown when the answer holds every match and is still truncated: the walk left files out", () => {
    expect(noteFor(answer(two, true, 2))).toBe("Some filed decisions are not shown here.");
  });

  it("is not shown for a whole answer, and is shown as before by a gateway that answers no total", () => {
    expect(noteFor(answer(two, false, 2))).toBe("");
    expect(noteFor(answer(two, true))).toBe("Some filed decisions are not shown here.");
  });
});

describe("records-read reader and journalReader", () => {
  type ReaderHandle = {
    forArc: (rootKey: string) => void;
    read: (force?: boolean) => void;
    more: () => boolean;
    reset: () => void;
    state: () => State & { entries?: unknown[] };
  };
  type RecordsReadApi = {
    reader: (ctx: { gw: () => { request: (m: string, p: Record<string, unknown>) => Promise<unknown> }; chat: () => string }, kind: string, isShown: () => boolean, onRead: () => void, opts?: { page?: number; params?: () => Record<string, unknown> }) => ReaderHandle;
    journalReader: (ctx: { gw: () => { request: (m: string, p: Record<string, unknown>) => Promise<unknown> }; chat: () => string }, isShown: () => boolean, onRead: () => void) => ReaderHandle;
    SLOW_MS: number;
    REREAD_MS: number;
    WAIT_MAX_MS: number;
  };

  let readApi: RecordsReadApi;
  beforeAll(() => {
    runArcLiveScripts(["reads.js", "records-read.js"]);
    readApi = (window as unknown as { ArcLiveRecordsRead: RecordsReadApi }).ArcLiveRecordsRead;
  });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const flush = async () => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve();
  };

  it("shows an answer in hand even when a forced read follows, clears again on arc change, and stops looping on failure", async () => {
    const queue: Array<(res: unknown) => void> = [];
    const gw = { request: vi.fn(() => new Promise((resolve) => queue.push(resolve))) };
    const onRead = vi.fn();
    const r = readApi.reader({ gw: () => gw, chat: () => LEAD }, "decision", () => true, onRead, { page: 24 });
    r.forArc(LEAD);
    r.read(true);
    expect(r.state()).toEqual({ phase: "reading", slow: false });

    // Forced read while in flight queues a follow-up, without discarding the answer in hand.
    r.read(true);
    vi.advanceTimersByTime(6_000);
    expect(r.state()).toEqual({ phase: "reading", slow: true });

    queue.shift()!(ok([item("D-1111aaaa", "Keep the wordmark", "decided")]));
    await flush();
    expect(r.state().phase).toBe("ok");
    expect(r.state().items?.map((d) => d.title)).toEqual(["Keep the wordmark"]);
    // Follow-up read started quietly without wiping the shown items.
    expect(gw.request).toHaveBeenCalledTimes(2);
    expect(r.state().phase).toBe("ok");

    // Switching arc clears `again` so the new arc's first answer is not discarded.
    r.read(true);
    r.forArc("agent:main:other");
    queue.shift()!(ok([item("D-2222bbbb", "Old arc item", "decided")]));
    await flush();
    expect(gw.request).toHaveBeenCalledTimes(3);
    queue.shift()!(ok([item("D-3333cccc", "New arc item", "decided")]));
    await flush();
    expect(gw.request).toHaveBeenCalledTimes(3);
    expect(r.state().items?.map((d) => d.title)).toEqual(["New arc item"]);

    // On a real failure with a queued forced read, does not immediately loop.
    r.forArc("agent:main:third");
    r.read(true);
    r.read(true);
    expect(gw.request).toHaveBeenCalledTimes(4);
    queue.shift()!({ ok: false, error: { code: "connection_lost", message: "Connection closed" } });
    await flush();
    expect(gw.request).toHaveBeenCalledTimes(4);
    expect(r.state().phase).toBe("unavailable");
  });

  it("keeps waiting on timeout until an answer arrives, shows refusals at once, stops after WAIT_MAX_MS, and stops when hidden", async () => {
    expect(readApi.WAIT_MAX_MS).toBe(300_000);
    const queue: Array<(res: unknown) => void> = [];
    const gw = { request: vi.fn(() => new Promise((resolve) => queue.push(resolve))) };
    let shown = true;
    const r = readApi.reader({ gw: () => gw, chat: () => LEAD }, "decision", () => shown, vi.fn(), { page: 24 });
    r.forArc(LEAD);
    r.read(true);
    expect(r.state()).toEqual({ phase: "reading", slow: false });
    vi.advanceTimersByTime(6_000);
    expect(r.state()).toEqual({ phase: "reading", slow: true });

    // First read times out at 30 s: keeps saying slow reading and asks again; second read answers and shows the list.
    vi.advanceTimersByTime(24_000);
    queue.shift()!({ ok: false, error: { code: "timeout", message: "Request arc.records.list timed out" } });
    await flush();
    expect(gw.request).toHaveBeenCalledTimes(2);
    expect(r.state()).toEqual({ phase: "reading", slow: true });
    queue.shift()!(ok([item("D-1111aaaa", "Arrived on retry", "decided")]));
    await flush();
    expect(r.state().phase).toBe("ok");
    expect(r.state().items?.map((d) => d.title)).toEqual(["Arrived on retry"]);

    // A refusal shows at once without retrying.
    r.forArc("agent:main:refused");
    r.read(true);
    expect(gw.request).toHaveBeenCalledTimes(3);
    queue.shift()!({ ok: true, payload: { ok: false, code: "no_record_repo", message: "none" } });
    await flush();
    expect(gw.request).toHaveBeenCalledTimes(3);
    expect(r.state()).toEqual({ phase: "refused", code: "no_record_repo" });

    // Repeated 30 s timeouts stop once WAIT_MAX_MS (5 minutes) is reached.
    r.forArc("agent:main:limit");
    r.read(true);
    for (let i = 1; i <= 10; i += 1) {
      vi.advanceTimersByTime(30_000);
      queue.shift()!({ ok: false, error: { code: "timeout", message: "Request arc.records.list timed out" } });
      await flush();
    }
    expect(gw.request).toHaveBeenCalledTimes(13);
    expect(r.state()).toEqual({ phase: "unavailable", code: "timeout" });

    // Leaving the page (isShown() false) stops retrying on timeout, resets to initial/held state with at=0, and read(false) asks again on return.
    r.forArc("agent:main:hidden");
    r.read(true);
    expect(gw.request).toHaveBeenCalledTimes(14);
    shown = false;
    vi.advanceTimersByTime(30_000);
    queue.shift()!({ ok: false, error: { code: "timeout", message: "Request arc.records.list timed out" } });
    await flush();
    expect(gw.request).toHaveBeenCalledTimes(14);
    expect(r.state()).toEqual({ phase: "none" });
    shown = true;
    r.read(false);
    expect(gw.request).toHaveBeenCalledTimes(15);
    expect(r.state()).toEqual({ phase: "reading", slow: false });
    queue.shift()!(ok([item("D-2222bbbb", "Kept while hidden", "decided")]));
    await flush();
    expect(r.state().phase).toBe("ok");

    // Re-read timeout while hidden keeps the held list (not "unavailable") and lets read(false) ask again within a minute.
    vi.advanceTimersByTime(60_000);
    r.read(false);
    expect(gw.request).toHaveBeenCalledTimes(16);
    shown = false;
    vi.advanceTimersByTime(30_000);
    queue.shift()!({ ok: false, error: { code: "timeout", message: "Request arc.records.list timed out" } });
    await flush();
    expect(gw.request).toHaveBeenCalledTimes(16);
    expect(r.state().phase).toBe("ok");
    expect(r.state().items?.map((d) => d.title)).toEqual(["Kept while hidden"]);
    shown = true;
    r.read(false);
    expect(gw.request).toHaveBeenCalledTimes(17);
    expect(r.state().phase).toBe("ok");
    expect(r.state().items?.map((d) => d.title)).toEqual(["Kept while hidden"]);
  });

  it("gives journalReader the same slow-read, answer-in-hand and no-timeout-loop behaviour", async () => {
    const queue: Array<(res: unknown) => void> = [];
    const gw = { request: vi.fn(() => new Promise((resolve) => queue.push(resolve))) };
    const onRead = vi.fn();
    const jr = readApi.journalReader({ gw: () => gw, chat: () => LEAD }, () => true, onRead);
    jr.forArc(LEAD);
    jr.read(true);
    expect(jr.state().phase).toBe("reading");

    // A forced read arrives while in flight, then the request times out after 6 s slow notice.
    jr.read(true);
    vi.advanceTimersByTime(6_000);
    expect(jr.state().slow).toBe(true);

    queue.shift()!({ ok: false, error: { code: "timeout", message: "Request journal.query timed out" } });
    await flush();
    // Must not loop immediately after failure; waits for manual retry or REREAD_MS.
    expect(gw.request).toHaveBeenCalledTimes(1);
    expect(jr.state().phase).toBe("unavailable");

    // Manual retry succeeds and delivers entries even if another forced read queues meanwhile.
    jr.read(true);
    jr.read(true);
    queue.shift()!({ ok: true, payload: { ok: true, entries: [{ id: 1, at: NOW - MIN, note: "Decided: ship it." }], nextCursor: null } });
    await flush();
    expect(jr.state().phase).toBe("ok");
    expect(jr.state().entries).toHaveLength(1);
    expect(gw.request).toHaveBeenCalledTimes(3);
  });

  it("shares one in-flight arc.records.list call across readers asking for the same kind and params", async () => {
    const queue: Array<(res: unknown) => void> = [];
    const gw = { request: vi.fn(() => new Promise((resolve) => queue.push(resolve))) };
    const a = readApi.reader({ gw: () => gw, chat: () => LEAD }, "decision", () => true, vi.fn(), {
      params: () => ({ order: "newest", open: false }),
    });
    const b = readApi.reader({ gw: () => gw, chat: () => LEAD }, "decision", () => true, vi.fn(), {
      params: () => ({ open: false, order: "newest" }),
    });
    a.forArc(LEAD);
    b.forArc(LEAD);
    a.read(true);
    b.read(true);
    // Same kind and parameters in flight on one gateway -> only one RPC sent.
    expect(gw.request).toHaveBeenCalledTimes(1);
    queue.shift()!(ok([item("D-1111aaaa", "Shared answer", "decided")]));
    await flush();
    expect(a.state().items?.map((d) => d.title)).toEqual(["Shared answer"]);
    expect(b.state().items?.map((d) => d.title)).toEqual(["Shared answer"]);
  });

  it("keeps items/entries in hand across a failed re-read and retry for the same scope, and clears them on refused or scope change", async () => {
    const queue: Array<(res: unknown) => void> = [];
    const gw = { request: vi.fn(() => new Promise((resolve) => queue.push(resolve))) };
    let repo = "";
    const r = readApi.reader({ gw: () => gw, chat: () => LEAD }, "decision", () => true, vi.fn(), {
      page: 24,
      params: () => (repo ? { open: false, repo } : { open: false }),
    });
    r.forArc(LEAD);
    r.read(true);
    queue.shift()!(ok([item("D-1111aaaa", "Kept decision", "decided")]));
    await flush();
    expect(r.state().phase).toBe("ok");

    // 60 s re-read fails: keeps items in hand alongside phase "unavailable".
    vi.advanceTimersByTime(60_000);
    r.read(false);
    queue.shift()!({ ok: false, error: { code: "connection_lost", message: "Connection closed" } });
    await flush();
    expect(r.state().phase).toBe("unavailable");
    expect(r.state().items?.map((d) => d.title)).toEqual(["Kept decision"]);

    // Manual retry ("Try again") keeps items while reading and after 6 s slow notice.
    r.read(true);
    expect(r.state().phase).toBe("reading");
    expect(r.state().items?.map((d) => d.title)).toEqual(["Kept decision"]);
    vi.advanceTimersByTime(6_000);
    expect(r.state().slow).toBe(true);
    expect(r.state().items?.map((d) => d.title)).toEqual(["Kept decision"]);

    // Switching repo tab (scope change) drops the old tab's kept items so a failure never keeps them.
    queue.shift()!(ok([item("D-1111aaaa", "Kept decision", "decided")]));
    await flush();
    repo = "example-org/company-records";
    r.reset();
    r.read(true);
    queue.shift()!({ ok: false, error: { code: "connection_lost", message: "Connection closed" } });
    await flush();
    expect(r.state().phase).toBe("unavailable");
    expect(r.state().items).toBeUndefined();

    // Refused removes kept items even on the same scope.
    r.read(true);
    queue.shift()!(ok([item("D-2222bbbb", "Company decision", "decided")]));
    await flush();
    expect(r.state().items?.map((d) => d.title)).toEqual(["Company decision"]);
    vi.advanceTimersByTime(60_000);
    r.read(false);
    queue.shift()!({ ok: true, payload: { ok: false, code: "no_record_repo", message: "none" } });
    await flush();
    expect(r.state().phase).toBe("refused");
    expect(r.state().items).toBeUndefined();

    // journalReader also keeps its entries on a failed re-read and while retrying.
    const jQueue: Array<(res: unknown) => void> = [];
    const jGw = { request: vi.fn(() => new Promise((resolve) => jQueue.push(resolve))) };
    const jr = readApi.journalReader({ gw: () => jGw, chat: () => LEAD }, () => true, vi.fn());
    jr.forArc(LEAD);
    jr.read(true);
    jQueue.shift()!({ ok: true, payload: { ok: true, entries: [{ id: 1, at: NOW - MIN, note: "Decided: keep entries." }], nextCursor: null } });
    await flush();
    expect(jr.state().entries).toHaveLength(1);
    vi.advanceTimersByTime(60_000);
    jr.read(false);
    jQueue.shift()!({ ok: false, error: { code: "timeout", message: "Request journal.query timed out" } });
    await flush();
    expect(jr.state().phase).toBe("unavailable");
    expect(jr.state().entries).toHaveLength(1);
    jr.read(true);
    expect(jr.state().phase).toBe("reading");
    expect(jr.state().entries).toHaveLength(1);
  });
});
