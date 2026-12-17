import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appQuestionChoices, appQuestionText } from "@/apps-ui/question-readers";
import { ANSWER_FAILURE_WORDS } from "@/components/org-popup/answer-need";
import { EXPLAIN_FAILURE_WORDS } from "@/lib/operator-explain";
import { questionChoices } from "@/lib/question-choices";
import { arcLiveFile, arcLiveScripts, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * The first app, `runtime/assets/apps/arc-live/` (Pulse), run against a fake SDK: what it asks for, what it draws, that
 * it re-reads only for its own arc, that a new entry drops into its lane, and that Needs you holds the operator's real
 * questions (`arc.needs`) and nothing from the journal. Then Now as Frank set it on 25 Nov 2026: a question answered from
 * its own card, a message to the arc's own chat, titles that open their chat, names that never show an id, the agents'
 * own faces, Blocked and on hold and Recently done, and lists that hold still under the person. Then a question as Frank
 * asked for it on 26 Nov 2026: its words formatted by the reader Arc ships to apps, links that open, the recommended
 * answer first, a fold past four choices and "Explain more". Last, the row of the arc's pages: a tab only for a page that
 * is built, opened at `?tab=` and alone with `single=1`.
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
const asking = (id: string, minAgo: number, extra: Record<string, unknown> = {}) => ({ ...QUESTION, id, question: `Question ${id}?`, context: null, options: [], urgency: "normal", since: NOW - minAgo * MIN, ...extra });
/** The same question, not urgent: a press answers it at once. */
const ROUTINE = { ...QUESTION, urgency: "normal" };
/** A question an agent wrote with Markdown, a recommendation and five choices, as Frank's crowded ones were. */
const FORMATTED = asking("fmt", 3, {
  question: "Ship **the login form** today?",
  context: "I recommend **Ship**: the tests pass.\n- the form\n- the `login` page\nThe plan: https://example.com/plan",
  options: ["Hold", "Ship", "Ship on Monday", "Ask design", "Split it"],
  recommendation: "Ship",
});
/** Agents' words that look like markup: they show as the text they are. */
const HOSTILE = asking("hostile", 2, {
  question: "<b>bold</b> <img src=x onerror=alert(1)>",
  context: "<script>alert(2)</script><a href=\"javascript:alert(3)\">click</a>",
  options: ["<b>yes</b>", "<img src=x onerror=alert(4)>"],
  label: "<i>sneaky</i>",
  sessionKey: "agent:main:gone",
  divisionId: null,
});
/** The readers Arc ships to apps on `PlayerOneUI` (`__ui/org-chart.js`), handed to the page as the bundle sets them. */
function withReaders() {
  (window as unknown as { PlayerOneUI: unknown }).PlayerOneUI = { questionText: appQuestionText, questionChoices: appQuestionChoices };
}

/**
 * `needsRead` replaces the whole answer to `arc.needs`, for a read that fails. `answerError` is the runtime's reason for
 * refusing an answer, and `explainError` for refusing "Explain more"; `sendFails` makes a message to a chat fail;
 * `recent` replaces the arcs that wrote last.
 */
function fakeGateway(
  opts: { waiting?: unknown[]; needs?: unknown[]; needsRead?: unknown; pages?: number; pageMinutes?: number; answerError?: string; explainError?: string; sendFails?: boolean; recent?: string[] } = {},
) {
  const events: Record<string, Array<(payload: unknown) => void>> = {};
  const journal = [
    entry(9, 4, WORKER, "waiting", "Which logo?", { taskId: "logo" }),
    entry(8, 6, WORKER, "active", "<img src=x onerror=alert(1)>", { taskId: "logo", headline: "<b>bold</b> claims <img src=x onerror=alert(2)>" }),
    entry(7, 12, LEAD, "active", "Planning the launch"),
  ];
  const waiting = opts.waiting ?? [{ id: 9, taskId: "logo", sessionKey: WORKER, note: "Which logo?", label: "designer", divisionId: BRAND, divisionName: "Brand", status: "waiting", urgency: "major", since: NOW - 4 * MIN }];
  const needs = opts.needs ?? [QUESTION];
  let needsRead = opts.needsRead;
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
    if (method === "arc.needs") return needsRead ?? { ok: true, payload: { ok: true, rootKey: LEAD, truncated: false, items: needs } };
    // The runtime answers a refused answer with ok false and the reason in the payload (`respondToOperatorRequest`).
    if (method === "operator.respondToRequest") return opts.answerError ? { ok: false, payload: { ok: false, error: opts.answerError } } : { ok: true, payload: { ok: true } };
    // "Explain more" (`explainOperatorRequest`): accepted, or refused with the reason in the payload as an answer is.
    if (method === "operator.explainRequest") return opts.explainError ? { ok: false, payload: { ok: false, error: opts.explainError } } : { ok: true, payload: { ok: true, explained: true } };
    if (method === "chat.send") return opts.sendFails ? { ok: false, error: { code: "UNAVAILABLE", message: "The gateway is restarting." } } : { ok: true, payload: { runId: "run-1", status: "started" } };
    return { ok: false, error: { code: "UNKNOWN", message: "unknown" } };
  });
  return {
    request,
    journal,
    needs,
    // The SDK's asks to the page (`sdk.js`): open a chat, or open one with words typed in its composer.
    openChat: vi.fn(),
    open: vi.fn(),
    // The view the app keeps in its place (`gw.setView`): the arc's chat, the tab and single=1, as its address carries them.
    setView: vi.fn(),
    setNeedsRead: (answer: unknown) => {
      needsRead = answer;
    },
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
/** Who asked and in which division, per card: the face's initials sit beside the name, so read the name's own text. */
const askers = () =>
  [...document.querySelectorAll(".nd-card .ni .meta")].map((meta) => [meta.querySelector(".who")?.lastChild?.textContent, meta.querySelector(".dv")?.textContent]);
const card = (i = 0) => document.querySelectorAll(".nd-card .ni")[i] as HTMLElement;
const titles = () => [...document.querySelectorAll(".nd-card .ni h3")].map((n) => n.textContent);
/** The line under a composer that says what became of what was written. */
const statusOf = (el: Element) => el.querySelector(".how")?.textContent ?? "";
const READS = ["arc.tree", "arc.waiting", "arc.needs", "journal.query"];
/** What the page sent that is not one of its reads. */
const sent = (gw: ReturnType<typeof fakeGateway>) => gw.request.mock.calls.filter(([method]) => !READS.includes(method));
const controls = (el: Element) => [...el.querySelectorAll<HTMLButtonElement | HTMLInputElement>(".ans-area button, .ans-area input")];
/** Writes in a composer (a question's or the message's) and presses its Send, as the person does. */
function write(box: Element, words: string) {
  (box.querySelector(".ans-input") as HTMLInputElement).value = words;
  (box.querySelector(".ans-other button") as HTMLButtonElement).click();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  clearArcLiveGlobals();
});

describe("the live arc app", () => {
  it("names only scripts it has", () => {
    const named = [...arcLiveFile("index.html").matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]);
    expect(named.length).toBeGreaterThan(5);
    for (const name of named) expect(() => arcLiveFile(name)).not.toThrow();
  });

  // An app holds at most `APP_MAX_FILES` files (`runtime/src/apps/app-files.ts`), and `apps.copy` refuses one with more,
  // so a new file of Live arc's must leave room for itself (A-1126-29 took the 30th).
  it("holds no more files than an app may, so it can still be copied into a project", () => {
    const limits = readFileSync(path.join(process.cwd(), "../runtime/src/apps/app-files.ts"), "utf8");
    const most = Number(/export const APP_MAX_FILES = (\d+);/.exec(limits)?.[1]);
    expect(most).toBeGreaterThan(0);
    expect(readdirSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live")).length).toBeLessThanOrEqual(most);
  });

  it("shows the arc it was opened with: a lane per division, the questions for the operator and what runs", async () => {
    const gw = start(`?chat=${encodeURIComponent(WORKER)}`);
    await settle();
    expect(gw.request).toHaveBeenCalledWith("arc.tree", { sessionKey: WORKER, limit: 300 });
    expect(gw.request).toHaveBeenCalledWith("arc.waiting", { sessionKey: WORKER, limit: 50 });
    expect(gw.request).toHaveBeenCalledWith("arc.needs", { sessionKey: WORKER, limit: 50 });
    // The whole tree's journal, superseded entries and the runtime's own rows included, for the marks and threads.
    expect(gw.request).toHaveBeenCalledWith("journal.query", { sessionKey: WORKER, scope: "tree", history: true, runtime: true, limit: 100 });
    expect(text("#arc-title")).toBe("Lead chat");
    // The lane of the chats in no division is named after the arc's own chat, never by a stand-in (Arc lead, 25 Nov 2026).
    expect([...document.querySelectorAll(".lane .nm")].map((n) => n.textContent)).toEqual(["Lead chat", "Brand"]);
    expect(document.querySelectorAll(".mk")).toHaveLength(3);
    expect(document.querySelector('.lane[data-lane="brand-4c2f9a1b"] .mk.q')?.getAttribute("aria-label")).toContain("designer: Which logo?");
    expect(text(".nd-card .nlist")).toContain("Which logo should the launch page use?");
    expect(text(".nd-card .count")).toBe("1");
    expect(document.querySelector(".nd-card .chip.urgent")).not.toBeNull();
    expect([...document.querySelectorAll(".rr h3")].map((n) => n.textContent)).toEqual(["Lead chat", "designer"]);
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

  it("goes calm when nothing was asked, and says when it last looked", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [], waiting: [] }));
    await settle();
    expect((document.querySelector(".nclear:not(.nunread)") as HTMLElement).hidden).toBe(false);
    expect(text(".nclear:not(.nunread)")).toContain("All clear. No questions for you.");
    // When it looked is a moment, said as a person says it, with the exact moment on hover.
    expect(text(".nclear:not(.nunread)")).toContain("The arc is working. Checked just now.");
    expect(text(".nd-card .nh .small")).toBe("checked just now");
    expect(document.querySelector(".nclear:not(.nunread) time")?.getAttribute("datetime")).toBe(new Date(NOW).toISOString());
    expect((document.querySelector(".nunread") as HTMLElement).hidden).toBe(true);
    expect((document.querySelector(".nd-card .count") as HTMLElement).hidden).toBe(true);
    expect(document.querySelector(".nd-card")?.getAttribute("data-n")).toBe("0");
  });

  it("lists only what arc.needs holds: a journal wait is no card, and still counts on its lane and marks its entry", async () => {
    // The journal has a waiting entry and `arc.waiting` lists it; nobody asked the operator anything.
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [] }));
    await settle();
    expect(document.querySelectorAll(".nd-card .ni")).toHaveLength(0);
    expect(text(".nclear:not(.nunread)")).toContain("All clear");
    expect(document.querySelector(".nd-card .nlist")?.textContent).toBe("");
    expect(text('.lane[data-lane="brand-4c2f9a1b"] .wait')).toBe("1, 1 waiting");
    expect(document.querySelector('.lane[data-lane="brand-4c2f9a1b"] .mk.q')).not.toBeNull();
  });

  it("makes a card of a question and nothing else: a journal wait beside it adds none", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    expect([...document.querySelectorAll(".nd-card .ni h3")].map((n) => n.textContent)).toEqual(["Which logo should the launch page use?"]);
    expect(text(".nd-card")).not.toContain("Which logo?");
  });

  it("shows the question's context line, a button for each choice, who asked, and that an urgent one is typed in its chat", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const c = card();
    expect(c.querySelector(".ctx")?.textContent).toBe("I recommend the wordmark. With no answer the placeholder stays.");
    const options = [...c.querySelectorAll(".ans-area .opts .opt")];
    expect(options.map((n) => n.textContent)).toEqual(["Wordmark", "Monogram"]);
    // "Explain more" closes the row, quiet, after the choices.
    expect([...c.querySelectorAll(".ans-area .opts button")].map((n) => n.textContent)).toEqual(["Wordmark", "Monogram", "Explain more"]);
    // The choices are one group, named for the question they answer.
    const group = c.querySelector(".ans-area .opts") as HTMLElement;
    expect([group.getAttribute("role"), group.getAttribute("aria-label")]).toEqual(["group", `Choices for: ${QUESTION.question}`]);
    expect(askers()).toEqual([["designer", "· Brand"]]);
    expect(c.querySelector(".meta .chip.urgent")?.textContent).toBe("Urgent");
    expect(statusOf(c)).toBe("Urgent: an answer opens the chat with it typed, for you to send.");
    expect(c.querySelector(".ans-other button")?.textContent).toBe("Type in the chat");
    expect(c.textContent).not.toContain("bell");
    expect(text(".nd-card")).not.toContain("Blocked until");
  });

  it("shows a question with no context and no choices as its title, who asked and the box for an answer in words, and no empty line", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [asking("plain", 2)] }));
    await settle();
    const c = card();
    expect(c.querySelector("h3")?.textContent).toBe("Question plain?");
    expect(c.querySelector(".ctx")).toBeNull();
    expect(c.querySelectorAll(".opts .opt")).toHaveLength(0);
    expect(c.querySelector(".chip.urgent")).toBeNull();
    // The box is always there, never behind a press (Frank, 25 Nov 2026 12:06).
    const box = c.querySelector(".ans-other") as HTMLElement;
    // Its name keeps the words it shows ("Write an answer") and says which question it answers.
    expect([box.hidden, box.querySelector(".ans-input")?.getAttribute("aria-label")]).toEqual([false, "Write an answer to: Question plain?"]);
    // With no choices, the row holds "Explain more" alone.
    expect([...c.querySelectorAll(".ans-area button")].map((n) => n.textContent)).toEqual(["Explain more", "Send"]);
    expect(statusOf(c)).toBe("");
  });

  it("lists the questions oldest first, whatever order they arrive in", async () => {
    const needs = [asking("new", 1), asking("old", 30), asking("mid", 9)];
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs }));
    await settle();
    expect([...document.querySelectorAll(".nd-card .ni h3")].map((n) => n.textContent)).toEqual(["Question old?", "Question mid?", "Question new?"]);
    expect(text(".nd-card .count")).toBe("3");
    expect(text(".nd-card .nh .small")).toBe("oldest waiting 30 min");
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
  it("names a lead by its division and role and never shows a generated id, in the page's title or anywhere on Now", async () => {
    start(`?chat=${encodeURIComponent(NAMED)}`);
    await settle();
    expect(text("#arc-title")).toBe("Brand lead");
    expect([...document.querySelectorAll(".rr h3")].map((n) => n.textContent)).toEqual(["Brand lead", "ops chat"]);
    expect(text(".msg-card h2")).toBe("Write to Brand lead");
    for (const id of ["4c2f9a1b0000", "89d554ad", "agent:"]) expect([id, document.body.textContent?.includes(id)]).toEqual([id, false]);
  });

  it("names the asker as the tree does, else by the question's own label, else Unnamed chat", async () => {
    const needs = [
      asking("known", 9, { sessionKey: WORKER, label: "ignored" }),
      asking("labelled", 8, { sessionKey: "agent:main:gone", label: "Release helper", divisionId: null }),
      asking("keyed", 7, { sessionKey: "agent:main:gone", label: "agent:main:gone", divisionId: null }),
    ];
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs }));
    await settle();
    expect(askers()).toEqual([
      ["designer", "· Brand"],
      ["Release helper", undefined],
      ["Unnamed chat", undefined],
    ]);
  });

  it.each([
    ["the call fails", { ok: false, error: { code: "UNAVAILABLE", message: "The operator inbox is down." } }, "The operator inbox is down."],
    ["the gateway refuses the chat", { ok: true, payload: { ok: false, code: "unknown_session", message: "No such chat." } }, "No such chat."],
    ["the answer holds no list", { ok: true, payload: { ok: true, rootKey: LEAD, truncated: false } }, "No list of questions."],
  ])("says the questions could not be read, never all clear, when %s", async (_how, needsRead, why) => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needsRead }));
    await settle();
    expect(text(".nunread")).toContain("Questions for you could not be read.");
    expect((document.querySelector(".nunread") as HTMLElement).hidden).toBe(false);
    expect((document.querySelector(".nclear:not(.nunread)") as HTMLElement).hidden).toBe(true);
    expect(document.querySelectorAll(".nd-card .ni")).toHaveLength(0);
    expect((document.querySelector(".nd-card .count") as HTMLElement).hidden).toBe(true);
    expect(text("#notice")).toContain(`Questions for you could not be read: ${why}`);
    // The rest of the arc is still on screen.
    expect(document.querySelectorAll(".lane")).toHaveLength(2);
    expect(document.querySelectorAll(".rr")).toHaveLength(2);
  });

  it("drops the questions it held when a later read of them fails, and goes calm only when a read succeeds empty", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    expect(document.querySelectorAll(".nd-card .ni")).toHaveLength(1);
    gw.setNeedsRead({ ok: false, error: { code: "UNAVAILABLE", message: "down" } });
    gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "question" });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(text(".nunread")).toContain("could not be read");
    expect((document.querySelector(".nclear:not(.nunread)") as HTMLElement).hidden).toBe(true);
    expect(document.querySelectorAll(".nd-card .ni")).toHaveLength(0);
    gw.setNeedsRead({ ok: true, payload: { ok: true, rootKey: LEAD, truncated: false, items: [] } });
    gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "question" });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect((document.querySelector(".nunread") as HTMLElement).hidden).toBe(true);
    expect((document.querySelector(".nclear:not(.nunread)") as HTMLElement).hidden).toBe(false);
    expect(text("#notice")).toBe("");
  });

  it.each([
    ["without the reader Arc ships to apps", false],
    ["with the reader Arc ships to apps", true],
  ])("shows a question, its context and its choices as text, never as markup, %s", async (_how, readers) => {
    if (readers) withReaders();
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [HOSTILE] }));
    await settle();
    const c = card();
    expect(c.querySelector("b, i, script, a")).toBeNull();
    // Its only picture is the asker's face, from Arc's avatars: the question's <img> is text.
    expect([...c.querySelectorAll("img")].map((img) => img.getAttribute("src"))).toEqual(["/__avatars__/main"]);
    expect(c.querySelector("h3")?.textContent).toBe("<b>bold</b> <img src=x onerror=alert(1)>");
    expect(c.querySelector(".ctx")?.textContent).toBe('<script>alert(2)</script><a href="javascript:alert(3)">click</a>');
    expect([...c.querySelectorAll(".opt")].map((n) => n.textContent)).toEqual(["<b>yes</b>", "<img src=x onerror=alert(4)>"]);
    expect(askers()).toEqual([["<i>sneaky</i>", undefined]]);
  });

  it("holds a long question, a long context and fifty choices on the card as text, each in its own wrapping element", async () => {
    const long = "W".repeat(4000);
    const options = Array.from({ length: 50 }, (_, i) => `Choice ${i + 1} ${long.slice(0, 40)}`);
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [asking("long", 2, { question: long, context: long, options })] }));
    await settle();
    const c = card();
    expect(c.querySelector("h3")?.textContent).toBe(long);
    expect(c.querySelector(".ctx")?.textContent).toBe(long);
    // Fifty choices are fifty buttons, three of them shown and the rest behind their count, each label cut short.
    const choices = [...c.querySelectorAll<HTMLButtonElement>(".opts .opt")];
    expect([choices.length, choices.filter((b) => !b.hidden).length, c.querySelector(".q-fold")?.textContent]).toEqual([50, 3, "47 more"]);
    expect(choices.every((b) => Array.from(b.textContent ?? "").length <= 32 && b.getAttribute("title") === options[choices.indexOf(b)])).toBe(true);
  });

  it("wraps what an agent wrote on the card, however long the word", () => {
    // jsdom lays nothing out, so this pins the rules that keep a long word inside the card.
    const css = readFileSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live/pulse.css"), "utf8");
    for (const selector of [".ni h3", ".ni .ctx", ".ni .opts", ".ni .meta", ".ni .how"]) {
      const rule = css.split("\n").find((line) => line.startsWith(`${selector} {`));
      expect([selector, rule]).toEqual([selector, expect.stringContaining("overflow-wrap: anywhere")]);
    }
    expect(css).toMatch(/\.ni \.opt \{[^}]*max-width: 100%/);
    expect(css).toMatch(/\.ni \.opt \{[^}]*height: auto/);
    // A choice is a button now, and a button (`.btn`) keeps to one line: on the card it wraps like the words it carries.
    expect(css).toMatch(/\.ni \.ans-area \.opt \{[^}]*white-space: normal/);
    expect(css).toMatch(/\.ni \.ans-area \.opt \{[^}]*height: auto/);
  });

  it("reads the questions again when one is asked, answered, cancelled or times out in its arc", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const needsReads = () => gw.request.mock.calls.filter(([method]) => method === "arc.needs").length;
    expect(needsReads()).toBe(1);
    gw.needs.push(asking("asked-later", 0));
    gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "question" });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(needsReads()).toBe(2);
    expect([...document.querySelectorAll(".nd-card .ni h3")].map((n) => n.textContent)).toEqual(["Which logo should the launch page use?", "Question asked-later?"]);
    // An answered question leaves the card: the next read no longer holds it.
    gw.needs.splice(0, 1);
    gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "question" });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(needsReads()).toBe(3);
    expect([...document.querySelectorAll(".nd-card .ni h3")].map((n) => n.textContent)).toEqual(["Question asked-later?"]);
    // A question asked in another arc is not this card's business.
    gw.emit("arc.changed", { what: "session", sessionKey: "agent:main:x", reason: "question" });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(needsReads()).toBe(3);
  });

  it("brings the Needs you pill back for the questions asked, once the card has scrolled away", async () => {
    const away = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return { x: 0, y: 0, left: 0, top: 0, right: 0, width: 0, height: 0, bottom: this.classList.contains("nd-card") ? -10 : 0, toJSON: () => ({}) };
    });
    try {
      const gw = start(`?chat=${encodeURIComponent(LEAD)}&tab=now`);
      await settle();
      const pill = document.querySelector(".jump") as HTMLElement;
      expect(pill.hidden).toBe(false);
      expect(pill.querySelector(".count")?.textContent).toBe("1");
      // The journal's wait is not a question: with none asked, the pill goes.
      gw.needs.splice(0, 1);
      gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "question" });
      vi.advanceTimersByTime(1_000);
      await settle();
      expect(pill.hidden).toBe(true);
    } finally {
      away.mockRestore();
    }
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

  it("drops a new entry into its lane, while the first read lands settled", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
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
});

// Frank, 25 Nov 2026 15:13: a question asked with a 5 s lifetime timed out at once, but its card stayed on Now. The
// runtime marks a request timed out only when its sweep runs, so the page drops one past its deadline itself.
describe("a question that waits no longer", () => {
  const cards = () => [...document.querySelectorAll(".nd-card .ni h3")].map((h) => h.textContent);

  it("is not shown, nor counted, once its deadline has passed, and leaves on the clock's step when it passes on screen", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [asking("gone", 3, { deadline: NOW - 1_000 }), asking("soon", 2, { deadline: NOW + 10_000 }), asking("open", 1)] }));
    await settle();
    expect(cards()).toEqual(["Question soon?", "Question open?"]);
    expect(text(".nd-card .count")).toBe("2");
    // The deadline passes while the page is open: the next step of its clock takes the card away.
    vi.advanceTimersByTime(20_000);
    await settle();
    expect(cards()).toEqual(["Question open?"]);
    expect(text(".nd-card .count")).toBe("1");
    expect(sent(gw)).toEqual([]);
  });

  it("leaves at once when its answer is refused as not waiting, after its line is read, and keeps the box for any other refusal", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [asking("late", 2)], answerError: "already_timed_out" }));
    await settle();
    write(card(), "Yes");
    await settle();
    expect(statusOf(card())).toBe(ANSWER_FAILURE_WORDS["not-waiting"]);
    vi.advanceTimersByTime(1_500);
    await settle();
    expect(cards()).toEqual([]);
  });

  it("keeps the card and its box when the answer could not be sent for another reason", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [asking("busy", 2)], answerError: "something_new" }));
    await settle();
    write(card(), "Yes");
    await settle();
    vi.advanceTimersByTime(1_500);
    await settle();
    expect(cards()).toEqual(["Question busy?"]);
    expect((card().querySelector(".ans-input") as HTMLInputElement).disabled).toBe(false);
  });
});

describe("answering on Now", () => {
  // Frank, 25 Nov 2026 12:05: titles are the click, not a button. The question's title opens the chat that asked.
  it("opens the asking chat from the question's title, and has no Open the chat button anywhere", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const title = card().querySelector("h3 > button.title-link") as HTMLButtonElement;
    expect(title.textContent).toBe(QUESTION.question);
    title.click();
    expect(gw.openChat.mock.calls).toEqual([[WORKER]]);
    expect(gw.open).not.toHaveBeenCalled();
    expect([...document.querySelectorAll("button")].map((b) => b.textContent ?? "").filter((words) => /open the chat/i.test(words))).toEqual([]);
    // Opening the chat answers nothing: the page has sent nothing but its reads.
    expect(sent(gw)).toEqual([]);
  });

  // Frank, 23 Nov 2026: an answer from the app is his own, with no confirm step; the gateway marks it as from the app's
  // connection, so the page sends only the request's id and the words.
  it("answers a choice with one press, with the request's id and the choice's words, and the answered card leaves", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [ROUTINE, asking("plain", 2)] }));
    await settle();
    const c = card();
    expect(sent(gw)).toEqual([]);
    (c.querySelector(".ans-area .opts .opt") as HTMLButtonElement).click();
    expect(statusOf(c)).toBe("Sending…");
    // While it goes, nothing on the card can answer a second time.
    // The choices, Explain more, the box and its Send.
    expect(controls(c).map((control) => control.disabled)).toEqual([true, true, true, true, true]);
    await settle();
    expect(sent(gw)).toEqual([["operator.respondToRequest", { requestId: "req-logo", answer: "Wordmark" }]]);
    expect(statusOf(c)).toBe("Answered: Wordmark");
    expect(gw.open).not.toHaveBeenCalled();
    // The line is read first; then the card leaves with the list's exit, before the next read confirms it.
    vi.advanceTimersByTime(699);
    expect(titles()).toEqual([QUESTION.question, "Question plain?"]);
    vi.advanceTimersByTime(1);
    expect(titles()).toEqual(["Question plain?"]);
    expect([text(".nd-card .count"), document.querySelector(".nd-card")?.getAttribute("data-n")]).toEqual(["1", "1"]);
  });

  // Frank, 25 Nov 2026 12:06: every question carries a box with Send, always shown, for words of his own.
  it("sends the person's own words from the box under every question, exactly as written, and asks for words when there are none", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [asking("plain", 2)] }));
    await settle();
    const c = card();
    const box = c.querySelector(".ans-other") as HTMLElement;
    write(box, "   ");
    expect(statusOf(c)).toBe(ANSWER_FAILURE_WORDS.empty);
    expect(sent(gw)).toEqual([]);
    write(box, "Ship it on Friday, <b>not</b> Monday");
    await settle();
    expect(sent(gw)).toEqual([["operator.respondToRequest", { requestId: "plain", answer: "Ship it on Friday, <b>not</b> Monday" }]]);
    expect(statusOf(c)).toBe("Answered: Ship it on Friday, <b>not</b> Monday");
    expect(c.querySelector("b")).toBeNull();
    vi.advanceTimersByTime(700);
    expect(document.querySelectorAll(".nd-card .ni")).toHaveLength(0);
  });

  const REFUSALS: Array<[string, keyof typeof ANSWER_FAILURE_WORDS]> = [
    ["already_answered", "already-answered"],
    ["not_found", "not-waiting"],
  ];
  // Frank, 25 Nov 2026 15:14: a question that waits no longer leaves once its line is read, never offered again.
  it.each(REFUSALS)("says the UI's words when the runtime refuses an answer (%s), and the card leaves once they are read", async (error, reason) => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [ROUTINE], answerError: error }));
    await settle();
    const c = card();
    (c.querySelector(".ans-area .opts .opt") as HTMLButtonElement).click();
    await settle();
    expect(gw.request).toHaveBeenCalledWith("operator.respondToRequest", { requestId: "req-logo", answer: "Wordmark" });
    expect(statusOf(c)).toBe(ANSWER_FAILURE_WORDS[reason]);
    // Nothing can be sent again from a card on its way out.
    expect(controls(c).every((control) => control.disabled)).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(titles()).toEqual([QUESTION.question]);
    vi.advanceTimersByTime(500);
    await settle();
    expect(titles()).toEqual([]);
  });

  // Frank, 23 Nov 2026 21:48: what is hard to undo is typed in the asking chat for him to send, never sent with one tap.
  it("types an urgent question's answer in the asking chat, from a choice or the box, and sends nothing", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const c = card();
    (c.querySelector(".ans-area .opts .opt") as HTMLButtonElement).click();
    write(c.querySelector(".ans-other") as HTMLElement, "Neither: the photo");
    await settle();
    expect(gw.open.mock.calls).toEqual([
      ["chat", WORKER, { draft: "Answer to “Which logo should the launch page use?”: Wordmark" }],
      ["chat", WORKER, { draft: "Answer to “Which logo should the launch page use?”: Neither: the photo" }],
    ]);
    expect(sent(gw)).toEqual([]);
    expect(statusOf(c)).toBe("Typed in the chat, for you to send.");
    // Typed is not answered: the card stays until the chat answers it.
    vi.advanceTimersByTime(1_000);
    expect(titles()).toEqual([QUESTION.question]);
  });

  // Frank, 23 Nov 2026 21:51: nothing on the card moves while the person types an answer or points at a question.
  it("holds Needs you still while the person types an answer: a question asked meanwhile waits behind a pill until focus leaves", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [ROUTINE] }));
    await settle();
    const field = card().querySelector(".ans-input") as HTMLInputElement;
    field.focus();
    field.value = "Wordmark, but smaller";
    gw.needs.push(asking("asked-later", 0));
    gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "question" });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(gw.request.mock.calls.filter(([method]) => method === "arc.needs")).toHaveLength(2);
    expect(titles()).toEqual([QUESTION.question]);
    const pill = document.querySelector(".nd-card .held-pill") as HTMLButtonElement;
    expect([pill.hidden, pill.textContent]).toEqual([false, "1 new"]);
    expect(card().querySelector(".ans-input")).toBe(field);
    field.blur();
    vi.advanceTimersByTime(400);
    expect(titles()).toEqual([QUESTION.question, "Question asked-later?"]);
    expect(pill.hidden).toBe(true);
    // The card being typed in is the same one, with what was typed.
    expect([card().querySelector(".ans-input"), field.value]).toEqual([field, "Wordmark, but smaller"]);
  });

  it("draws what Needs you held at once from its pill, and puts focus on the list it opened, never on the page", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [ROUTINE] }));
    await settle();
    const field = card().querySelector(".ans-input") as HTMLInputElement;
    field.focus();
    gw.needs.push(asking("asked-later", 0));
    gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "question" });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(titles()).toEqual([QUESTION.question]);
    const pill = document.querySelector(".nd-card .held-pill") as HTMLButtonElement;
    pill.click();
    expect(titles()).toEqual([QUESTION.question, "Question asked-later?"]);
    // The pill hides itself, so focus goes to the first thing in the list: the first question's title.
    expect(pill.hidden).toBe(true);
    expect(document.activeElement).toBe(card(0).querySelector("h3 > button"));
  });

  // Ada's dev-skill pass, 25 Nov 2026 (ui-motion): a list that grows above a box moves it, so every held list holds
  // while the person types anywhere on the page.
  it("holds Needs you still while the person types in the message box below it", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [ROUTINE] }));
    await settle();
    const field = document.querySelector(".msg-card .ans-input") as HTMLInputElement;
    field.focus();
    gw.needs.push(asking("asked-later", 0));
    gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "question" });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(titles()).toEqual([QUESTION.question]);
    expect(text(".nd-card .held-pill")).toBe("1 new");
    field.blur();
    vi.advanceTimersByTime(400);
    expect(titles()).toEqual([QUESTION.question, "Question asked-later?"]);
  });

  it("keeps the box being typed in, and says no all clear, when a read finds no questions meanwhile", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [ROUTINE] }));
    await settle();
    const field = card().querySelector(".ans-input") as HTMLInputElement;
    field.focus();
    field.value = "Wordmark";
    gw.needs.splice(0, 1);
    gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "question" });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(gw.request.mock.calls.filter(([method]) => method === "arc.needs")).toHaveLength(2);
    const shown = () => [(document.querySelector(".nd-card .nlist") as HTMLElement).hidden, (document.querySelector(".nclear:not(.nunread)") as HTMLElement).hidden];
    expect(shown()).toEqual([false, true]);
    expect([card().querySelector(".ans-input"), field.value]).toEqual([field, "Wordmark"]);
    field.blur();
    vi.advanceTimersByTime(400);
    expect(shown()).toEqual([true, false]);
  });

  it("never brings an answered question back from a read it held while the person answered", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [ROUTINE] }));
    await settle();
    (card().querySelector(".ans-input") as HTMLInputElement).focus();
    // A read lands while the answer is typed: it still holds the question, and one asked since.
    gw.needs.push(asking("asked-later", 0));
    gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "question" });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(titles()).toEqual([QUESTION.question]);
    write(card().querySelector(".ans-other") as HTMLElement, "Wordmark");
    await settle();
    vi.advanceTimersByTime(700);
    expect(titles()).toEqual(["Question asked-later?"]);
    // Focus leaves and what the list held is drawn, without the question just answered.
    (document.activeElement as HTMLElement).blur();
    vi.advanceTimersByTime(400);
    expect(titles()).toEqual(["Question asked-later?"]);
  });

  it("makes a question's buttons one tab stop that the arrows, Home and End move along, round from the last to the first", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [asking("pick", 2, { options: ["Red", "Green", "Blue"] })] }));
    await settle();
    // The choices, then Explain more: one row, one stop.
    const options = [...card().querySelectorAll<HTMLButtonElement>(".ans-area .opts button")];
    const at = () => [document.activeElement?.textContent, options.map((button) => button.tabIndex)];
    const press = (key: string) => (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    expect(options.map((button) => button.tabIndex)).toEqual([0, -1, -1, -1]);
    options[0].focus();
    press("ArrowRight");
    expect(at()).toEqual(["Green", [-1, 0, -1, -1]]);
    press("End");
    expect(at()).toEqual(["Explain more", [-1, -1, -1, 0]]);
    press("ArrowRight");
    expect(at()).toEqual(["Red", [0, -1, -1, -1]]);
    press("ArrowLeft");
    expect(at()).toEqual(["Explain more", [-1, -1, -1, 0]]);
    press("Home");
    expect(at()).toEqual(["Red", [0, -1, -1, -1]]);
  });

  it("moves along only the buttons shown: past a fold, its count, and once it is opened, every choice", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [asking("many", 2, { options: ["A", "B", "C", "D", "E"] })] }));
    await settle();
    const press = (key: string) => (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    const first = card().querySelector(".ans-area .opts .opt") as HTMLButtonElement;
    first.focus();
    const walk = () => {
      const seen: Array<string | null | undefined> = [];
      for (let i = 0; i < 7; i += 1) {
        press("ArrowRight");
        seen.push(document.activeElement?.textContent);
      }
      return seen;
    };
    expect(walk()).toEqual(["B", "C", "2 more", "Explain more", "A", "B", "C"]);
    const fold = card().querySelector(".q-fold") as HTMLButtonElement;
    fold.focus();
    fold.click();
    expect([document.activeElement, fold.textContent]).toEqual([fold, "Show fewer"]);
    press("Home");
    expect(walk()).toEqual(["B", "C", "D", "E", "Show fewer", "Explain more", "A"]);
  });

  it("keeps focus while an answer goes: on its status line while the controls are off, then the next question, then the heading", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [ROUTINE, asking("plain", 2)] }));
    await settle();
    const first = card(0);
    const choice = first.querySelector(".ans-area .opts .opt") as HTMLButtonElement;
    choice.focus();
    choice.click();
    const status = first.querySelector("p.how") as HTMLElement;
    expect([document.activeElement === status, status.getAttribute("tabindex")]).toEqual([true, "-1"]);
    expect(controls(first).every((control) => control.disabled)).toBe(true);
    await settle();
    vi.advanceTimersByTime(700);
    const next = card(0).querySelector("h3 > button") as HTMLButtonElement;
    expect(next.textContent).toBe("Question plain?");
    expect(document.activeElement).toBe(next);
    const field = card(0).querySelector(".ans-input") as HTMLInputElement;
    field.focus();
    write(card(0).querySelector(".ans-other") as HTMLElement, "Friday");
    expect(document.activeElement).toBe(card(0).querySelector("p.how"));
    await settle();
    vi.advanceTimersByTime(700);
    expect(document.activeElement).toBe(document.getElementById("needs-heading"));
    // The last one answered, the card is calm at once, never an empty list.
    expect([document.querySelectorAll(".nd-card .ni").length, (document.querySelector(".nclear:not(.nunread)") as HTMLElement).hidden]).toEqual([0, false]);
    expect(sent(gw).map(([, params]) => params.answer)).toEqual(["Wordmark", "Friday"]);
  });
});

// Frank, 26 Nov 2026 14:45 and 14:51: "no formatting, links dont work... clean
// formatting", the agent's recommendation as a button, "Explain more", and "make sure the buttons are simple and properly
// organized". The words are read by the reader Arc ships to apps (`withReaders`); without it they show as written.
describe("a question formatted, with its buttons in order", () => {
  /** The buttons of a card's row that show, in order. */
  const row = (c: Element) => [...c.querySelectorAll<HTMLButtonElement>(".ans-area .opts button")].filter((b) => !b.hidden).map((b) => b.textContent);
  const explainOf = (c: Element) => c.querySelector(".ans-area .q-explain") as HTMLButtonElement;
  const noteOf = (c: Element) => c.querySelector(".ans-area .q-note")?.textContent ?? "";

  it("draws the context as paragraphs, a list and a link, and the title with its bold and no link", async () => {
    withReaders();
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [FORMATTED] }));
    await settle();
    const c = card();
    const ctx = c.querySelector(".ctx") as HTMLElement;
    expect([...ctx.children].map((el) => el.tagName)).toEqual(["P", "UL", "P"]);
    expect(ctx.querySelector("p strong")?.textContent).toBe("Ship");
    expect([...ctx.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["the form", "the login page"]);
    expect(ctx.querySelector("li code")?.textContent).toBe("login");
    const link = ctx.querySelector("a") as HTMLAnchorElement;
    expect([link.getAttribute("href"), link.getAttribute("rel"), link.textContent]).toEqual(["https://example.com/plan", "noopener noreferrer", "https://example.com/plan"]);
    // The title is the way into the chat: its bold shows, and nothing in it is a link of its own.
    const title = c.querySelector("h3 > button.title-link") as HTMLButtonElement;
    expect([title.querySelector("strong")?.textContent, title.textContent, title.querySelector("a")]).toEqual(["the login form", "Ship the login form today?", null]);
    // What a screen reader names the row and the box by is the words, not the marks.
    expect(c.querySelector(".ans-area .opts")?.getAttribute("aria-label")).toBe("Choices for: Ship the login form today?");
    expect(c.querySelector(".ans-input")?.getAttribute("aria-label")).toBe("Write an answer to: Ship the login form today?");
  });

  it("opens a link in the context through the page, on its press, and sends nothing", async () => {
    withReaders();
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [FORMATTED] }));
    await settle();
    const press = new MouseEvent("click", { bubbles: true, cancelable: true });
    (card().querySelector(".ctx a") as HTMLAnchorElement).dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
    expect(gw.open.mock.calls).toEqual([["link", "https://example.com/plan"]]);
    expect(gw.openChat).not.toHaveBeenCalled();
    expect(sent(gw)).toEqual([]);
  });

  it("puts the recommended answer first, as the primary button with a tick, named as recommended", async () => {
    withReaders();
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [FORMATTED] }));
    await settle();
    const [first, ...others] = [...card().querySelectorAll<HTMLButtonElement>(".ans-area .opts .opt")];
    expect([first.textContent, first.getAttribute("aria-label"), first.dataset.recommended, first.classList.contains("btn-primary"), !!first.querySelector("svg")]).toEqual([
      "Ship",
      "Recommended: Ship",
      "true",
      true,
      true,
    ]);
    // The others in the asker's order, as outline buttons, with the recommended one not again among them.
    expect(others.map((b) => b.textContent)).toEqual(["Hold", "Ship on Monday", "Ask design", "Split it"]);
    expect(others.every((b) => b.classList.contains("btn-outline") && !b.dataset.recommended && !b.querySelector("svg"))).toBe(true);
  });

  it("answers the recommended answer with one press, as any choice", async () => {
    withReaders();
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [FORMATTED] }));
    await settle();
    (card().querySelector(".ans-area .opts .opt") as HTMLButtonElement).click();
    await settle();
    expect(sent(gw)).toEqual([["operator.respondToRequest", { requestId: "fmt", answer: "Ship" }]]);
  });

  it("shows three of five choices and a counted 2 more, opens the rest in place, and Show fewer folds them again", async () => {
    withReaders();
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [FORMATTED] }));
    await settle();
    const c = card();
    const fold = c.querySelector(".q-fold") as HTMLButtonElement;
    expect(row(c)).toEqual(["Ship", "Hold", "Ship on Monday", "2 more", "Explain more"]);
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    fold.focus();
    fold.click();
    expect(row(c)).toEqual(["Ship", "Hold", "Ship on Monday", "Ask design", "Split it", "Show fewer", "Explain more"]);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    // The press keeps focus on the button the person pressed.
    expect(document.activeElement).toBe(fold);
    fold.click();
    expect(row(c)).toEqual(["Ship", "Hold", "Ship on Monday", "2 more", "Explain more"]);
  });

  it("shows four choices whole, with no count", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [asking("four", 2, { options: ["A", "B", "C", "D"] })] }));
    await settle();
    expect([row(card()), card().querySelector(".q-fold")]).toEqual([["A", "B", "C", "D", "Explain more"], null]);
  });

  it("cuts a long choice's label with an ellipsis, keeps the whole text on hover and for screen readers, and answers with all of it", async () => {
    const long = "Ship it on Friday after the standup and the review";
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [asking("long-choice", 2, { options: [long, "Hold"] })] }));
    await settle();
    const button = card().querySelector(".ans-area .opts .opt") as HTMLButtonElement;
    expect([button.textContent, button.getAttribute("title"), button.getAttribute("aria-label")]).toEqual([questionChoices([long])[0].label, long, long]);
    expect(button.textContent).toMatch(/…$/);
    expect(Array.from(button.textContent ?? "")).toHaveLength(32);
    button.click();
    await settle();
    expect(sent(gw)).toEqual([["operator.respondToRequest", { requestId: "long-choice", answer: long }]]);
  });

  it("asks the chat to explain with Explain more, answers nothing, keeps the card, and then says Asked to explain", async () => {
    withReaders();
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [FORMATTED] }));
    await settle();
    const c = card();
    const explain = explainOf(c);
    expect([explain.textContent, explain.hidden, explain.classList.contains("btn-ghost")]).toEqual(["Explain more", false, true]);
    explain.focus();
    explain.click();
    // A second press while it asks asks nothing more.
    explain.click();
    await settle();
    expect(sent(gw)).toEqual([["operator.explainRequest", { requestId: "fmt" }]]);
    expect([explain.hidden, noteOf(c), c.querySelector(".q-note")?.getAttribute("role")]).toEqual([true, "Asked to explain", "status"]);
    // Focus waits on the line that says so, never lost with the button that went.
    expect(document.activeElement).toBe(c.querySelector(".q-note"));
    vi.advanceTimersByTime(2_000);
    await settle();
    expect(titles()).toEqual(["Ship the login form today?"]);
    expect([statusOf(c), (c.querySelector(".ans-input") as HTMLInputElement).disabled]).toEqual(["", false]);
  });

  it("says Asked to explain from the start when the question says Explain more was pressed, with no button to press again", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [{ ...FORMATTED, explainRequestedAt: NOW - MIN }] }));
    await settle();
    expect([explainOf(card()).hidden, noteOf(card())]).toEqual([true, "Asked to explain"]);
    expect(row(card())).toEqual(["Ship", "Hold", "Ship on Monday", "2 more"]);
  });

  it("follows a later read: pressed elsewhere it says so, and once the asker changes the question the button is back", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [FORMATTED] }));
    await settle();
    const reread = async () => {
      gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "question" });
      vi.advanceTimersByTime(1_000);
      await settle();
    };
    gw.needs[0] = { ...FORMATTED, explainRequestedAt: NOW };
    await reread();
    expect([explainOf(card()).hidden, noteOf(card())]).toEqual([true, "Asked to explain"]);
    gw.needs[0] = { ...FORMATTED };
    await reread();
    expect([explainOf(card()).hidden, noteOf(card())]).toEqual([false, ""]);
  });

  it.each<[string, keyof typeof EXPLAIN_FAILURE_WORDS]>([
    ["not_found", "not-waiting"],
    ["no_chat", "no-chat"],
    ["something_new", "unavailable"],
  ])("says the UI's words when Explain more is refused (%s), and keeps the button to try again", async (error, reason) => {
    withReaders();
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [FORMATTED], explainError: error }));
    await settle();
    const explain = explainOf(card());
    explain.click();
    await settle();
    expect([explain.hidden, explain.disabled, explain.hasAttribute("aria-disabled"), noteOf(card())]).toEqual([false, false, false, EXPLAIN_FAILURE_WORDS[reason]]);
    expect(sent(gw).map(([method]) => method)).toEqual(["operator.explainRequest"]);
    expect(titles()).toEqual(["Ship the login form today?"]);
  });

  it("shows the words as written, and the buttons in the same order, when the reader Arc ships to apps did not load", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [FORMATTED] }));
    await settle();
    const c = card();
    expect([c.querySelector(".ctx")?.textContent, c.querySelector(".ctx")?.children.length]).toEqual([FORMATTED.context, 0]);
    expect([c.querySelector("h3")?.textContent, c.querySelector("h3 strong")]).toEqual([FORMATTED.question, null]);
    expect(row(c)).toEqual(["Ship", "Hold", "Ship on Monday", "2 more", "Explain more"]);
    expect((c.querySelector(".ans-area .opts .opt") as HTMLButtonElement).getAttribute("aria-label")).toBe("Recommended: Ship");
  });
});

// Frank, 25 Nov 2026 14:00: "send doesnt seem to work". An app's frame is sandboxed without allow-forms and its CSP
// closes form-action (page, side panel and window alike), so a browser blocks every form submit before any handler runs.
describe("sending, in a frame that allows no forms", () => {
  /** Presses a key in a field, as the person does. */
  const key = (field: HTMLElement, init: KeyboardEventInit) => field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));

  it("has no form anywhere on the page, and no script of the app makes one", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [asking("plain", 2)] }));
    await settle();
    expect(document.querySelectorAll("form")).toHaveLength(0);
    expect(document.querySelectorAll("button[type='submit']")).toHaveLength(0);
    const scripts = [...arcLiveFile("index.html").matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]).filter((name) => !name.startsWith("__"));
    for (const name of scripts) expect([name, /h\(\s*["']form["']|createElement\(\s*["']form["']|requestSubmit\(|\.submit\(\)/.test(arcLiveFile(name))]).toEqual([name, false]);
  });

  it("sends an answer on Enter in its box and on its Send, both with no form", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ needs: [asking("plain", 2)] }));
    await settle();
    const field = card().querySelector(".ans-input") as HTMLInputElement;
    expect((card().querySelector(".ans-other button") as HTMLButtonElement).type).toBe("button");
    field.value = "Friday";
    key(field, { key: "Enter" });
    await settle();
    expect(sent(gw)).toEqual([["operator.respondToRequest", { requestId: "plain", answer: "Friday" }]]);
  });

  it("sends a message on Enter, and not while a word is still being composed or with a modifier held", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const box = document.querySelector(".msg-card") as HTMLElement;
    const field = box.querySelector(".ans-input") as HTMLInputElement;
    expect((box.querySelector(".ans-other button") as HTMLButtonElement).type).toBe("button");
    field.value = "Hold the launch.";
    key(field, { key: "Enter", isComposing: true });
    key(field, { key: "Enter", shiftKey: true });
    key(field, { key: "a" });
    await settle();
    expect(sent(gw)).toEqual([]);
    key(field, { key: "Enter" });
    await settle();
    expect(sent(gw)).toEqual([["chat.send", { sessionKey: LEAD, message: "Hold the launch.", idempotencyKey: expect.stringMatching(/^arc-live-/) }]]);
  });
});

describe("the message to the arc", () => {
  // Frank, 25 Nov 2026 12:06: "I'd like a general input box too": a message to the arc's own chat, written on Now.
  it("sends a message from the page to the arc's own chat, its root, whatever chat the page was opened from, and clears the box", async () => {
    const gw = start(`?chat=${encodeURIComponent(WORKER)}`);
    await settle();
    const box = document.querySelector(".msg-card") as HTMLElement;
    expect(box.querySelector("h2")?.textContent).toBe("Write to Lead chat");
    const field = box.querySelector(".ans-input") as HTMLInputElement;
    // The box is named by the heading it sits under, the words the person sees.
    expect([field.getAttribute("aria-labelledby"), field.hasAttribute("aria-label"), text("#msg-heading")]).toEqual(["msg-heading", false, "Write to Lead chat"]);
    write(box, "   ");
    expect(statusOf(box)).toBe("Write a message first.");
    expect(sent(gw)).toEqual([]);
    write(box, "Hold the launch until the logo is picked.");
    await settle();
    expect(sent(gw)).toEqual([["chat.send", { sessionKey: LEAD, message: "Hold the launch until the logo is picked.", idempotencyKey: expect.stringMatching(/^arc-live-/) }]]);
    expect(statusOf(box)).toBe("Sent to Lead chat.");
    expect([field.value, field.disabled]).toEqual(["", false]);
    // A second message is its own, never taken for a retry of the first.
    write(box, "And tell me when it is.");
    await settle();
    expect(new Set(sent(gw).map(([, params]) => params.idempotencyKey)).size).toBe(2);
  });

  it("keeps the box in the person's hands while a message goes: read-only, never turned off, and a second Send sends nothing", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const box = document.querySelector(".msg-card") as HTMLElement;
    const field = box.querySelector(".ans-input") as HTMLInputElement;
    const send = box.querySelector(".ans-other button") as HTMLButtonElement;
    write(box, "Hold the launch.");
    expect([field.readOnly, field.disabled, field.getAttribute("aria-disabled"), send.getAttribute("aria-disabled")]).toEqual([true, false, "true", "true"]);
    send.click();
    await settle();
    expect(sent(gw)).toHaveLength(1);
    expect([field.readOnly, field.getAttribute("aria-disabled"), send.getAttribute("aria-disabled")]).toEqual([false, "false", "false"]);
  });

  it("keeps the words and says so when the message could not be sent", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ sendFails: true }));
    await settle();
    const box = document.querySelector(".msg-card") as HTMLElement;
    const field = box.querySelector(".ans-input") as HTMLInputElement;
    write(box, "Hold the launch.");
    await settle();
    expect(gw.request).toHaveBeenCalledWith("chat.send", expect.objectContaining({ sessionKey: LEAD, message: "Hold the launch." }));
    expect(statusOf(box)).toBe("The message could not be sent. Try again.");
    expect([field.value, field.disabled]).toEqual(["Hold the launch.", false]);
  });
});

describe("the way into a chat", () => {
  // Frank, 25 Nov 2026 12:05: a title, a name, a mark is the way into its chat; no separate Open the chat buttons.
  it("opens the chat a name or a mark is about: Running now and the lanes", async () => {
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

describe("Blocked and on hold, and Recently done", () => {
  const WAITING = [
    { id: 9, taskId: "logo", sessionKey: WORKER, note: "Which logo?", label: "designer", divisionId: BRAND, divisionName: "Brand", status: "waiting", urgency: "major", since: NOW - 4 * MIN },
    { id: 21, taskId: "shop-key", sessionKey: LEAD, note: "No key for the shop. Finance has to issue one.", label: "Lead chat", divisionId: null, divisionName: null, status: "blocked", urgency: "major", since: NOW - 20 * MIN },
  ];
  /** An arc where two tasks finished (one of them twice) and the runtime closed a run. */
  function finished() {
    const gw = fakeGateway({ waiting: WAITING });
    gw.journal.unshift(
      entry(14, 0.5, LEAD, "completed", "Run finished", { runtime: true }),
      entry(13, 1, WORKER, "completed", "Logo picked. The wordmark is on the page.", { taskId: "logo" }),
      entry(12, 2, LEAD, "completed", "Brief written.", { taskId: "brief" }),
      entry(11, 3, WORKER, "completed", "Logo drafted.", { taskId: "logo" }),
    );
    return gw;
  }
  const rows = (label: string) =>
    [...document.querySelectorAll(`[aria-label="${label}"] .xr`)].map((row) => [row.querySelector(".xr-title")?.textContent, row.querySelector(".xr-meta")?.textContent, row.querySelector(".xr-when")?.textContent]);
  /** Whether each section's "nothing here" line is hidden. */
  const emptyLines = () => ["Nothing is blocked or on hold.", "Nothing has finished in the last hour."].map((words) => ([...document.querySelectorAll("p.quiet")].find((p) => p.textContent === words) as HTMLElement).hidden);

  it("lists what is held up, the blocked apart from what waits, and what finished, newest first and once a task", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, finished());
    await settle();
    expect(emptyLines()).toEqual([true, true]);
    // The lead chat is in no division: its rows name it alone, with no division word after it.
    expect(rows("Blocked")).toEqual([["No key for the shop.", "Lead chat", "for 20 min"]]);
    expect(rows("On hold")).toEqual([["Which logo?", "designer · Brand", "for 4 min"]]);
    // The runtime's own row is not a task done, and the logo's earlier finish is the same task.
    expect(rows("Recently done")).toEqual([
      ["Logo picked.", "designer · Brand", "1 min ago"],
      ["Brief written.", "Lead chat", "2 min ago"],
    ]);
  });

  // Frank, 25 Nov 2026 15:28: no raw ids. A row whose words carry one goes by its chat's name, said once.
  it("titles a finished task whose note carries a commit by its chat's name, and does not say the name twice", async () => {
    const gw = fakeGateway({ waiting: [] });
    gw.journal.unshift(entry(17, 0.5, WORKER, "completed", "#254 green at edfaa939b3 (runner-3).", { taskId: "ci" }));
    start(`?chat=${encodeURIComponent(LEAD)}`, gw);
    await settle();
    // The whole note is one step away, in the row's detail.
    expect(rows("Recently done")[0]).toEqual(["designer", "Brand", "just now"]);
  });

  // The Arc lead, 25 Nov 2026 16:36: on mai all 14 showed. The newest six show, blocked first, and the rest wait
  // behind a counted "N more" that opens them in place (Frank's list rule).
  it("shows the newest six held up, the blocked first, and opens the rest in place from a counted N more", async () => {
    const held = (i: number, status: string) => ({ ...WAITING[0], id: 100 + i, taskId: `t${i}`, note: `Held ${i}.`, status, since: NOW - (i + 1) * MIN });
    const gw = fakeGateway({ waiting: [held(1, "waiting"), held(2, "blocked"), held(3, "waiting"), held(4, "blocked"), held(5, "waiting"), held(6, "waiting"), held(7, "waiting"), held(8, "blocked"), held(9, "waiting")] });
    start(`?chat=${encodeURIComponent(LEAD)}`, gw);
    await settle();
    const fold = document.querySelector(".xr-fold") as HTMLButtonElement;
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

  it("says so when nothing is held up or finished", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway({ waiting: [] }));
    await settle();
    expect(emptyLines()).toEqual([false, false]);
    expect([(document.querySelector('[aria-label="Blocked"]') as HTMLElement).hidden, (document.querySelector('[aria-label="On hold"]') as HTMLElement).hidden]).toEqual([true, true]);
  });

  // Frank, 25 Nov 2026 12:05: the title is the click into the chat; a press elsewhere on the row opens it in place.
  it("opens a row's chat from its title, and its whole note in place from the rest of the row or its chevron", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, finished());
    await settle();
    const row = document.querySelector('[aria-label="Blocked"] .xr') as HTMLElement;
    const detail = row.querySelector(".xr-detail") as HTMLElement;
    const more = row.querySelector(".xr-more") as HTMLButtonElement;
    // Whether the row is open, as its chevron says (how the detail shows and hides is pulse.css's and openRow's).
    const shown = () => more.getAttribute("aria-expanded");
    expect(shown()).toBe("false");
    // The chevron names the part it opens.
    expect([more.getAttribute("aria-controls"), document.getElementById(detail.id) === detail]).toEqual([detail.id, true]);
    (row.querySelector(".xr-title") as HTMLButtonElement).click();
    expect(gw.openChat.mock.calls).toEqual([[LEAD]]);
    // The title opens the chat and nothing else.
    expect(shown()).toBe("false");
    (row.querySelector(".xr-meta") as HTMLElement).click();
    expect(shown()).toBe("true");
    // jsdom runs no animation, so the detail shows at once.
    expect(detail.hidden).toBe(false);
    expect(detail.querySelector(".xr-note")?.textContent).toBe("No key for the shop. Finance has to issue one.");
    expect(detail.textContent).toContain("Task shop-key");
    more.click();
    expect(shown()).toBe("false");
    more.click();
    expect(shown()).toBe("true");
    expect(gw.openChat).toHaveBeenCalledTimes(1);
    (document.querySelector('[aria-label="Recently done"] .xr-title') as HTMLButtonElement).click();
    expect(gw.openChat.mock.calls.at(-1)).toEqual([WORKER]);
  });

  it("moves a held row's time on with each read, on the same row", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, finished());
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

  it("holds Recently done still while focus is on one of its rows, and draws what finished meanwhile once focus leaves", async () => {
    const gw = finished();
    start(`?chat=${encodeURIComponent(LEAD)}`, gw);
    await settle();
    const done = () => rows("Recently done").map(([title]) => title);
    const more = document.querySelector('[aria-label="Recently done"] .xr-more') as HTMLButtonElement;
    more.focus();
    gw.journal.unshift(entry(15, 0, LEAD, "completed", "Launch page live.", { taskId: "launch" }));
    gw.emit("arc.changed", { what: "journal", rootKey: LEAD, sessionKey: LEAD, divisionIds: [], entry: {} });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(done()).toEqual(["Logo picked.", "Brief written."]);
    const pill = document.querySelector('[aria-label="Recently done"]')?.parentElement?.querySelector(".held-pill") as HTMLButtonElement;
    expect([pill.hidden, pill.textContent]).toEqual([false, "1 new"]);
    more.blur();
    vi.advanceTimersByTime(400);
    expect(done()).toEqual(["Launch page live.", "Logo picked.", "Brief written."]);
    expect(pill.hidden).toBe(true);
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

  it("puts the asker's face on its question, and each running chat's on its row", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    expect(card().querySelector(".who .av img")?.getAttribute("src")).toBe("/__avatars__/main");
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
  // The row's own rules are pinned with Now and Organization alone, so they hold as each other page is built.
  const OTHER_PAGES = /^(activity|records|tasks|decisions)/;
  const nowAndOrg = () => arcLiveScripts().filter((name) => !OTHER_PAGES.test(name));
  const withoutOrg = () => nowAndOrg().filter((name) => name !== "org.js" && name !== "org-tree.js");

  // Frank, 25 Nov 2026: hide the tabs that are not ready, and ship each page as it is built.
  it("shows Now and Organization, the one page built beside it, as one tab stop, and no tab or Coming soon for a page to come", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway(), nowAndOrg());
    await settle();
    expect([row().hidden, row().getAttribute("aria-label")]).toEqual([false, "Arc pages"]);
    expect(tabs().map((tab) => [tab.id, tab.firstChild?.textContent])).toEqual([
      ["tab-now", "Now"],
      ["tab-organization", "Organization"],
    ]);
    for (const id of ["activity", "tasks", "decisions"]) expect([id, document.getElementById(`tab-${id}`), document.getElementById(`panel-${id}`)]).toEqual([id, null, null]);
    expect(document.body.textContent).not.toMatch(/coming soon/i);
    expect(selected()?.id).toBe("tab-now");
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([0, -1]);
    expect(panel("now").contains(document.getElementById("stage"))).toBe(true);
    expect([panel("now").hidden, panel("organization").hidden]).toEqual([false, true]);
    expect([panel("organization").getAttribute("role"), panel("organization").getAttribute("aria-labelledby")]).toEqual(["tabpanel", "tab-organization"]);
  });

  // The Chats page was removed on 16 Dec 2026.
  it("has no Chats page, and an old ?tab=chats link opens on the default page", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}&tab=chats`);
    await settle();
    expect([document.getElementById("tab-chats"), document.getElementById("panel-chats")]).toEqual([null, null]);
    expect(selected()?.id).toBe("tab-now");
    expect(panel("now").hidden).toBe(false);
  });

  // Frank, 17 Dec 2026: "the arc page still has the old inbox too". What waits on him is on the web app's Inbox page.
  it("has no Inbox page, and an old ?tab=inbox or ?entry= link opens on Now", async () => {
    for (const query of ["&tab=inbox", "&entry=req-1", "&tab=inbox&entry=req-1"]) {
      clearArcLiveGlobals();
      start(`?chat=${encodeURIComponent(LEAD)}${query}`);
      await settle();
      expect([query, document.getElementById("tab-inbox"), document.getElementById("panel-inbox")]).toEqual([query, null, null]);
      expect([query, selected()?.id, panel("now").hidden]).toEqual([query, "tab-now", false]);
    }
    expect(["ArcLiveInbox", "ArcLiveInboxEntry", "ArcLiveInboxModel"].filter((name) => name in window)).toEqual([]);
  });

  it("gives every page that is built a tab, in the row's order, each with its own panel", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const ids = tabs().map((tab) => tab.id);
    expect(ids).toEqual(["tab-now", "tab-organization", "tab-activity", "tab-tasks", "tab-decisions"]);
    for (const tab of tabs()) expect(document.getElementById(tab.getAttribute("aria-controls") ?? "")?.getAttribute("aria-labelledby")).toBe(tab.id);
    // Now opens by default.
    expect(selected()?.id).toBe("tab-now");
    expect([panel("now").hidden, panel("organization").hidden]).toEqual([false, true]);
  });

  it("opens Now directly when ?tab=now is requested", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}&tab=now`);
    await settle();
    expect(selected()?.id).toBe("tab-now");
    expect(panel("now").hidden).toBe(false);
  });

  it("has no row when Now is the only page: without the Organization page's script", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway(), withoutOrg());
    await settle();
    expect(row().hidden).toBe(true);
    expect(tabs().map((tab) => tab.id)).toEqual(["tab-now"]);
    expect(document.getElementById("panel-organization")).toBeNull();
    expect(panel("now").hidden).toBe(false);
  });

  it("moves between the tabs with the arrow keys, Home and End, showing each as it goes, round from the last to the first", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway(), nowAndOrg());
    await settle();
    tabs()[0].focus();
    press("ArrowRight");
    expect([document.activeElement?.id, selected()?.id]).toEqual(["tab-organization", "tab-organization"]);
    expect([panel("now").hidden, panel("organization").hidden]).toEqual([true, false]);
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([-1, 0]);
    press("ArrowRight");
    expect([document.activeElement?.id, selected()?.id]).toEqual(["tab-now", "tab-now"]);
    press("ArrowLeft");
    expect(selected()?.id).toBe("tab-organization");
    press("Home");
    expect(selected()?.id).toBe("tab-now");
    press("End");
    expect(selected()?.id).toBe("tab-organization");
  });

  it("opens at the tab its address names, and on Now for a tab it does not know or that is not built", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}&tab=organization`, fakeGateway(), nowAndOrg());
    await settle();
    expect(selected()?.id).toBe("tab-organization");
    expect([panel("now").hidden, panel("organization").hidden]).toEqual([true, false]);
    for (const tab of ["activity", "admin"]) {
      clearArcLiveGlobals();
      start(`?chat=${encodeURIComponent(LEAD)}&tab=${tab}`, fakeGateway(), nowAndOrg());
      await settle();
      expect([tab, selected()?.id, panel("now").hidden]).toEqual([tab, "tab-now", false]);
    }
  });

  // Frank, 25 Nov 2026: both ways. The whole app can be a side panel, with its row, or one page a panel of its own.
  it("shows the page its address names alone, with no row, for single=1", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}&tab=organization&single=1`, fakeGateway(), nowAndOrg());
    await settle();
    expect(row().hidden).toBe(true);
    expect(selected()?.id).toBe("tab-organization");
    expect([panel("now").hidden, panel("organization").hidden]).toEqual([true, false]);
  });

  it("says its view to the page on each change: the arc's chat, the tab when it is not Now, and single=1 when it is alone", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`, fakeGateway(), nowAndOrg());
    await settle();
    expect(gw.setView).not.toHaveBeenCalled();
    tabs()[1].click();
    expect(gw.setView.mock.calls).toEqual([[`chat=${encodeURIComponent(LEAD)}&tab=organization`]]);
    tabs()[0].click();
    expect(gw.setView.mock.calls.at(-1)).toEqual([`chat=${encodeURIComponent(LEAD)}`]);
    // A click on the tab already shown is no change.
    tabs()[0].click();
    expect(gw.setView).toHaveBeenCalledTimes(2);

    // One page alone: another arc chosen there keeps its tab and stays alone when the app opens again.
    clearArcLiveGlobals();
    const alone = start(`?chat=${encodeURIComponent(LEAD)}&tab=organization&single=1`, fakeGateway(), nowAndOrg());
    await settle();
    const select = document.getElementById("arc-select") as HTMLSelectElement;
    select.value = "agent:main:other";
    select.dispatchEvent(new Event("change"));
    expect(alone.setView.mock.calls.at(-1)).toEqual([`chat=${encodeURIComponent("agent:main:other")}&tab=organization&single=1`]);
  });

  // A place (a side panel tab, a window) that remembered the old Inbox tab or one of its entries opens on Now and
  // remembers Now from then on: moved to a page, the old address would open the Inbox page instead of Live arc.
  it("forgets a remembered Inbox tab or entry at once, and keeps a remembered tab that is only hidden for now", async () => {
    for (const [query, kept] of [
      ["&tab=inbox", ""],
      ["&tab=inbox&single=1", "&single=1"],
      ["&entry=req-1", ""],
      ["&tab=inbox&entry=req-1", ""],
    ] as const) {
      clearArcLiveGlobals();
      const gw = start(`?chat=${encodeURIComponent(LEAD)}${query}`);
      await settle();
      expect([query, selected()?.id]).toEqual([query, "tab-now"]);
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
