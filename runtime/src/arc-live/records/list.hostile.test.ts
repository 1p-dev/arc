import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentProtectedPathError } from "../../infra/agent-protected-path.js";
import { type RecordsAnswer, __testing as listTesting, listRecords } from "./list.js";
import {
  cloneOnBranch,
  DIVISION,
  fakeCredential,
  fakeSources,
  makeCheckout,
  moveHead,
  PROJECT,
  tempDir,
  write,
} from "./records.test-helpers.js";
import type { RecordsSources } from "./sources.js";

/**
 * The service does each piece of work once, however many calls ask for it, and
 * never lists one record twice: overlapping calls share a search and a parse,
 * a checkout whose HEAD cannot be read is not reparsed on every call, a
 * checkout found lately is opened again directly, a search that ran out says
 * so instead of "no repository", and one id is one item.
 */

const counted = vi.hoisted(() => ({ parses: 0, onParse: null as null | ((count: number) => void) }));
const ordered = vi.hoisted(() => ({ orderings: 0, scrubs: 0 }));

// Counts the record files parsed: one parse per file read.
vi.mock("./parse.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./parse.js")>();
  return {
    ...actual,
    parseRecord: (params: Parameters<typeof actual.parseRecord>[0]) => {
      counted.parses += 1;
      counted.onParse?.(counted.parses);
      return actual.parseRecord(params);
    },
  };
});

// Counts the times the stored secrets are put in order and a string is masked one value list at a time: the order
// is made once a call, not once a string.
vi.mock("../../vault/exact-scrub.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../vault/exact-scrub.js")>();
  return {
    ...actual,
    orderScrubValues: (values: Iterable<string>) => {
      ordered.orderings += 1;
      return actual.orderScrubValues(values);
    },
    scrubExactValues: (...args: Parameters<typeof actual.scrubExactValues>) => {
      ordered.scrubs += 1;
      return actual.scrubExactValues(...args);
    },
  };
});

const QUERY = { projectId: PROJECT, kind: "task" as const, limit: 200, offset: 0 };
const LONG_AGO = Date.UTC(2026, 0, 1);
const LATELY = Date.UTC(2026, 10, 1);

let workspace: string;

const sourcesFor = (overrides: Partial<RecordsSources> = {}): RecordsSources => ({
  ...fakeSources({ workspaces: { [PROJECT]: [workspace] } }),
  ...overrides,
});

const idsOf = (answer: RecordsAnswer) => (answer.ok ? answer.items.map((item) => item.id) : []);

beforeEach(() => {
  counted.parses = 0;
  counted.onParse = null;
  ordered.orderings = 0;
  ordered.scrubs = 0;
  listTesting.clearCache();
  workspace = tempDir("arc-records-list-");
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("overlapping calls share one search and one parse", () => {
  it("reads each file once for ten concurrent calls on a cold cache", async () => {
    makeCheckout(path.join(workspace, "arc", "arc-repos", "example-plan-repo"));
    const sources = sourcesFor();
    const answers = await Promise.all(Array.from({ length: 10 }, () => listRecords(QUERY, sources)));
    expect(answers.every((answer) => answer.ok)).toBe(true);
    expect(answers.map(idsOf)).toEqual(Array.from({ length: 10 }, () => ["T-38349ddb27c2", "T-0123456789ab"]));
    // The fixture holds two tasks and a decision.
    expect(counted.parses).toBe(3);
  });
});

describe("a checkout whose HEAD cannot be read", () => {
  it("is kept for a short while rather than reparsed on every call, then read again", async () => {
    const checkout = makeCheckout(path.join(workspace, "arc", "arc-repos", "example-plan-repo"));
    fs.rmSync(path.join(checkout, ".git", "HEAD"));
    let clock = 1_000_000;
    const sources = sourcesFor({ now: () => clock });
    await listRecords(QUERY, sources);
    clock += 1_000;
    await listRecords(QUERY, sources);
    expect(counted.parses).toBe(3);
    clock += 31_000;
    await listRecords(QUERY, sources);
    expect(counted.parses).toBe(6);
  });
});

describe("a checkout found lately is opened again directly, for five minutes", () => {
  it("answers from the checkout it found before, until five minutes are up", async () => {
    const real = (id: string) => ({ [`${DIVISION}/tasks/T-${id}-x.md`]: `# In ${id}\n\n**Status:** open\n` });
    cloneOnBranch(path.join(workspace, "z", "example-plan-repo"), "main", LONG_AGO, real("aaaaaaaaaaaa"));
    let clock = 5_000_000;
    const sources = sourcesFor({ now: () => clock });
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-aaaaaaaaaaaa"]);
    // A clone that sorts first and was touched later is what a search would now choose.
    cloneOnBranch(path.join(workspace, "a", "example-plan-repo"), "main", LATELY, real("bbbbbbbbbbbb"));
    clock += 1_000;
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-aaaaaaaaaaaa"]);
    clock += 300_000 + 1_000;
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-bbbbbbbbbbbb"]);
  });
});

describe("a search that ran out is not 'no record repository'", () => {
  it("answers search_incomplete when the workspace has more folders than the search looks into", async () => {
    for (let i = 0; i < 2_010; i += 1) {
      fs.mkdirSync(path.join(workspace, `d${String(i).padStart(4, "0")}`));
    }
    makeCheckout(path.join(workspace, "zzz", "example-plan-repo"));
    const answer = await listRecords(QUERY, sourcesFor());
    expect(answer).toMatchObject({ ok: false, code: "search_incomplete" });
  }, 20_000);

  it("still answers no_record_repo for a workspace that was searched through", async () => {
    fs.mkdirSync(path.join(workspace, "empty"));
    expect(await listRecords(QUERY, sourcesFor())).toMatchObject({ ok: false, code: "no_record_repo" });
  });
});

describe("one id is one item", () => {
  const task = (raised: string) => `# T\n\n**Owner:** Sam\n**Status:** open\n**Raised:** ${raised}\n`;

  it("keeps the newest of a record filed twice by date, and the first found of equals", async () => {
    makeCheckout(path.join(workspace, "example-plan-repo"), {
      files: {
        "arc-a-000000000001/tasks/T-aaaaaaaaaaaa-old.md": task("2026-10-01"),
        "arc-b-000000000002/tasks/T-aaaaaaaaaaaa-new.md": task("2026-11-20"),
        "arc-a-000000000001/tasks/T-cccccccccccc-same.md": task("2026-09-09"),
        "arc-b-000000000002/tasks/T-cccccccccccc-same.md": task("2026-09-09"),
        "arc-b-000000000002/tasks/T-dddddddddddd-undated.md": "# Undated\n",
        "arc-a-000000000001/tasks/T-dddddddddddd-dated.md": task("2026-01-01"),
      },
    });
    const answer = await listRecords(QUERY, sourcesFor());
    expect(answer.ok && answer.items.map((item) => [item.id, item.division, item.date])).toEqual([
      ["T-aaaaaaaaaaaa", "arc-b-000000000002", "2026-11-20"],
      ["T-cccccccccccc", "arc-a-000000000001", "2026-09-09"],
      ["T-dddddddddddd", "arc-a-000000000001", "2026-01-01"],
    ]);
  });
});

describe("the place a checkout was found is kept for five minutes from the search, not from the last call", () => {
  it("searches again five minutes after the search even when a call came every 150 seconds", async () => {
    const real = (id: string) => ({ [`${DIVISION}/tasks/T-${id}-x.md`]: `# In ${id}\n\n**Status:** open\n` });
    cloneOnBranch(path.join(workspace, "z", "example-plan-repo"), "main", LONG_AGO, real("aaaaaaaaaaaa"));
    let clock = 9_000_000;
    const sources = sourcesFor({ now: () => clock });
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-aaaaaaaaaaaa"]);
    clock += 150_000;
    cloneOnBranch(path.join(workspace, "a", "example-plan-repo"), "main", LATELY, real("bbbbbbbbbbbb"));
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-aaaaaaaaaaaa"]);
    clock += 150_000 + 1_000;
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-bbbbbbbbbbbb"]);
  });
});

describe("a list parsed while the checkout was changing is not kept for ever", () => {
  const LATER = "T-38349ddb27c2-read-records.md";
  const BEFORE_IT = "T-0123456789ab-older.md";
  const tasks = (checkout: string, file: string) => path.join(checkout, DIVISION, "tasks", file);
  const titles = (answer: RecordsAnswer) => (answer.ok ? answer.items.map((item) => item.title) : []);

  it("reads a record again once the pull that deleted it has put it back", async () => {
    const checkout = makeCheckout(path.join(workspace, "arc", "example-plan-repo"));
    const original = fs.readFileSync(tasks(checkout, LATER), "utf8");
    // The pull deletes a record while the parse is between files.
    counted.onParse = (count) => {
      if (count === 1) {
        fs.rmSync(tasks(checkout, LATER));
      }
    };
    let clock = 3_000_000;
    const sources = sourcesFor({ now: () => clock });
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-0123456789ab"]);
    write(tasks(checkout, LATER), original);
    clock += 6_000;
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-38349ddb27c2", "T-0123456789ab"]);
  });

  it("keeps an undisturbed list as long as HEAD stands", async () => {
    makeCheckout(path.join(workspace, "arc", "example-plan-repo"));
    let clock = 4_000_000;
    const sources = sourcesFor({ now: () => clock });
    await listRecords(QUERY, sources);
    clock += 3_600_000;
    await listRecords(QUERY, sources);
    expect(counted.parses).toBe(3);
  });

  it("does not keep a list under a sha that HEAD left while it was parsed, so a reset back does not serve it", async () => {
    const checkout = makeCheckout(path.join(workspace, "arc", "example-plan-repo"));
    const original = fs.readFileSync(tasks(checkout, LATER), "utf8");
    // The pull moves HEAD and rewrites a record while the parse is between files.
    counted.onParse = (count) => {
      if (count === 1) {
        moveHead(checkout, "b".repeat(40));
        write(tasks(checkout, LATER), "# Rewritten by the pull\n");
      }
    };
    const sources = sourcesFor();
    expect(titles(await listRecords(QUERY, sources))).toContain("Rewritten by the pull");
    counted.onParse = null;
    // `git reset --hard` puts the old HEAD and the old file back.
    moveHead(checkout, "a".repeat(40));
    write(tasks(checkout, LATER), original);
    expect(titles(await listRecords(QUERY, sources))).toEqual(["Read an arc's filed tasks", "An older task"]);
    expect(BEFORE_IT).toBeTruthy();
  });
});

describe("only a protected path is answered protected_path", () => {
  it("answers protected_path when the policy refuses the checkout", async () => {
    makeCheckout(path.join(workspace, "arc", "example-plan-repo"));
    const refusing = fakeSources({ workspaces: { [PROJECT]: [workspace] } });
    const sources = {
      ...refusing,
      protectedPaths: () => ({
        assertFolderHoldsNoProtectedPath: async () => {
          throw new AgentProtectedPathError("read", "a protected path");
        },
      }),
    } as unknown as RecordsSources;
    expect(await listRecords(QUERY, sources)).toMatchObject({ ok: false, code: "protected_path" });
  });

  it("fails the call, not 'protected', when the check itself cannot run (the checkout was renamed)", async () => {
    makeCheckout(path.join(workspace, "arc", "example-plan-repo"));
    const sources = {
      ...fakeSources({ workspaces: { [PROJECT]: [workspace] } }),
      protectedPaths: () => ({
        assertFolderHoldsNoProtectedPath: async () => {
          throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
        },
      }),
    } as unknown as RecordsSources;
    await expect(listRecords(QUERY, sources)).rejects.toThrow("ENOENT");
  });
});

describe("the stored secrets are put in order once a call, however many strings are masked", () => {
  it("orders them once to parse the files and once to mask the items", async () => {
    makeCheckout(path.join(workspace, "arc", "example-plan-repo"));
    const secrets = Array.from({ length: 30 }, (_, i) => ({ name: `s${i}`, value: fakeCredential(`n${i}`) })); // secret-scan-ok -- made-up values
    const sources = sourcesFor({ ...fakeSources({ workspaces: { [PROJECT]: [workspace] }, secrets }) });
    const answer = await listRecords(QUERY, sources);
    expect(answer.ok && answer.items.length).toBe(2);
    expect(ordered.orderings).toBeLessThanOrEqual(2);
    // Each string is masked against the ordered list, not by a call that orders it again.
    expect(ordered.scrubs).toBeLessThanOrEqual(2);
  });
});

describe("the project is read once a call", () => {
  it("is not looked up again by the service", async () => {
    makeCheckout(path.join(workspace, "arc", "example-plan-repo"));
    const projectOf = vi.fn(() => PROJECT);
    await listRecords(QUERY, sourcesFor({ projectOf }));
    expect(projectOf).not.toHaveBeenCalled();
  });
});
