import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ARC_ARC, cloneOnBranch, makeCheckout, scpOrigin, tempDir, withRoot } from "./records.test-helpers.js";
import { findCheckout, type FindOptions, type SearchBudget } from "./walk.js";

/**
 * The checkout search is bounded (folders and bytes), says when it stopped
 * early, chooses between clones by what they say about themselves, and opens a
 * place it found lately without searching again. The files of a workspace are
 * the project's own to plant, so the choice is hygiene and not a boundary.
 */

const OLDER = Date.UTC(2026, 0, 1);
const NEWER = Date.UTC(2026, 10, 1);

let root: string;

const budgetOf = (folders: number, bytes: number): SearchBudget => ({ folders, bytes, exhausted: false });

async function found(wanted: Array<{ owner: string; repo: string; branch: string | null }>, options?: FindOptions) {
  return await withRoot(root, async (folder) => {
    const hit = await findCheckout(folder, wanted, root, options);
    await hit?.folder.close();
    return hit?.path ?? null;
  });
}

beforeEach(() => {
  root = tempDir("arc-records-search-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("when several checkouts name the repository, the real one is chosen", () => {
  it("prefers the checkout on the memory space's branch over one that sorts first", async () => {
    cloneOnBranch(path.join(root, "a", "example-plan-repo"), "planted", NEWER);
    const real = cloneOnBranch(path.join(root, "z", "example-plan-repo"), "main", OLDER);
    expect(await found([ARC_ARC])).toBe(real);
  });

  it("else takes the checkout whose HEAD changed most lately", async () => {
    cloneOnBranch(path.join(root, "a", "example-plan-repo"), "main", OLDER);
    const lately = cloneOnBranch(path.join(root, "z", "example-plan-repo"), "main", NEWER);
    expect(await found([{ ...ARC_ARC, branch: null }])).toBe(lately);
    expect(await found([ARC_ARC])).toBe(lately);
  });

  it("else takes the first by name", async () => {
    const first = cloneOnBranch(path.join(root, "a", "example-plan-repo"), "main", OLDER);
    cloneOnBranch(path.join(root, "z", "example-plan-repo"), "main", OLDER);
    expect(await found([ARC_ARC])).toBe(first);
  });
});

describe("the search spends a bounded number of folders and bytes, and says when it ran out", () => {
  beforeEach(() => {
    for (let i = 0; i < 10; i += 1) {
      fs.mkdirSync(path.join(root, `d${i}`));
    }
    cloneOnBranch(path.join(root, "zzz", "example-plan-repo"), "main", OLDER);
  });

  it("stops after its folders and says it is exhausted, where it would have found the checkout", async () => {
    const budget = budgetOf(3, 1_000_000);
    expect(await found([ARC_ARC], { budget })).toBeNull();
    expect(budget.exhausted).toBe(true);
    const roomy = budgetOf(100, 1_000_000);
    expect(await found([ARC_ARC], { budget: roomy })).toBe(path.join(root, "zzz", "example-plan-repo"));
    expect(roomy.exhausted).toBe(false);
  });

  it("stops after its bytes of git files too", async () => {
    for (const name of ["a", "b", "c"]) {
      makeCheckout(path.join(root, name), { url: scpOrigin("someone/else.git"), files: {} });
    }
    const budget = budgetOf(100, 100);
    expect(await found([ARC_ARC], { budget })).toBeNull();
    expect(budget.exhausted).toBe(true);
  });
});

describe("a place the checkout was found lately is opened without a search", () => {
  beforeEach(() => {
    cloneOnBranch(path.join(root, "a", "example-plan-repo"), "main", NEWER);
    cloneOnBranch(path.join(root, "z", "example-plan-repo"), "main", OLDER);
  });

  it("opens the hinted checkout directly, where a search would choose the other", async () => {
    expect(await found([ARC_ARC])).toBe(path.join(root, "a", "example-plan-repo"));
    const budget = budgetOf(0, 1_000_000);
    expect(await found([ARC_ARC], { budget, hint: ["z", "example-plan-repo"] })).toBe(
      path.join(root, "z", "example-plan-repo"),
    );
    expect(budget.exhausted).toBe(false);
  });

  it.each([
    ["a folder that is gone", ["gone", "example-plan-repo"]],
    ["a folder that is no checkout of the repository", ["z"]],
  ])("searches again when the hint is %s", async (_what, hint) => {
    expect(await found([ARC_ARC], { hint })).toBe(path.join(root, "a", "example-plan-repo"));
  });
});
