import { afterEach, describe, expect, it } from "vitest";
import { clearArcLiveGlobals, runArcLiveScripts } from "@/components/apps/arc-live.test-helpers";
import { nameOf, needsOf, STANDINGS, standingOf, stateOf, waitingOnOthersOf } from "@/components/org-popup/org-model";
import { readSnapshot } from "@/components/org-popup/org-snapshot";
import type { OrgSession } from "@/components/org-popup/org-types";
import { session, waiting } from "./org-popup-fixtures";

/**
 * The organisation pop-up (TypeScript, in the UI) and the live arc app (plain script, served unbuilt) each draw "Needs
 * you" and cannot import one another, so this runs both on one gateway: the same answers to `arc.tree`, `arc.waiting`
 * and `arc.needs`. What the server's rule lets through (`runtime/src/arc-live/needs.ts`, which builds the answer in
 * `arc-needs.answer.fixture.json`) is the same list in both, and the few helpers each still holds (a chat's name, what
 * runs, the recent chats) give the same answers.
 */

const [FIXTURE_TEXT] = Object.values(
  import.meta.glob<string>("../../../runtime/src/arc-live/arc-needs.answer.fixture.json", {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);
const NEEDS_ANSWER = JSON.parse(FIXTURE_TEXT) as {
  rootKey: string;
  items: Array<{ id: string; explainRequestedAt?: number }>;
};

const NOW = Date.parse("2026-11-24T12:00:00Z");
const MIN = 60_000;
const ROOT = "agent:main:main";
const MGR = "agent:main:subagent:mgr";
const W1 = "agent:main:subagent:w1";
const DIVISION = "arc-ui-000000000000";
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * MIN).toISOString();

const SESSIONS: OrgSession[] = [
  session(ROOT, {
    title: "Ship the app",
    role: "main",
    state: "running",
    divisionId: null,
    divisionName: null,
    lastActiveAt: at(9),
  }),
  session(MGR, {
    parentKey: ROOT,
    depth: 1,
    label: "ui-manager",
    role: "manager",
    state: "running",
    divisionId: DIVISION,
    divisionName: "Arc UI",
    lastActiveAt: at(20),
    // Wrote a journal entry after it last spoke: the later of the two is when it was last active.
    latestEntry: {
      id: 4,
      at: NOW - 2 * MIN,
      kind: "status",
      status: "waiting",
      taskId: "B-1",
      note: "Postgres or SQLite?",
    },
  }),
  session(W1, {
    parentKey: MGR,
    depth: 2,
    label: "login-form",
    role: "worker",
    divisionId: DIVISION,
    divisionName: "Arc UI",
    state: "done",
    lastActiveAt: at(5),
  }),
  session("agent:main:subagent:old", {
    parentKey: MGR,
    depth: 2,
    label: "agent:main:subagent:old",
    divisionId: DIVISION,
    divisionName: "Arc UI",
    lastActiveAt: at(300),
  }),
];
const TREE = {
  ok: true,
  rootKey: ROOT,
  truncated: false,
  sessions: SESSIONS,
  divisions: [{ id: DIVISION, name: "Arc UI", leadKey: MGR, managerKeys: [MGR], counts: {} }],
};

/** What the journal says waits: a manager's major-urgency entry with choices, which an older rule took for a question. */
const JOURNAL_WAIT = {
  ...waiting({
    id: 9,
    taskId: "B-1",
    sessionKey: MGR,
    label: "ui-manager",
    divisionId: DIVISION,
    divisionName: "Arc UI",
    urgency: "major",
    note: "Postgres or SQLite?",
  }),
  options: ["Postgres", "SQLite"],
};

type Answers = Record<string, unknown>;
const ok = (payload: unknown) => ({ ok: true, payload });

function gateway(over: Answers = {}) {
  const answers: Answers = {
    "arc.tree": ok(TREE),
    "arc.waiting": ok({ ok: true, rootKey: ROOT, truncated: false, items: [JOURNAL_WAIT] }),
    "arc.needs": ok(NEEDS_ANSWER),
    "journal.query": ok({ ok: true, entries: [] }),
    ...over,
  };
  return {
    request: async (method: string) =>
      (method in answers ? answers[method] : { ok: false, error: { message: "no" } }) as never,
  };
}

type Card = {
  id: string;
  note: string;
  context: string;
  options: string[];
  recommendation: string | null;
  explainRequestedAt: number | null;
  who: string;
  division: string;
  since: number;
  urgent: boolean;
  reason: string | null;
};
type AppModel = {
  nameOf: (session?: unknown, entry?: unknown) => string;
  needsOf: (tree: unknown, items: unknown[]) => Card[];
  lanesOf: (tree: unknown, waiting: unknown[]) => Array<{ id: string; waits: number }>;
  runningOf: (tree: unknown, entries: unknown[]) => Array<{ key: string }>;
  STANDINGS: string[];
  activeAt: (session: OrgSession) => number;
  waitingKeysOf: (read: unknown) => Set<string>;
  standingOf: (session: OrgSession, waitingKeys?: Set<string>) => string;
  orderChats: (sessions: OrgSession[], waitingKeys?: Set<string>, leadKey?: string | null) => OrgSession[];
};
type AppRead = {
  ok: boolean;
  tree: unknown;
  waiting: { items: unknown[] };
  needs: { items: unknown[]; truncated: boolean } | null;
};

/** The live arc app's own scripts, in the window of this test. */
function app() {
  runArcLiveScripts(["dom.js", "model.js", "reads.js"]);
  const w = window as unknown as {
    ArcLiveModel: AppModel;
    ArcLiveReads: { arc: (gw: unknown, chat: string, now: number) => Promise<AppRead> };
  };
  return { model: w.ArcLiveModel, reads: w.ArcLiveReads };
}

afterEach(() => clearArcLiveGlobals());

/** What each view puts on a question's card, in the one shape both can be compared in. */
async function bothViews(gw = gateway()) {
  const { model, reads } = app();
  const snapshot = await readSnapshot(gw.request, ROOT, NOW);
  const read = await reads.arc(gw, ROOT, NOW);
  return {
    snapshot,
    read,
    model,
    popup: snapshot
      ? needsOf(snapshot).map((n) => ({
          id: n.id,
          who: n.who,
          division: n.division,
          question: n.note || n.headline,
          context: n.context,
          options: n.options,
          recommendation: n.recommendation,
          explainRequestedAt: n.explainRequestedAt,
          since: n.since,
          urgent: n.urgency === "urgent",
          reason: n.reason,
        }))
      : null,
    live: read.needs
      ? model.needsOf(read.tree, read.needs.items).map((c) => ({
          id: c.id,
          who: c.who,
          division: c.division,
          question: c.note,
          context: c.context || null,
          options: c.options,
          recommendation: c.recommendation,
          explainRequestedAt: c.explainRequestedAt,
          since: c.since,
          urgent: c.urgent,
          reason: c.reason,
        }))
      : null,
  };
}

describe("the two Needs you views over one gateway", () => {
  it("list the same questions, oldest first, with the same asker, words, context, choices, recommendation and urgency", async () => {
    const { popup, live } = await bothViews();
    expect(popup?.map((q) => q.id)).toEqual(["req-ship", "req-db"]);
    expect(live).toEqual(popup);
    expect(popup?.[0]).toEqual({
      id: "req-ship",
      who: "ui-manager",
      division: "Arc UI",
      question: "Ship the login form?",
      context: "I recommend Ship: the tests pass. With no answer I hold the release.",
      options: ["Ship", "Hold"],
      recommendation: "Ship",
      // When "Explain more" was last pressed, as the runtime's answer gives it (#407), else null in both.
      explainRequestedAt: NEEDS_ANSWER.items[0].explainRequestedAt ?? null,
      since: 1795514460000,
      urgent: true,
      reason: "Release window closes in 30 minutes.",
    });
    // A question with no recommendation, never pressed: null in both, never a stand-in.
    expect([popup?.[1].recommendation, popup?.[1].explainRequestedAt]).toEqual([null, null]);
  });

  // A-1126-29: both views draw the recommended answer first and say "Asked to explain", from the same fields.
  it("carry a recommendation and when Explain more was pressed the same way, and drop a blank one", async () => {
    const items = [
      { ...NEEDS_ANSWER.items[0], id: "req-pressed", recommendation: "Hold", explainRequestedAt: 1795514600000 },
      { ...NEEDS_ANSWER.items[0], id: "req-blank", recommendation: "   ", explainRequestedAt: "yesterday" },
    ];
    const { popup, live } = await bothViews(gateway({ "arc.needs": ok({ ...NEEDS_ANSWER, items }) }));
    expect(live).toEqual(popup);
    expect(popup?.map((q) => [q.id, q.recommendation, q.explainRequestedAt])).toEqual([
      ["req-pressed", "Hold", 1795514600000],
      ["req-blank", null, null],
    ]);
  });

  it("show no journal entry as a question, however it was written, and still count it as work waiting", async () => {
    const { popup, live, snapshot, read, model } = await bothViews();
    expect([...popup, ...live].map((q) => q.question)).not.toContain(JOURNAL_WAIT.note);
    expect([...popup, ...live].map((q) => q.id)).not.toContain(String(JOURNAL_WAIT.id));
    expect(waitingOnOthersOf(snapshot).map((row) => row.sessionKey)).toEqual([MGR]);
    expect(model.lanesOf(read.tree, read.waiting.items).find((lane) => lane.id === DIVISION)?.waits).toBe(1);
  });

  it("show the same empty list when nothing is asked", async () => {
    const { popup, live } = await bothViews(
      gateway({ "arc.needs": ok({ ok: true, rootKey: ROOT, truncated: false, items: [] }) }),
    );
    expect(popup).toEqual([]);
    expect(live).toEqual([]);
  });

  it("neither calls it all clear when the questions could not be read", async () => {
    const { snapshot, read, popup, live } = await bothViews(
      gateway({ "arc.needs": { ok: false, error: { message: "refused" } } }),
    );
    expect(snapshot).toBeNull();
    expect(read.needs).toBeNull();
    expect([popup, live]).toEqual([null, null]);
  });

  it("name a question's asker as the tree does when the chat is in the tree, and by its label when it is not", async () => {
    const stray = {
      ...NEEDS_ANSWER.items[1],
      id: "req-stray",
      sessionKey: "agent:main:subagent:gone",
      label: "gone-chat",
    };
    const { popup, live } = await bothViews(gateway({ "arc.needs": ok({ ...NEEDS_ANSWER, items: [stray] }) }));
    expect(popup?.map((q) => q.who)).toEqual(["gone-chat"]);
    expect(live).toEqual(popup);
  });
});

describe("the helpers each view still holds agree", () => {
  it("name a chat the same way: title, a lead as its division and role, label, description, first line, then its agent's chat, and never an id", () => {
    const { model } = app();
    const blank = { title: null, label: null, description: null, firstLine: null, agentId: "record-keeper" };
    const named = [
      { ...blank, title: "Ship the app", label: "x", description: "d" },
      { ...blank, label: "ui-manager", description: "d" },
      { ...blank, label: "agent:main:subagent:old", description: "Keeps the arc's records." },
      { ...blank, title: "  ", description: "   ", firstLine: "Write up the login decision" },
      { ...blank, label: "agent:main:subagent:old", firstLine: "agent:main:subagent:old" },
      { ...blank, title: "agent:main:subagent:old", label: "fine" },
      { ...blank, agentId: "" },
      // Frank, 25 Nov 2026: nothing shows an id. A lead's label reads as its division and role; a generated one never shows.
      { ...blank, label: "ops-abcdef012345:lead" },
      { ...blank, label: "team-chat-ops-manager-89d554ad", description: "Ops team chat" },
      { ...blank, label: "team-chat-ops-manager-89d554ad" },
      // A date is not an id: only a run with a letter in it is.
      { ...blank, label: "deploy-20261125" },
    ];
    for (const s of named) expect(model.nameOf(s), JSON.stringify(s)).toBe(nameOf(s));
    expect(named.map((s) => nameOf(s))).toEqual([
      "Ship the app",
      "ui-manager",
      "Keeps the arc's records.",
      "Write up the login decision",
      "record-keeper chat",
      "fine",
      "Unnamed chat",
      "Ops lead",
      "Ops team chat",
      "record-keeper chat",
      "deploy-20261125",
    ]);
  });

  // Frank, 25 Nov 2026: "the running should always be first, followed by waiting, and then idle".
  it("order the recent chats the same way, the running, the waiting, the idle, then the ended, leaving out one that never spoke", async () => {
    const quiet = session("agent:main:subagent:quiet", { label: "quiet", lastActiveAt: null });
    const { model, snapshot, read } = await bothViews(
      gateway({ "arc.tree": ok({ ...TREE, sessions: [...SESSIONS, quiet] }) }),
    );
    const sessions = (read.tree as { sessions: OrgSession[] }).sessions;
    const live = model
      .orderChats(sessions, model.waitingKeysOf(read))
      .filter((s) => model.activeAt(s) > 0)
      .map((s) => s.key);
    // The manager wrote last and runs; the worker asked the operator a question, so it waits before the older idle chat.
    expect(snapshot?.recent.map((chat) => chat.key)).toEqual([MGR, ROOT, W1, "agent:main:subagent:old"]);
    expect(live).toEqual(snapshot?.recent.map((chat) => chat.key));
  });

  it("say how a chat stands the same way, over every case the order names", () => {
    const { model } = app();
    expect(model.STANDINGS).toEqual([...STANDINGS]);
    const entry = (status: string) => ({ id: 1, at: NOW - MIN, kind: "status", status, taskId: "t", note: "n" });
    const cases = [
      session("a", { state: "running" }),
      session("b", { state: "running", halted: true }),
      session("c", { state: "killed" }),
      session("d", { state: "timeout", latestEntry: entry("waiting") }),
      session("e", { state: "error" }),
      session("f", { latestEntry: entry("waiting") }),
      session("g", { latestEntry: entry("blocked") }),
      session("asked", { state: null }),
      session("h", { latestEntry: entry("completed") }),
      session("i", { latestEntry: entry("stopped") }),
      session("j", { latestEntry: entry("failed") }),
      session("k", { state: "running", latestEntry: entry("completed") }),
      session("l", { state: "queued", latestEntry: entry("completed") }),
      session("m", { latestEntry: entry("active") }),
      session("n", { state: null, latestEntry: entry("constructor") }),
    ];
    const keys = new Set(["asked"]);
    const popup = cases.map((s) => standingOf(s, keys));
    expect(popup).toEqual([
      "running",
      "stopped",
      "stopped",
      "failed",
      "failed",
      "waiting",
      "waiting",
      "waiting",
      "finished",
      "stopped",
      "failed",
      "running",
      "idle",
      "idle",
      "idle",
    ]);
    expect(cases.map((s) => model.standingOf(s, keys))).toEqual(popup);
  });

  it("count the chats running now the same way, and a halted one does not run", () => {
    const { model } = app();
    const halted = [
      ...SESSIONS,
      session("agent:main:subagent:halted", { label: "halted", state: "running", halted: true }),
    ];
    const live = model.runningOf({ ...TREE, sessions: halted }, []).map((chat) => chat.key);
    const popup = halted.filter((s) => stateOf(s) === "running").map((s) => s.key);
    expect([...live].sort()).toEqual([...popup].sort());
    expect([...live].sort()).toEqual([MGR, ROOT].sort());
  });
});
