import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __testing as listTesting, listRecords, type RecordsAnswer } from "./list.js";
import { isOpenDecision } from "./open-decisions.js";
import { fakeSources, makeCheckout, PROJECT, scpOrigin, tempDir, write } from "./records.test-helpers.js";

/**
 * A-1126-12: Live arc's Decisions reads its questions whole and its settled decisions 24 at a time. So the feed says
 * of each decision whether it is still open (the one place the rule lives), keeps only the open or only the settled
 * when asked, and answers plain newest first when asked, with `total` and `totals` counting what it kept.
 */

const decision = (title: string, day: string, status?: string) =>
  `# ${title}\n\n**Date:** ${day}\n**Decided by:** Frank\n${status ? `**Status:** ${status}\n` : ""}`;
const OWN = "arc-abcdef012345";
const OTHER = "arc-ui-abcdef012345";

let workspace = "";

beforeEach(() => {
  listTesting.clearCache();
  workspace = tempDir("arc-records-open-");
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const okOf = (answer: RecordsAnswer) => {
  if (!answer.ok) {
    throw new Error(`refused: ${answer.code}`);
  }
  return answer;
};

const ask = (extra: Partial<Parameters<typeof listRecords>[0]> = {}) =>
  listRecords(
    { projectId: PROJECT, kind: "decision", limit: 1000, offset: 0, ...extra },
    fakeSources({
      workspaces: { [PROJECT]: [workspace] },
      repositories: { [PROJECT]: [{ owner: "example-org", repo: "arc-records", branch: "main" }] },
    }),
  );

describe("whether a decision is open", () => {
  it.each([
    ["open", true],
    ["proposed", true],
    ["proposed, day 2", true],
    ["pending", true],
    ["draft", true],
    ["undecided", true],
    ["not decided", true],
    ["under discussion", true],
    ["in discussion", true],
    ["decided", false],
    ["superseded", false],
    ["openly decided", false],
    ["", false],
    [null, false],
  ])("%j is open: %s", (status, open) => {
    expect(isOpenDecision(status)).toBe(open);
  });
});

describe("arc.records.list's open decisions and plain newest first, one repo", () => {
  beforeEach(() => {
    makeCheckout(path.join(workspace, "example-plan-repo"), {
      url: scpOrigin("example-org/arc-records.git"),
      files: {
        [`${OTHER}/decisions/D-aaaa00000001-newest-settled.md`]: decision("Newest settled", "2026-11-26"),
        [`${OTHER}/decisions/D-aaaa00000002-asked.md`]: decision("Asked", "2026-11-25", "Proposed"),
        [`${OWN}/decisions/D-aaaa00000003-own-older.md`]: decision("Own older", "2026-11-20"),
        [`${OWN}/decisions/D-aaaa00000004-own-open.md`]: decision("Own open", "2026-11-01", "open"),
        [`${OTHER}/decisions/D-aaaa00000005-oldest.md`]: decision("Oldest", "2026-10-01", "superseded"),
      },
    });
  });

  it("stamps every decision open or not, and keeps only the open or only the settled when asked", async () => {
    const all = okOf(await ask());
    expect(all.items.map((item) => [item.title, item.open])).toEqual([
      ["Newest settled", false],
      ["Asked", true],
      ["Own older", false],
      ["Own open", true],
      ["Oldest", false],
    ]);
    const open = okOf(await ask({ open: true }));
    expect([open.items.map((item) => item.title), open.total, open.truncated]).toEqual([
      ["Asked", "Own open"],
      2,
      false,
    ]);
    const settled = okOf(await ask({ open: false, limit: 2 }));
    expect([settled.items.map((item) => item.title), settled.total, settled.truncated]).toEqual([
      ["Newest settled", "Own older"],
      3,
      true,
    ]);
    const next = okOf(await ask({ open: false, limit: 2, offset: 2 }));
    expect([next.items.map((item) => item.title), next.truncated]).toEqual([["Oldest"], false]);
  });

  it("puts the asking arc's own divisions first, unless asked for plain newest first", async () => {
    const rankOf = (division: string) => (division === OWN ? 0 : 1);
    expect(okOf(await ask({ rankOf, open: false })).items.map((item) => item.title)).toEqual([
      "Own older",
      "Newest settled",
      "Oldest",
    ]);
    expect(okOf(await ask({ rankOf, newest: true, open: false })).items.map((item) => item.title)).toEqual([
      "Newest settled",
      "Own older",
      "Oldest",
    ]);
  });

  it("stamps no task, and keeps no task when asked for open or settled decisions", async () => {
    makeCheckout(path.join(workspace, "example-plan-repo"), { url: scpOrigin("example-org/arc-records.git") });
    const tasks = okOf(await ask({ kind: "task" }));
    expect(tasks.items.length).toBeGreaterThan(0);
    expect(tasks.items.every((item) => !("open" in item))).toBe(true);
    expect(okOf(await ask({ kind: "task", open: true })).items).toEqual([]);
  });
});

describe("arc.records.list's open decisions over several repos", () => {
  it("counts each repo's kept decisions in totals, and a repo tab reads its own settled a page at a time", async () => {
    write(
      path.join(workspace, "arc", "ARC.md"),
      [
        "<!-- records-repos -->",
        "- Arc: `example-org/arc-records`",
        "- Company: `example-org/company-records`",
        "",
      ].join("\n"),
    );
    makeCheckout(path.join(workspace, "arc", "arc-repos", "example-plan-repo"), {
      url: scpOrigin("example-org/arc-records.git"),
      files: {
        [`${OWN}/decisions/D-bbbb00000001-arc-a.md`]: decision("Arc A", "2026-11-26"),
        [`${OWN}/decisions/D-bbbb00000002-arc-b.md`]: decision("Arc B", "2026-11-24"),
        [`${OWN}/decisions/D-bbbb00000003-arc-q.md`]: decision("Arc question", "2026-11-23", "pending"),
      },
    });
    makeCheckout(path.join(workspace, "arc", "arc-repos", "example-other-repo"), {
      url: scpOrigin("example-org/company-records.git"),
      files: { ["decisions/D-cccc00000001-co.md"]: decision("Company", "2026-11-25") },
    });
    const settled = okOf(await ask({ open: false, newest: true, limit: 2 }));
    expect([settled.items.map((item) => item.title), settled.total, settled.totals]).toEqual([
      ["Arc A", "Company"],
      3,
      { "example-org/arc-records": 2, "example-org/company-records": 1 },
    ]);
    const tab = okOf(await ask({ open: false, newest: true, limit: 1, offset: 1, repo: "example-org/arc-records" }));
    expect([tab.items.map((item) => item.title), tab.total]).toEqual([["Arc B"], 2]);
    const open = okOf(await ask({ open: true, newest: true }));
    expect(open.items.map((item) => [item.title, item.open, item.source.name])).toEqual([
      ["Arc question", true, "Arc"],
    ]);
  });

  it("anchors year-less file-name days to each file's mtime through the full list path", async () => {
    const checkout = path.join(workspace, "example-plan-repo");
    makeCheckout(checkout, {
      url: scpOrigin("example-org/arc-records.git"),
      files: {
        [`${OWN}/decisions/D-1125-prior-year.md`]: "# Prior year\n\nSettled in prose.\n",
        [`${OWN}/decisions/D-1228-newer.md`]: "# Newer\n\nSettled in prose.\n",
      },
    });
    const nov25Prior = new Date("2025-11-25T12:00:00Z");
    const dec28Cur = new Date("2026-12-28T12:00:00Z");
    fs.utimesSync(path.join(checkout, OWN, "decisions", "D-1125-prior-year.md"), nov25Prior, nov25Prior);
    fs.utimesSync(path.join(checkout, OWN, "decisions", "D-1228-newer.md"), dec28Cur, dec28Cur);
    const listed = okOf(await ask({ newest: true }));
    expect(listed.items.map((item) => [item.title, item.date])).toEqual([
      ["Newer", "2026-12-28"],
      ["Prior year", "2025-11-25"],
    ]);
  });
});
