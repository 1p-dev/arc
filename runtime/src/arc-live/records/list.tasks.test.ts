import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __testing as listTesting, listRecords, type RecordsAnswer } from "./list.js";
import { fakeSources, makeCheckout, PROJECT, scpOrigin, tempDir, write } from "./records.test-helpers.js";
import { taskSectionOf } from "./task-sections.js";

/**
 * A-1126-23: Live arc's Tasks reads its open and done tasks a page at a time. So the feed says where each task's
 * filed status puts it (the one place that rule lives), keeps the sections, ids and words asked for, and counts each
 * section and each division, so the page shows its counts and its Division choice without reading every task.
 */

const task = (title: string, day: string, status: string, owner = "Frank") =>
  `# ${title}\n\n**Owner:** ${owner}\n**Status:** ${status}\n**Raised:** ${day}\n`;
const UI = "arc-ui-abcdef012345";
const RUNTIME = "arc-runtime-000000000000";

let workspace = "";

beforeEach(() => {
  listTesting.clearCache();
  workspace = tempDir("arc-records-tasks-");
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
    { projectId: PROJECT, kind: "task", limit: 1000, offset: 0, newest: true, ...extra },
    fakeSources({
      workspaces: { [PROJECT]: [workspace] },
      repositories: { [PROJECT]: [{ owner: "example-org", repo: "arc-records", branch: "main" }] },
    }),
  );

describe("where a filed task's status puts it", () => {
  it.each([
    ["active", "open"],
    ["in progress", "open"],
    ["running", "open"],
    ["planned", "open"],
    ["", "open"],
    [null, "open"],
    ["waiting", "waiting"],
    ["on hold", "waiting"],
    ["queued behind t-1", "waiting"],
    ["blocked", "blocked"],
    ["failed", "blocked"],
    ["done", "done"],
    ["merged, day 2", "done"],
    ["stopped (closed 26 nov 2026 by the arc lead)", "done"],
    ["superseded", "done"],
  ])("%j is %s", (status, section) => {
    expect(taskSectionOf(status)).toBe(section);
  });
});

describe("arc.records.list's tasks by section, id and words, one repo", () => {
  beforeEach(() => {
    makeCheckout(path.join(workspace, "example-plan-repo"), {
      url: scpOrigin("example-org/arc-records.git"),
      files: {
        [`${UI}/tasks/T-aaaa00000001-newest-open.md`]: task("Newest open", "2026-11-26", "active"),
        [`${UI}/tasks/T-aaaa00000002-waits.md`]: task("Waits on review", "2026-11-25", "waiting"),
        [`${RUNTIME}/tasks/T-aaaa00000003-stuck.md`]: task(
          "Stuck on the disk",
          "2026-11-24",
          "blocked",
          `${RUNTIME} manager`,
        ),
        [`${RUNTIME}/tasks/T-aaaa00000004-older-open.md`]: task("Older open", "2026-11-20", "in progress"),
        [`${UI}/tasks/T-aaaa00000005-done.md`]: task("Shipped it", "2026-11-19", "done"),
        [`${UI}/tasks/T-aaaa00000006-closed.md`]: task(
          "Closed by the pass",
          "2026-11-18",
          "stopped (closed 26 Nov 2026)",
        ),
      },
    });
  });

  it("stamps each task with its section, and counts each section and each division of what it kept", async () => {
    const all = okOf(await ask());
    expect(all.items.map((item) => [item.title, item.section])).toEqual([
      ["Newest open", "open"],
      ["Waits on review", "waiting"],
      ["Stuck on the disk", "blocked"],
      ["Older open", "open"],
      ["Shipped it", "done"],
      ["Closed by the pass", "done"],
    ]);
    expect(all.items.every((item) => !("open" in item))).toBe(true);
    expect([all.sections, all.divisions]).toEqual([
      { open: 2, waiting: 1, blocked: 1, done: 2 },
      { [UI]: 4, [RUNTIME]: 2 },
    ]);
  });

  it("keeps the sections asked for, a page at a time, the counts still every section's", async () => {
    const open = okOf(await ask({ sections: ["open"], limit: 1 }));
    expect([open.items.map((item) => item.title), open.total, open.truncated, open.sections]).toEqual([
      ["Newest open"],
      2,
      true,
      { open: 2, waiting: 1, blocked: 1, done: 2 },
    ]);
    const under = okOf(await ask({ sections: ["waiting", "blocked"] }));
    expect(under.items.map((item) => item.title)).toEqual(["Waits on review", "Stuck on the disk"]);
  });

  it("keeps the records with the ids asked for, whatever their section", async () => {
    const named = okOf(await ask({ ids: ["T-aaaa00000005", "T-aaaa00000002", "T-ffff00000000"] }));
    expect(named.items.map((item) => item.title)).toEqual(["Waits on review", "Shipped it"]);
  });

  it("searches the title, the owner as the page shows it, and the id, case-folded, and counts what it found", async () => {
    expect(okOf(await ask({ text: "older" })).items.map((item) => item.title)).toEqual(["Older open"]);
    // The owner `arc-runtime-000000000000 manager` reads "Arc runtime manager" on the page.
    expect(okOf(await ask({ text: "runtime manager" })).items.map((item) => item.title)).toEqual(["Stuck on the disk"]);
    expect(okOf(await ask({ text: "t-aaaa00000006" })).items.map((item) => item.title)).toEqual(["Closed by the pass"]);
    // The counts are of what the search found, every section's ("Shipped it" holds no "o").
    const found = okOf(await ask({ text: "o", sections: ["done"] }));
    expect([found.items.map((item) => item.title), found.sections]).toEqual([
      ["Closed by the pass"],
      { open: 2, waiting: 1, blocked: 1, done: 1 },
    ]);
    // The Division choice still lists every division, whatever is searched.
    expect(okOf(await ask({ text: "nothing like this" })).divisions).toEqual({ [UI]: 4, [RUNTIME]: 2 });
  });

  it("searches a task with no title line by the summary its row is titled by", async () => {
    write(
      path.join(workspace, "example-plan-repo", UI, "tasks", "T-aaaa00000007-untitled.md"),
      "**Status:** open\n\nRotate the deploy key before Friday.\n",
    );
    expect(okOf(await ask({ text: "deploy key" })).items.map((item) => item.id)).toEqual(["T-aaaa00000007"]);
  });

  it("keeps one division's tasks, its counts by section that division's", async () => {
    const runtime = okOf(await ask({ division: RUNTIME }));
    expect([runtime.items.map((item) => item.title), runtime.sections]).toEqual([
      ["Stuck on the disk", "Older open"],
      { open: 1, waiting: 0, blocked: 1, done: 0 },
    ]);
  });

  it("includes date-prefixed task files, keeps same-day tasks apart, and filters by their ids", async () => {
    write(
      path.join(
        workspace,
        "example-plan-repo",
        RUNTIME,
        "tasks",
        "T-1201-confirm-places-test-mock-missing-store-export.md",
      ),
      task("Fix confirm-places mock", "2026-12-01", "open"),
    );
    write(
      path.join(workspace, "example-plan-repo", RUNTIME, "tasks", "T-261201-first.md"),
      task("First same-day", "2026-12-01", "open"),
    );
    write(
      path.join(workspace, "example-plan-repo", RUNTIME, "tasks", "T-261201-second.md"),
      task("Second same-day", "2026-12-01", "open"),
    );
    const named = okOf(
      await ask({
        ids: ["T-1201-confirm-places-test-mock-missing-store-export", "T-261201-first", "T-261201-second"],
      }),
    );
    expect(named.items.map((item) => item.id).toSorted()).toEqual([
      "T-1201-confirm-places-test-mock-missing-store-export",
      "T-261201-first",
      "T-261201-second",
    ]);
  });
});

describe("arc.records.list's task counts over several repos", () => {
  it("adds each repo's sections and divisions, and pages their tasks together", async () => {
    write(
      path.join(workspace, "arc", "ARC.md"),
      [
        "<!-- records-repos -->",
        "- Arc: `example-org/arc-records`",
        "- Company: `example-org/company-records` `acme-abcdef012345`",
        "",
      ].join("\n"),
    );
    makeCheckout(path.join(workspace, "arc", "arc-repos", "example-plan-repo"), {
      url: scpOrigin("example-org/arc-records.git"),
      files: {
        [`${UI}/tasks/T-bbbb00000001-a.md`]: task("Arc open", "2026-11-26", "active"),
        [`${UI}/tasks/T-bbbb00000002-b.md`]: task("Arc done", "2026-11-20", "done"),
      },
    });
    makeCheckout(path.join(workspace, "arc", "arc-repos", "example-other-repo"), {
      url: scpOrigin("example-org/company-records.git"),
      files: { ["acme-abcdef012345/tasks/T-cccc00000001-c.md"]: task("Company open", "2026-11-25", "open") },
    });
    const open = okOf(await ask({ sections: ["open"], limit: 1 }));
    expect([open.items.map((item) => item.title), open.total, open.sections, open.divisions]).toEqual([
      ["Arc open"],
      2,
      { open: 2, waiting: 0, blocked: 0, done: 1 },
      { [UI]: 2, "acme-abcdef012345": 1 },
    ]);
  });
});
