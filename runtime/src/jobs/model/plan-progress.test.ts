// Characterisation pins for job-plan-progress (chunk 15 series 2).
//
// platform-tests/unit/job-plan-completion-gate.test.ts already pins the checkbox parser
// through the completion gate. What had no test is the half around it: where
// the plan file is looked for, the fail-open reads that must never be the
// reason a finished job cannot close, and the bounded rendering the agent sees.
//
// The module's stated rule is that ambiguity resolves to "done", because a
// false "still outstanding" blocks a finished job -- worse than the bug it
// fixes. Every read failure below is pinned as reporting nothing outstanding.

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Job } from "../../orchestration/types.js";
import {
  MAX_LISTED_PLAN_ITEMS,
  describeOutstandingPlanItems,
  parsePlanCheckboxes,
  readJobPlanProgress,
  resolveJobPlanLocation,
} from "./plan-progress.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "jobs-core-plan-progress-"));
});

afterEach(() => {
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function job(over: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    title: "T",
    description: "d",
    status: "active",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    workspaces: [],
    team: {
      coordinator: { agentId: "c", role: "coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
    ...over,
  };
}

describe("resolveJobPlanLocation", () => {
  it("scopes the plan to the job's basePath inside the workspace", () => {
    const location = resolveJobPlanLocation(
      job({
        workspaces: [
          { provider: "local", uri: "/w", path: "jobs/2026/Aug/slug", workspaceId: "ws-1" },
        ],
      }),
    );

    expect(location).toEqual({
      absPath: nodePath.join("/w", "jobs/2026/Aug/slug", "plan.md"),
      relPath: "jobs/2026/Aug/slug/plan.md",
      basePath: "jobs/2026/Aug/slug",
      workspaceId: "ws-1",
    });
  });

  it("falls back to the workspace root when the job has no basePath", () => {
    const location = resolveJobPlanLocation(
      job({ workspaces: [{ provider: "local", uri: "/w" }] }),
    );

    expect(location).toMatchObject({
      absPath: nodePath.join("/w", "plan.md"),
      relPath: "plan.md",
      basePath: "",
    });
    expect(location!.workspaceId).toBeUndefined();
  });

  it.each([
    ["no workspaces at all", [] as Job["workspaces"]],
    [
      "a non-local provider",
      [{ provider: "gdrive", uri: "gdrive://x", path: "p" }] as Job["workspaces"],
    ],
    ["a local workspace with no uri", [{ provider: "local", uri: "" }] as Job["workspaces"]],
  ])("has no location for %s", (_label, workspaces) => {
    expect(resolveJobPlanLocation(job({ workspaces }))).toBeNull();
  });

  it("looks only at the FIRST workspace", () => {
    const location = resolveJobPlanLocation(
      job({
        workspaces: [
          { provider: "gdrive", uri: "gdrive://x" },
          { provider: "local", uri: "/w", path: "p" },
        ],
      }),
    );
    expect(location).toBeNull();
  });
});

describe("parsePlanCheckboxes", () => {
  it("treats only a literal space as outstanding", () => {
    const { outstanding, total } = parsePlanCheckboxes(
      ["- [ ] open", "- [x] done", "- [-] dropped", "- [~] struck", "- [X] done too"].join("\n"),
    );
    expect(outstanding).toEqual(["open"]);
    expect(total).toBe(5);
  });

  it("accepts every markdown bullet marker and any indentation", () => {
    const { outstanding, total } = parsePlanCheckboxes(
      ["- [ ] dash", "* [ ] star", "+ [ ] plus", "    - [ ] indented"].join("\n"),
    );
    expect(outstanding).toEqual(["dash", "star", "plus", "indented"]);
    expect(total).toBe(4);
  });

  it("skips fenced blocks with either fence style, so a quoted checklist is not work", () => {
    const { outstanding, total } = parsePlanCheckboxes(
      [
        "- [ ] real",
        "```",
        "- [ ] example in backticks",
        "```",
        "~~~",
        "- [ ] example in tildes",
        "~~~",
        "- [ ] also real",
      ].join("\n"),
    );
    expect(outstanding).toEqual(["real", "also real"]);
    expect(total).toBe(2);
  });

  it("collapses inner whitespace and names an empty item rather than dropping it", () => {
    const { outstanding } = parsePlanCheckboxes(
      ["- [ ]   lots    of   space  ", "- [ ]"].join("\n"),
    );
    expect(outstanding).toEqual(["lots of space", "(untitled plan item)"]);
  });

  it("ignores prose, headings and a checkbox that is not a list item", () => {
    const { outstanding, total } = parsePlanCheckboxes(
      ["## Phases", "Some prose with [ ] in it", "[ ] not a bullet", "- [ ] counted"].join("\n"),
    );
    expect(outstanding).toEqual(["counted"]);
    expect(total).toBe(1);
  });

  it("handles CRLF documents", () => {
    const { outstanding, total } = parsePlanCheckboxes("- [ ] a\r\n- [x] b\r\n");
    expect(outstanding).toEqual(["a"]);
    expect(total).toBe(2);
  });

  it("finds nothing in an empty document", () => {
    expect(parsePlanCheckboxes("")).toEqual({ outstanding: [], total: 0 });
  });
});

describe("readJobPlanProgress", () => {
  function localJob(basePath = "jobs/x"): Job {
    return job({ workspaces: [{ provider: "local", uri: tmpDir, path: basePath }] });
  }

  it("reads the plan at the job-scoped path", async () => {
    const dir = nodePath.join(tmpDir, "jobs", "x");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "plan.md"), "- [ ] review\n- [x] build\n");

    const progress = await readJobPlanProgress(localJob());

    expect(progress.outstanding).toEqual(["review"]);
    expect(progress.total).toBe(2);
    expect(progress.location?.relPath).toBe("jobs/x/plan.md");
  });

  it("never reads a plan.md sitting at the shared workspace ROOT for a job-scoped job", async () => {
    // The main workspace root is shared across every job; a leftover plan from
    // another job leaking into this one is the 2026-05-20 incident.
    nodeFs.writeFileSync(nodePath.join(tmpDir, "plan.md"), "- [ ] someone else's stage\n");
    nodeFs.mkdirSync(nodePath.join(tmpDir, "jobs", "x"), { recursive: true });

    const progress = await readJobPlanProgress(localJob());

    expect(progress).toEqual({ location: null, outstanding: [], total: 0 });
  });

  it("reports nothing outstanding when there is no plan file", async () => {
    nodeFs.mkdirSync(nodePath.join(tmpDir, "jobs", "x"), { recursive: true });
    expect(await readJobPlanProgress(localJob())).toEqual({
      location: null,
      outstanding: [],
      total: 0,
    });
  });

  it("reports nothing outstanding when the job has no local workspace", async () => {
    expect(await readJobPlanProgress(job())).toEqual({ location: null, outstanding: [], total: 0 });
  });

  it("reports nothing outstanding when plan.md is a directory, not a file", async () => {
    nodeFs.mkdirSync(nodePath.join(tmpDir, "jobs", "x", "plan.md"), { recursive: true });
    expect(await readJobPlanProgress(localJob())).toEqual({
      location: null,
      outstanding: [],
      total: 0,
    });
  });

  it("refuses to read a pathological plan into memory, and still closes the gate open", async () => {
    const dir = nodePath.join(tmpDir, "jobs", "x");
    nodeFs.mkdirSync(dir, { recursive: true });
    // Over the 256 KiB guard, and full of outstanding items so a read would
    // report plenty.
    nodeFs.writeFileSync(nodePath.join(dir, "plan.md"), "- [ ] item\n".repeat(30_000));

    const progress = await readJobPlanProgress(localJob());

    expect(progress).toEqual({ location: null, outstanding: [], total: 0 });
  });
});

describe("describeOutstandingPlanItems", () => {
  it("renders one bullet per item", () => {
    expect(describeOutstandingPlanItems(["review", "verify"])).toBe("- review\n- verify");
  });

  it("lists at most the cap and then counts the rest", () => {
    const items = Array.from({ length: MAX_LISTED_PLAN_ITEMS + 3 }, (_, i) => `item ${i + 1}`);

    const rendered = describeOutstandingPlanItems(items).split("\n");

    expect(rendered).toHaveLength(MAX_LISTED_PLAN_ITEMS + 1);
    expect(rendered[MAX_LISTED_PLAN_ITEMS]).toBe("- (+3 more)");
  });

  it("clips a long item with an ellipsis rather than filling the message", () => {
    const long = "x".repeat(200);
    const [line] = describeOutstandingPlanItems([long]).split("\n");
    expect(line.length).toBe(2 + 120);
    expect(line.endsWith("…")).toBe(true);
  });

  it("renders nothing for an empty list", () => {
    expect(describeOutstandingPlanItems([])).toBe("");
  });
});
