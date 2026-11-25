import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RecordsAnswer, __testing as listTesting, listRecords } from "./list.js";
import { cloneOnBranch, DIVISION, fakeSources, makeCheckout, PROJECT, tempDir } from "./records.test-helpers.js";
import type { RecordsSources } from "./sources.js";

/**
 * The service does each piece of work once, however many calls ask for it, and
 * never lists one record twice: overlapping calls share a search and a parse,
 * a checkout whose HEAD cannot be read is not reparsed on every call, a
 * checkout found lately is opened again directly, a search that ran out says
 * so instead of "no repository", and one id is one item.
 */

const counted = vi.hoisted(() => ({ parses: 0 }));

// Counts the record files parsed: one parse per file read.
vi.mock("./parse.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./parse.js")>();
  return {
    ...actual,
    parseRecord: (params: Parameters<typeof actual.parseRecord>[0]) => {
      counted.parses += 1;
      return actual.parseRecord(params);
    },
  };
});

const QUERY = { sessionKey: "agent:main:main", kind: "task" as const, limit: 200 };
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
  listTesting.clearCache();
  workspace = tempDir("arc-records-list-");
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("overlapping calls share one search and one parse", () => {
  it("reads each file once for ten concurrent calls on a cold cache", async () => {
    makeCheckout(path.join(workspace, "arc", "arc-repos", "arc-arc"));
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
    const checkout = makeCheckout(path.join(workspace, "arc", "arc-repos", "arc-arc"));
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

describe("a checkout found lately is opened again directly, for a minute", () => {
  it("answers from the checkout it found before, until the minute is up", async () => {
    const real = (id: string) => ({ [`${DIVISION}/tasks/T-${id}-x.md`]: `# In ${id}\n\n**Status:** open\n` });
    cloneOnBranch(path.join(workspace, "z", "arc-arc"), "main", LONG_AGO, real("aaaaaaaaaaaa"));
    let clock = 5_000_000;
    const sources = sourcesFor({ now: () => clock });
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-aaaaaaaaaaaa"]);
    // A clone that sorts first and was touched later is what a search would now choose.
    cloneOnBranch(path.join(workspace, "a", "arc-arc"), "main", LATELY, real("bbbbbbbbbbbb"));
    clock += 1_000;
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-aaaaaaaaaaaa"]);
    clock += 61_000;
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-bbbbbbbbbbbb"]);
  });
});

describe("a search that ran out is not 'no record repository'", () => {
  it("answers search_incomplete when the workspace has more folders than the search looks into", async () => {
    for (let i = 0; i < 2_010; i += 1) {
      fs.mkdirSync(path.join(workspace, `d${String(i).padStart(4, "0")}`));
    }
    makeCheckout(path.join(workspace, "zzz", "arc-arc"));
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
    makeCheckout(path.join(workspace, "arc-arc"), {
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
