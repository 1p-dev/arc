import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../gateway/protocol/client-info.js";
import { ARC_RECORDS_LIST_METHOD } from "./records/handler.js";
import { __testing as listTesting } from "./records/list.js";
import {
  appClient,
  ARC_ARC,
  DIVISION,
  fakeCredential,
  fakeSources,
  makeCheckout,
  moveHead,
  PROJECT,
  scpOrigin,
  tempDir,
  write,
} from "./records/records.test-helpers.js";
import type { RecordsSources } from "./records/sources.js";
import { createArcLiveHandlers } from "./rpc.js";
import { backendTool, call, dashboard, DIVISION as TREE_DIVISION, KEYS, liveDeps } from "./rpc.test-helpers.js";

const RECORDS = ARC_RECORDS_LIST_METHOD;

let workspace: string;

/** The answered item with this id. */
function itemOf(answer: { payload: Record<string, unknown> }, id: string) {
  return (answer.payload.items as Array<{ id: string; owner: string | null; summary: string }>).find(
    (i) => i.id === id,
  );
}
let checkout: string;

async function handlersWith(sources: RecordsSources) {
  const { deps } = await liveDeps();
  return createArcLiveHandlers(() => ({ ...deps, records: async () => sources }));
}

beforeEach(() => {
  listTesting.clearCache();
  workspace = tempDir("arc-records-ws-");
  checkout = makeCheckout(path.join(workspace, "arc", "arc-repos", "example-plan-repo"));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("arc.records.list, from the RPC to the items", () => {
  it("answers a project's filed tasks from its record repo's checkout, newest first", async () => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "task" });
    expect(answer.ok).toBe(true);
    expect(answer.payload).toEqual({
      ok: true,
      total: 2,
      totals: { "example-org/arc-records": 2 },
      truncated: false,
      // Where each task's filed status puts it, and each division's count (A-1126-23).
      sections: { open: 1, waiting: 0, blocked: 0, done: 1 },
      divisions: { [DIVISION]: 2 },
      items: [
        {
          id: "T-38349ddb27c2",
          kind: "task",
          title: "Read an arc's filed tasks",
          status: "open",
          owner: "arc-runtime-000000000000 manager",
          division: DIVISION,
          date: "2026-11-23",
          summary: "The org view's Tasks tab lists an arc's filed tasks.",
          file: `${DIVISION}/tasks/T-38349ddb27c2-read-records.md`,
          url: `https://github.com/example-org/arc-records/blob/main/${DIVISION}/tasks/T-38349ddb27c2-read-records.md`,
          partOf: "T-6a4f7e1c4a04",
          source: { repo: "example-org/arc-records", name: "arc-records" },
          section: "open",
        },
        expect.objectContaining({ id: "T-0123456789ab", status: "done", date: "2026-10-01", section: "done" }),
      ],
    });
  });

  it("answers decisions for kind decision, and filters by division, status and limit", async () => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const decisions = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "decision" });
    expect((decisions.payload.items as Array<{ id: string; status: string }>).map((i) => [i.id, i.status])).toEqual([
      ["D-004d51d6b7c2", "decided"],
    ]);
    const done = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "task", status: "done" });
    expect((done.payload.items as Array<{ id: string }>).map((i) => i.id)).toEqual(["T-0123456789ab"]);
    const other = await call(handlers, RECORDS, {
      sessionKey: KEYS.main,
      kind: "task",
      division: TREE_DIVISION,
    });
    expect(other.payload.items).toEqual([]);
    const one = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "task", limit: 1 });
    expect(one.payload).toMatchObject({ ok: true, truncated: true });
    expect(one.payload.items).toHaveLength(1);
  });

  it("builds each url from the memory space's facts, never the checkout's origin", async () => {
    makeCheckout(checkout, { url: "https://github.com/EXAMPLE-ORG/Arc-Records.git" });
    const handlers = await handlersWith(
      fakeSources({
        workspaces: { [PROJECT]: [workspace] },
        repositories: { [PROJECT]: [{ ...ARC_ARC, branch: null }] },
      }),
    );
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "decision" });
    expect((answer.payload.items as Array<{ url: string }>)[0]?.url).toBe(
      `https://github.com/example-org/arc-records/blob/HEAD/${DIVISION}/decisions/D-004d51d6b7c2-records-are-local.md`,
    );
  });

  it("keeps the parsed list until HEAD moves", async () => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "decision" });
    const file = path.join(checkout, DIVISION, "decisions", "D-004d51d6b7c2-records-are-local.md");
    fs.writeFileSync(file, "# Changed after the first read\n");
    const kept = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "decision" });
    expect((kept.payload.items as Array<{ title: string }>)[0]?.title).toBe("Records are read locally");
    moveHead(checkout, "b".repeat(40));
    const moved = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "decision" });
    expect((moved.payload.items as Array<{ title: string }>)[0]?.title).toBe("Changed after the first read");
  });

  it("answers no_record_repo when no workspace of the project holds a matching checkout", async () => {
    makeCheckout(checkout, { url: scpOrigin("someone/else.git") });
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "task" });
    expect(answer.payload).toMatchObject({ ok: false, code: "no_record_repo" });
  });

  it("looks past a workspace whose folder is gone", async () => {
    const gone = path.join(workspace, "no-such-folder");
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [gone, workspace] } }));
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "decision" });
    expect(answer.payload).toMatchObject({ ok: true });
  });

  it("answers unknown_session for a chat the catalogue does not hold, reading nothing", async () => {
    const sources = fakeSources({ workspaces: { [PROJECT]: [workspace] } });
    const handlers = await handlersWith(sources);
    const answer = await call(handlers, RECORDS, { sessionKey: "agent:main:nobody", kind: "task" });
    expect(answer.payload).toMatchObject({ ok: false, code: "unknown_session" });
    expect(sources.reads).toEqual([]);
  });

  it.each([
    ["no kind", { sessionKey: KEYS.main }],
    ["another kind", { sessionKey: KEYS.main, kind: "request" }],
    ["a parameter it does not take", { sessionKey: KEYS.main, kind: "task", path: "/etc" }],
    ["a limit past the ceiling", { sessionKey: KEYS.main, kind: "task", limit: 1_001 }],
    ["an empty division", { sessionKey: KEYS.main, kind: "task", division: "" }],
  ])("refuses %s as an invalid request", async (_what, params) => {
    const sources = fakeSources({ workspaces: { [PROJECT]: [workspace] } });
    const answer = await call(await handlersWith(sources), RECORDS, params);
    expect(answer.ok).toBe(false);
    expect(sources.reads).toEqual([]);
  });
});

describe("arc.records.list: trust's conditions", () => {
  it("(b) matches an origin that carries a token by owner and repo, and never answers the URL or the token", async () => {
    const planted = fakeCredential("origin");
    const userinfo = ["x-access-token", planted].join(":");
    makeCheckout(checkout, { url: `https://${userinfo}@github.com/example-org/arc-records.git` });
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "task" });
    expect(answer.payload).toMatchObject({ ok: true });
    const wire = JSON.stringify(answer);
    expect(wire).not.toContain(planted);
    expect(wire).not.toContain("x-access-token");
  });

  it("(c) masks a stored secret a record quotes, in the summary and every header field", async () => {
    const quoted = fakeCredential("stored");
    makeCheckout(checkout, {
      files: {
        [`${DIVISION}/tasks/T-aaaaaaaaaaaa-leak.md`]: `# Rotate ${quoted}\n\n**Owner:** ${quoted}\n**Status:** open\n**Waits on:** ${quoted}\n\nThe key ${quoted} was pasted here.\n`,
      },
    });
    const handlers = await handlersWith(
      fakeSources({ workspaces: { [PROJECT]: [workspace] }, secrets: [{ name: "OPENAI", value: quoted }] }),
    );
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "task" });
    expect(JSON.stringify(answer)).not.toContain(quoted);
    expect(itemOf(answer, "T-aaaaaaaaaaaa")).toEqual(
      expect.objectContaining({
        title: "Rotate [masked]",
        owner: "[masked]",
        waitsOn: "[masked]",
        summary: "The key [masked] was pasted here.",
      }),
    );
  });

  it("(c) masks a stored secret that markdown marks or the summary's cut would otherwise hide", async () => {
    // Underscores and asterisks are markdown marks the parse drops, and a long first paragraph is cut near 200 characters.
    const quoted = ["tok", "en", "with", "underscores", "0123456789"].join("_");
    const padding = "word ".repeat(37);
    makeCheckout(checkout, {
      files: {
        [`${DIVISION}/tasks/T-bbbbbbbbbbbb-marks.md`]: `# T\n\n**Owner:** **${quoted}**\n\n${padding}${quoted} and more text after it.\n`,
      },
    });
    const handlers = await handlersWith(
      fakeSources({ workspaces: { [PROJECT]: [workspace] }, secrets: [{ name: "STORED", value: quoted }] }),
    );
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "task" });
    const wire = JSON.stringify(answer);
    expect(wire).not.toContain(quoted);
    expect(wire).not.toContain(quoted.replaceAll("_", ""));
    expect(wire).not.toContain(quoted.slice(0, 12));
    expect(itemOf(answer, "T-bbbbbbbbbbbb")).toEqual(expect.objectContaining({ owner: "[masked]" }));
    expect(itemOf(answer, "T-bbbbbbbbbbbb")?.summary).toContain("[masked]");
  });

  it("(c) does not answer a list kept from before a secret was stored", async () => {
    const quoted = fakeCredential("later");
    makeCheckout(checkout, {
      files: { [`${DIVISION}/tasks/T-cccccccccccc-later.md`]: `# T\n\n**Owner:** _${quoted}_\n` },
    });
    const before = await call(await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } })), RECORDS, {
      sessionKey: KEYS.main,
      kind: "task",
    });
    expect(before.payload).toMatchObject({ ok: true });
    const after = await call(
      await handlersWith(
        fakeSources({ workspaces: { [PROJECT]: [workspace] }, secrets: [{ name: "LATER", value: quoted }] }),
      ),
      RECORDS,
      { sessionKey: KEYS.main, kind: "task" },
    );
    expect(itemOf(after, "T-cccccccccccc")).toEqual(expect.objectContaining({ owner: "[masked]" }));
  });

  it.each([
    ["an agent's tool (any agent, a sandboxed or public one included)", backendTool],
    [
      "an agent's tool connection under the agent display name",
      {
        connect: {
          client: {
            id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
            version: "4.0.40",
            platform: "test",
            mode: GATEWAY_CLIENT_MODES.BACKEND,
            displayName: "agent",
          },
        },
      },
    ],
    [
      "a local runtime capability",
      {
        connect: {
          client: { id: GATEWAY_CLIENT_IDS.CLI, version: "1", platform: "test", mode: GATEWAY_CLIENT_MODES.CLI },
        },
        internal: { localRuntimeCapability: true },
      },
    ],
    ["a project's app that names no project", appClient({ source: "project" })],
    ["a request with no connection", null],
  ])("(d) refuses %s before it reads anything", async (_who, client) => {
    const sources = fakeSources({ workspaces: { [PROJECT]: [workspace] } });
    const answer = await call(await handlersWith(sources), RECORDS, { sessionKey: KEYS.main, kind: "task" }, client);
    expect(answer.ok).toBe(false);
    expect(answer.error.message).toContain("operator's own connection");
    expect(sources.reads).toEqual([]);
  });

  it.each([
    ["the installation's own app (the org view, arc-live)", appClient({ source: "arc" })],
    ["an app of the chat's own project", appClient({ source: "project", projectId: PROJECT })],
  ])("(d) answers %s", async (_who, client) => {
    const sources = fakeSources({ workspaces: { [PROJECT]: [workspace] } });
    const answer = await call(await handlersWith(sources), RECORDS, { sessionKey: KEYS.main, kind: "task" }, client);
    expect(answer.payload).toMatchObject({ ok: true });
  });

  it("(d) refuses an app of another project before it reads anything", async () => {
    const sources = fakeSources({ workspaces: { [PROJECT]: [workspace], "proj-b": [workspace] } });
    const answer = await call(
      await handlersWith(sources),
      RECORDS,
      { sessionKey: KEYS.main, kind: "task" },
      appClient({ source: "project", projectId: "proj-b" }),
    );
    expect(answer.ok).toBe(false);
    expect(answer.error.message).toContain("another project");
    expect(sources.reads).toEqual([]);
  });

  it("(d) answers the operator's own page", async () => {
    const sources = fakeSources({ workspaces: { [PROJECT]: [workspace] } });
    const answer = await call(await handlersWith(sources), RECORDS, { sessionKey: KEYS.main, kind: "task" }, dashboard);
    expect(answer.payload).toMatchObject({ ok: true });
  });

  it("(d) refuses a checkout inside a protected gateway path", async () => {
    const sources = fakeSources({
      workspaces: { [PROJECT]: [workspace] },
      protectedPaths: [path.join(workspace, "arc")],
    });
    const answer = await call(await handlersWith(sources), RECORDS, { sessionKey: KEYS.main, kind: "task" });
    expect(answer.payload).toMatchObject({ ok: false, code: "protected_path" });
  });

  it("(e) never reads another project's checkout", async () => {
    const own = tempDir("arc-records-own-");
    try {
      const sources = fakeSources({
        projectOf: { [KEYS.main]: "proj-b" },
        repositories: { "proj-b": [ARC_ARC] },
        // The checkout is in proj-a's workspace; proj-b's own workspace holds none.
        workspaces: { [PROJECT]: [workspace], "proj-b": [own] },
      });
      const answer = await call(await handlersWith(sources), RECORDS, { sessionKey: KEYS.main, kind: "task" });
      expect(answer.payload).toMatchObject({ ok: false, code: "no_record_repo" });
      expect(sources.reads).toEqual(["proj-b"]);
    } finally {
      fs.rmSync(own, { recursive: true, force: true });
    }
  });

  it("(e) refuses a checkout root symlinked outside the workspace", async () => {
    const outside = tempDir("arc-records-outside-");
    try {
      makeCheckout(path.join(outside, "example-plan-repo"));
      fs.rmSync(checkout, { recursive: true, force: true });
      fs.symlinkSync(path.join(outside, "example-plan-repo"), checkout);
      const answer = await call(await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } })), RECORDS, {
        sessionKey: KEYS.main,
        kind: "task",
      });
      expect(answer.payload).toMatchObject({ ok: false, code: "no_record_repo" });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

// A-1125-60 (25 Nov 2026): mai's record repo holds ~3,070 decisions, and the newest 1000 held only 48 of the asking
// arc's own 174. The arc's own division and those below it come first now, and the page is read a page at a time.
describe("arc.records.list a page at a time, the asking arc's own first", () => {
  // The test tree's division (`rpc.test-helpers.ts`); the checkout's own decision, D-004d51d6b7c2 of 2026-11-23, is
  // in a division the tree does not hold.

  beforeEach(() => {
    // Older than the decision elsewhere, in the asking arc's own division.
    write(
      path.join(checkout, TREE_DIVISION, "decisions", "D-0aaaaaaaaaaa-own-and-older.md"),
      "# The arc's own, older\n\n**Date:** 2026-10-01\n",
    );
  });

  const ids = (answer: { payload: Record<string, unknown> }) =>
    (answer.payload.items as Array<{ id: string }>).map((item) => item.id);

  it("answers the asking chat's own division first, then the rest, each newest first", async () => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    // A worker in the division, and the main chat, whose own is the arc's top division.
    for (const sessionKey of [KEYS.w1, KEYS.main]) {
      const answer = await call(handlers, RECORDS, { sessionKey, kind: "decision" });
      expect(ids(answer), sessionKey).toEqual(["D-0aaaaaaaaaaa", "D-004d51d6b7c2"]);
      expect(answer.payload).toMatchObject({ ok: true, total: 2, truncated: false });
    }
  });

  it("keeps date order when one division is asked for", async () => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.w1, kind: "decision", division: TREE_DIVISION });
    expect(ids(answer)).toEqual(["D-0aaaaaaaaaaa"]);
  });

  it("answers a page from offset, with the total and whether more follow", async () => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const first = await call(handlers, RECORDS, { sessionKey: KEYS.w1, kind: "decision", limit: 1 });
    expect(ids(first)).toEqual(["D-0aaaaaaaaaaa"]);
    expect(first.payload).toMatchObject({ total: 2, truncated: true });
    const second = await call(handlers, RECORDS, { sessionKey: KEYS.w1, kind: "decision", limit: 1, offset: 1 });
    expect(ids(second)).toEqual(["D-004d51d6b7c2"]);
    expect(second.payload).toMatchObject({ total: 2, truncated: false });
    const past = await call(handlers, RECORDS, { sessionKey: KEYS.w1, kind: "decision", offset: 2 });
    expect(past.payload).toMatchObject({ ok: true, items: [], total: 2, truncated: false });
  });

  it.each([
    ["a negative offset", -1],
    ["a fractional offset", 1.5],
    ["an offset past the ceiling", 100_001],
    ["an offset that is not a number", "2"],
  ])("refuses %s", async (_what, offset) => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.w1, kind: "decision", offset });
    expect(answer.ok).toBe(false);
  });

  // A-1125-60: one repo's records alone, by `owner/name`; nothing that could step out of either.
  it.each([
    ["a repo with no owner", "example-plan-repo"],
    ["a repo of dots", "1p-dev/.."],
    ["a path", "example-org/arc-records/decisions"],
    ["a repo that is not text", 7],
  ])("refuses %s as the repo", async (_what, repo) => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.w1, kind: "decision", repo });
    expect(answer.ok).toBe(false);
  });

  // A-1126-12: Decisions reads its questions whole and its settled a page at a time, plain newest first.
  it("answers plain newest first when asked, the asking chat's own no longer first", async () => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.w1, kind: "decision", order: "newest" });
    expect(ids(answer)).toEqual(["D-004d51d6b7c2", "D-0aaaaaaaaaaa"]);
  });

  it("keeps only the open decisions, or only the settled, and stamps each", async () => {
    write(
      path.join(checkout, TREE_DIVISION, "decisions", "D-0bbbbbbbbbbb-asked.md"),
      "# Asked\n\n**Date:** 2026-11-02\n**Status:** proposed\n",
    );
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const open = await call(handlers, RECORDS, { sessionKey: KEYS.w1, kind: "decision", open: true });
    expect([ids(open), open.payload.total]).toEqual([["D-0bbbbbbbbbbb"], 1]);
    expect((open.payload.items as Array<{ open: boolean }>)[0].open).toBe(true);
    const settled = await call(handlers, RECORDS, {
      sessionKey: KEYS.w1,
      kind: "decision",
      open: false,
      order: "newest",
    });
    expect([ids(settled), settled.payload.total]).toEqual([["D-004d51d6b7c2", "D-0aaaaaaaaaaa"], 2]);
  });

  it.each([
    ["an order it does not know", { order: "oldest" }],
    ["an order that is not text", { order: 1 }],
    ["open that is not true or false", { open: "true" }],
    ["open with kind task", { kind: "task", open: true }],
  ])("refuses %s", async (_what, extra) => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.w1, kind: "decision", ...extra });
    expect(answer.ok).toBe(false);
  });

  // A-1126-23: Tasks reads its tasks by section, by the ids the journal names, and by the words searched.
  it.each([
    ["a section with kind decision", { section: ["open"] }],
    ["a section it does not know", { kind: "task", section: ["running"] }],
    ["an empty section list", { kind: "task", section: [] }],
    ["a section that is not a list", { kind: "task", section: "open" }],
    ["ids that are not a list", { ids: "D-004d51d6b7c2" }],
    ["an id that is no record id", { ids: ["../etc"] }],
    ["more ids than a read takes", { ids: Array.from({ length: 501 }, (_, i) => `T-${String(i).padStart(12, "0")}`) }],
    ["text that is not words", { text: 7 }],
    ["text past its cap", { text: "w".repeat(201) }],
  ])("refuses %s", async (_what, extra) => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.w1, kind: "decision", ...extra });
    expect(answer.ok).toBe(false);
  });

  it("answers tasks by section with each section's count, and by id", async () => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const all = await call(handlers, RECORDS, { sessionKey: KEYS.w1, kind: "task", order: "newest" });
    const sections = all.payload.sections as Record<string, number>;
    expect(Object.keys(sections).toSorted()).toEqual(["blocked", "done", "open", "waiting"]);
    const done = await call(handlers, RECORDS, {
      sessionKey: KEYS.w1,
      kind: "task",
      section: ["done"],
      order: "newest",
    });
    expect((done.payload.items as Array<{ section: string }>).every((item) => item.section === "done")).toBe(true);
    expect(done.payload.total).toBe(sections.done);
    const first = (all.payload.items as Array<{ id: string }>)[0].id;
    const named = await call(handlers, RECORDS, { sessionKey: KEYS.w1, kind: "task", ids: [first] });
    expect((named.payload.items as Array<{ id: string }>).map((item) => item.id)).toEqual([first]);
  });

  it("answers the one repo asked for, and nothing for another", async () => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const own = await call(handlers, RECORDS, {
      sessionKey: KEYS.w1,
      kind: "decision",
      repo: "example-org/arc-records",
    });
    expect(own.payload).toMatchObject({ ok: true, totals: { "example-org/arc-records": 2 } });
    const other = await call(handlers, RECORDS, {
      sessionKey: KEYS.w1,
      kind: "decision",
      repo: "example-org/other-records",
    });
    expect(other.payload).toMatchObject({ ok: true, items: [], total: 0 });
  });
});
