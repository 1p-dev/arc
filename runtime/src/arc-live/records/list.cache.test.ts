import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { __testing as listTesting, listRecords, type RecordsAnswer } from "./list.js";
import {
  cloneOnBranch,
  DIVISION,
  fakeCredential,
  fakeSources,
  makeCheckout,
  moveHead,
  PROJECT,
  scpOrigin,
  tempDir,
  withRoot,
  write,
} from "./records.test-helpers.js";
import type { RecordsSources } from "./sources.js";
import { findCheckout } from "./walk.js";

/**
 * Caching and reuse invariants for `arc.records.list`: workspace scan sharing and negative caching,
 * per-file stat-validated reuse across HEAD moves, secret masking on change, protected-path enforcement,
 * and output equivalence.
 */

const counted = vi.hoisted(() => ({ parses: 0 }));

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

const QUERY = { projectId: PROJECT, kind: "task" as const, limit: 200, offset: 0 };
const OLD_TIME = new Date(Date.now() - 60_000);

let emptyWs: string;
let reposWs: string;

const idsOf = (answer: RecordsAnswer) => (answer.ok ? answer.items.map((item) => item.id) : []);
const titlesOf = (answer: RecordsAnswer) => (answer.ok ? answer.items.map((item) => item.title) : []);

function ageFiles(dir: string) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      ageFiles(full);
    } else if (entry.isFile()) {
      fs.utimesSync(full, OLD_TIME, OLD_TIME);
    }
  }
}

beforeEach(() => {
  counted.parses = 0;
  listTesting.clearCache();
  emptyWs = tempDir("arc-records-empty-ws-");
  reposWs = tempDir("arc-records-repos-ws-");
});

afterEach(() => {
  fs.rmSync(emptyWs, { recursive: true, force: true });
  fs.rmSync(reposWs, { recursive: true, force: true });
});

describe("workspace checkout scan sharing and negative caching", () => {
  it("caches workspace misses for the fixed 60 s window and rescans after it expires", async () => {
    const real = (id: string) => ({ [`${DIVISION}/tasks/T-${id}-x.md`]: `# In ${id}\n\n**Status:** open\n` });
    cloneOnBranch(
      path.join(reposWs, "arc", "arc-repos", "example-plan-repo"),
      "main",
      Date.UTC(2026, 0, 1),
      real("aaaaaaaaaaaa"),
    );
    fs.mkdirSync(path.join(emptyWs, "unrelated"));
    let clock = 10_000_000;
    const sources: RecordsSources = {
      ...fakeSources({ workspaces: { [PROJECT]: [emptyWs, reposWs] } }),
      now: () => clock,
    };

    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-aaaaaaaaaaaa"]);

    // Plant a checkout in the earlier workspace that held no matching repo during the scan.
    cloneOnBranch(path.join(emptyWs, "example-plan-repo"), "main", Date.UTC(2026, 10, 1), real("bbbbbbbbbbbb"));
    clock += 10_000;
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-aaaaaaaaaaaa"]);

    // Polling at +30 s does not slide the TTL; past 60 s, emptyWs is rescanned and the new clone is found.
    clock += 20_000;
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-aaaaaaaaaaaa"]);
    clock += 31_000;
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-bbbbbbbbbbbb"]);
  });

  it("detects a moved checkout immediately instead of waiting for the scan window", async () => {
    const first = path.join(reposWs, "arc", "arc-repos", "first");
    const moved = path.join(reposWs, "arc", "arc-repos", "moved");
    makeCheckout(first, {
      files: { [`${DIVISION}/tasks/T-aaaaaaaaaaaa-x.md`]: "# Before move\n\n**Status:** open\n" },
    });
    let clock = 11_000_000;
    const sources: RecordsSources = {
      ...fakeSources({ workspaces: { [PROJECT]: [reposWs] } }),
      now: () => clock,
    };
    expect(titlesOf(await listRecords(QUERY, sources))).toEqual(["Before move"]);

    fs.renameSync(first, moved);
    write(path.join(moved, DIVISION, "tasks", "T-aaaaaaaaaaaa-x.md"), "# After move\n\n**Status:** open\n");
    moveHead(moved, "b".repeat(40));
    clock += 1_000;
    expect(titlesOf(await listRecords(QUERY, sources))).toEqual(["After move"]);
  });

  it("reports sibling repos in one walk via onOrigin and closes every opened folder", async () => {
    for (let i = 0; i < 4; i += 1) {
      makeCheckout(path.join(reposWs, "arc", "arc-repos", `repo-${i}`), {
        url: scpOrigin(`example-org/repo-${i}.git`),
        files: { [`div-${i}/tasks/T-${String(i).repeat(12)}-x.md`]: `# R${i}\n` },
      });
    }
    const seenOrigins = new Set<string>();
    const ledger = { opened: 0, closed: 0 };
    const wrap = (folder: TreeFolder): TreeFolder => ({
      ...folder,
      open: async (entry, seen) => {
        const sub = await folder.open(entry, seen);
        if (!sub) {
          return sub;
        }
        ledger.opened += 1;
        const wrapped = wrap(sub);
        return {
          ...wrapped,
          close: async () => {
            ledger.closed += 1;
            await sub.close();
          },
        };
      },
    });
    const hit = await withRoot(reposWs, (folder) =>
      findCheckout(wrap(folder), [{ owner: "example-org", repo: "repo-0", branch: "main" }], reposWs, {
        onOrigin: (origin) => seenOrigins.add(`${origin.owner}/${origin.repo}`),
      }),
    );
    await hit?.folder.close();
    expect(seenOrigins.size).toBe(4);
    expect(ledger.closed).toBe(ledger.opened);
  });

  it("still refuses protected paths on warm scan hits and matches uncached output", async () => {
    const repoA = path.join(reposWs, "arc", "arc-repos", "repo-a");
    const repoB = path.join(reposWs, "arc", "arc-repos", "repo-b");
    makeCheckout(repoA, {
      url: scpOrigin("example-org/repo-a.git"),
      files: { [`${DIVISION}/tasks/T-111111111111-a.md`]: "# Task A\n\n**Status:** open\n**Raised:** 2026-11-01\n" },
    });
    makeCheckout(repoB, {
      url: scpOrigin("example-org/repo-b.git"),
      files: { [`${DIVISION}/tasks/T-222222222222-b.md`]: "# Task B\n\n**Status:** open\n**Raised:** 2026-11-02\n" },
    });
    write(
      path.join(reposWs, "arc", "ARC.md"),
      "<!-- records-repos -->\n- A: `example-org/repo-a`\n- B: `example-org/repo-b`\n",
    );
    let clock = 12_000_000;
    const sources: RecordsSources = {
      ...fakeSources({
        workspaces: { [PROJECT]: [emptyWs, reposWs] },
        repositories: {
          [PROJECT]: [
            { owner: "example-org", repo: "repo-a", branch: "main" },
            { owner: "example-org", repo: "repo-b", branch: "main" },
          ],
        },
      }),
      now: () => clock,
    };
    const cold = await listRecords(QUERY, sources);
    clock += 5_000;
    const warm = await listRecords(QUERY, sources);
    expect(warm).toEqual(cold);

    const protectedSources: RecordsSources = {
      ...fakeSources({
        workspaces: { [PROJECT]: [emptyWs, reposWs] },
        protectedPaths: [repoB],
      }),
      now: () => clock,
    };
    const withProtected = await listRecords(QUERY, protectedSources);
    expect(withProtected.ok && withProtected.missing).toEqual([
      { repo: "example-org/repo-b", name: "B", code: "protected_path" },
    ]);
    expect(idsOf(withProtected)).toEqual(["T-111111111111"]);
  });

  it("keeps all workspace origins past 64 checkouts and isolates workspaces from cross-eviction", async () => {
    for (let i = 0; i < 70; i += 1) {
      const tag = String(i).padStart(2, "0");
      makeCheckout(path.join(reposWs, "many", `repo-${tag}`), {
        url: scpOrigin(`example-org/many-${tag}.git`),
        files:
          i === 0
            ? { [`${DIVISION}/tasks/T-111111111111-first.md`]: "# First\n\n**Status:** open\n**Raised:** 2026-11-01\n" }
            : i === 69
              ? { [`${DIVISION}/tasks/T-222222222222-last.md`]: "# Last\n\n**Status:** open\n**Raised:** 2026-11-02\n" }
              : {},
      });
    }
    write(
      path.join(reposWs, "arc", "ARC.md"),
      "<!-- records-repos -->\n- First: `example-org/many-00`\n- Last: `example-org/many-69`\n",
    );
    for (let i = 0; i < 70; i += 1) {
      const tag = String(i).padStart(2, "0");
      makeCheckout(path.join(emptyWs, "other", `other-${tag}`), {
        url: scpOrigin(`other-org/other-${tag}.git`),
        files: {},
      });
    }
    let clock = 13_000_000;
    const sources: RecordsSources = {
      ...fakeSources({
        workspaces: { [PROJECT]: [reposWs], "proj-b": [emptyWs] },
        repositories: { "proj-b": [{ owner: "other-org", repo: "other-69", branch: "main" }] },
      }),
      now: () => clock,
    };

    const first = await listRecords(QUERY, sources);
    expect(first.ok && first.missing).toBeUndefined();
    expect(idsOf(first)).toEqual(["T-222222222222", "T-111111111111"]);

    // A second project scanning 70 checkouts in another workspace must not evict proj-a's scan origins.
    await listRecords({ ...QUERY, projectId: "proj-b" }, sources);
    clock += 5_000;
    const afterOtherProject = await listRecords(QUERY, sources);
    expect(afterOtherProject.ok && afterOtherProject.missing).toBeUndefined();
    expect(idsOf(afterOtherProject)).toEqual(["T-222222222222", "T-111111111111"]);
  });

  it("descends past a root or outer checkout during a shared scan and closes folders cleanly on throw", async () => {
    makeCheckout(reposWs, {
      url: scpOrigin("example-org/root-repo.git"),
      files: { [`${DIVISION}/tasks/T-111111111111-root.md`]: "# Root\n\n**Status:** open\n**Raised:** 2026-11-01\n" },
    });
    makeCheckout(path.join(reposWs, "nested", "child-repo"), {
      url: scpOrigin("example-org/child-repo.git"),
      files: {
        [`${DIVISION}/tasks/T-222222222222-child.md`]: "# Child\n\n**Status:** open\n**Raised:** 2026-11-02\n",
      },
    });
    write(
      path.join(reposWs, "arc", "ARC.md"),
      "<!-- records-repos -->\n- Root: `example-org/root-repo`\n- Child: `example-org/child-repo`\n",
    );
    let clock = 14_000_000;
    const sources: RecordsSources = {
      ...fakeSources({ workspaces: { [PROJECT]: [reposWs] } }),
      now: () => clock,
    };
    const cold = await listRecords(QUERY, sources);
    expect(cold.ok && cold.missing).toBeUndefined();
    expect(idsOf(cold)).toEqual(["T-222222222222", "T-111111111111"]);
    clock += 5_000;
    expect(await listRecords(QUERY, sources)).toEqual(cold);

    // If descending inside a matched non-root checkout throws, it must be closed once (never leaked or double-closed).
    makeCheckout(path.join(emptyWs, "outer"), { url: scpOrigin("example-org/outer.git"), files: {} });
    fs.mkdirSync(path.join(emptyWs, "outer", "boom"));
    const ledger = { opened: 0, closed: 0 };
    const wrap = (folder: TreeFolder, name = ""): TreeFolder => ({
      ...folder,
      list: async () => {
        if (name === "boom") {
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        }
        return folder.list();
      },
      open: async (entry, seen) => {
        const sub = await folder.open(entry, seen);
        if (!sub) {
          return sub;
        }
        ledger.opened += 1;
        let closed = false;
        const wrapped = wrap(sub, entry.toString());
        return {
          ...wrapped,
          close: async () => {
            expect(closed).toBe(false);
            closed = true;
            ledger.closed += 1;
            await sub.close();
          },
        };
      },
    });
    await expect(
      withRoot(emptyWs, (folder) =>
        findCheckout(wrap(folder), [{ owner: "example-org", repo: "outer", branch: "main" }], emptyWs, {
          onOrigin: () => undefined,
        }),
      ),
    ).rejects.toThrow("EIO");
    expect(ledger.opened).toBeGreaterThan(0);
    expect(ledger.closed).toBe(ledger.opened);
  });

  it("keeps branch selection separate when a workspace holds two clones of the same repo", async () => {
    cloneOnBranch(path.join(reposWs, "clone-main"), "main", Date.UTC(2026, 0, 1), {
      [`${DIVISION}/tasks/T-111111111111-main.md`]: "# On Main\n\n**Status:** open\n",
    });
    cloneOnBranch(path.join(reposWs, "clone-dev"), "develop", Date.UTC(2026, 0, 2), {
      [`${DIVISION}/tasks/T-222222222222-dev.md`]: "# On Dev\n\n**Status:** open\n",
    });
    let clock = 15_000_000;
    const forBranch = (branch: string): RecordsSources => ({
      ...fakeSources({
        workspaces: { [PROJECT]: [reposWs] },
        repositories: { [PROJECT]: [{ owner: "example-org", repo: "arc-records", branch }] },
      }),
      now: () => clock,
    });

    expect(idsOf(await listRecords(QUERY, forBranch("main")))).toEqual(["T-111111111111"]);
    clock += 1_000;
    expect(idsOf(await listRecords(QUERY, forBranch("main")))).toEqual(["T-111111111111"]);
    clock += 1_000;
    expect(idsOf(await listRecords(QUERY, forBranch("develop")))).toEqual(["T-222222222222"]);
    clock += 1_000;
    expect(idsOf(await listRecords(QUERY, forBranch("main")))).toEqual(["T-111111111111"]);
  });

  it("reuses the reposKey hint for multi-repo projects and anchors scan TTL to scan completion time", async () => {
    cloneOnBranch(path.join(reposWs, "repo-a"), "main", Date.UTC(2026, 5, 1), {
      [`${DIVISION}/tasks/T-111111111111-a.md`]: "# Repo A\n\n**Status:** open\n",
    });
    const repoBDir = makeCheckout(path.join(reposWs, "repo-b"), {
      url: scpOrigin("example-org/repo-b.git"),
      files: { [`${DIVISION}/tasks/T-222222222222-b.md`]: "# Repo B\n\n**Status:** open\n" },
    });
    for (const f of [path.join(repoBDir, ".git", "HEAD"), path.join(repoBDir, ".git", "refs", "heads", "main")]) {
      fs.utimesSync(f, Date.UTC(2026, 0, 1) / 1000, Date.UTC(2026, 0, 1) / 1000);
    }
    let clock = 16_000_000;
    const multiRepos = [
      { owner: "example-org", repo: "arc-records", branch: "main" },
      { owner: "example-org", repo: "repo-b", branch: "main" },
    ];
    const sources: RecordsSources = {
      ...fakeSources({
        workspaces: { [PROJECT]: [reposWs] },
        repositories: { [PROJECT]: multiRepos },
      }),
      now: () => clock,
    };
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-111111111111"]);

    // A newer matching clone added inside the 60 s window is not picked up until the reposKey hint expires.
    cloneOnBranch(path.join(reposWs, "00-newer"), "main", Date.UTC(2026, 11, 1), {
      [`${DIVISION}/tasks/T-333333333333-new.md`]: "# Newer\n\n**Status:** open\n",
    });
    clock += 10_000;
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-111111111111"]);
    clock += 55_000;
    expect(idsOf(await listRecords(QUERY, sources))).toEqual(["T-333333333333"]);

    // Slow >60 s scan: TTL starts when the scan finishes, not when it started.
    listTesting.clearCache();
    let nowCalls = 0;
    const slowSources: RecordsSources = {
      ...fakeSources({ workspaces: { [PROJECT]: [emptyWs, reposWs] } }),
      now: () => {
        nowCalls += 1;
        // Calls 1-2 happen before emptyWs's scan finishes; call 3 is doneAt after a simulated 70 s walk.
        return nowCalls <= 2 ? 20_000_000 : 20_070_000;
      },
    };
    expect(idsOf(await listRecords(QUERY, slowSources))).toEqual(["T-333333333333"]);
    cloneOnBranch(path.join(emptyWs, "planted"), "main", Date.UTC(2026, 11, 2), {
      [`${DIVISION}/tasks/T-444444444444-planted.md`]: "# Planted\n\n**Status:** open\n",
    });
    // At +10 s after completion (+80 s after start), emptyWs's negative scan is still fresh.
    expect(
      idsOf(
        await listRecords(QUERY, {
          ...fakeSources({ workspaces: { [PROJECT]: [emptyWs, reposWs] } }),
          now: () => 20_080_000,
        }),
      ),
    ).toEqual(["T-333333333333"]);
    // Past +60 s after completion, emptyWs rescans and finds the planted clone.
    expect(
      idsOf(
        await listRecords(QUERY, {
          ...fakeSources({ workspaces: { [PROJECT]: [emptyWs, reposWs] } }),
          now: () => 20_131_000,
        }),
      ),
    ).toEqual(["T-444444444444"]);
  });
});

describe("incremental per-file reuse across HEAD moves", () => {
  it("re-parses only the changed file after a HEAD move and matches a fresh uncached read", async () => {
    const checkout = makeCheckout(path.join(reposWs, "arc", "arc-repos", "example-plan-repo"), {
      files: {
        [`${DIVISION}/tasks/T-111111111111-one.md`]: "# Task One\n\n**Status:** open\n**Raised:** 2026-11-01\n",
        [`${DIVISION}/tasks/T-222222222222-two.md`]: "# Task Two\n\n**Status:** open\n**Raised:** 2026-11-02\n",
        [`${DIVISION}/tasks/T-333333333333-three.md`]: "# Task Three\n\n**Status:** open\n**Raised:** 2026-11-03\n",
        [`${DIVISION}/tasks/T-444444444444-four.md`]: "# Task Four\n\n**Status:** open\n**Raised:** 2026-11-04\n",
      },
    });
    ageFiles(checkout);
    const sources = fakeSources({ workspaces: { [PROJECT]: [reposWs] } });

    const first = await listRecords(QUERY, sources);
    expect(first.ok && first.items).toHaveLength(4);
    expect(counted.parses).toBe(4);

    // Move HEAD and modify only one file.
    moveHead(checkout, "b".repeat(40));
    write(
      path.join(checkout, DIVISION, "tasks", "T-222222222222-two.md"),
      "# Task Two Updated\n\n**Status:** done\n**Raised:** 2026-11-02\n",
    );

    const incremental = await listRecords(QUERY, sources);
    // Only the 1 changed file was parsed again; the 3 unchanged aged files were reused.
    expect(counted.parses).toBe(5);

    listTesting.clearCache();
    const fresh = await listRecords(QUERY, sources);
    expect(incremental).toEqual(fresh);
  });

  it("reflects a file changed, replaced (new file or symlink), or removed between reads", async () => {
    const outside = tempDir("arc-records-outside-");
    try {
      const target = write(path.join(outside, "secret.txt"), "# Leaked outside file\n");
      const checkout = makeCheckout(path.join(reposWs, "arc", "arc-repos", "example-plan-repo"), {
        files: {
          [`${DIVISION}/tasks/T-111111111111-one.md`]: "# Task One\n\n**Status:** open\n**Raised:** 2026-11-01\n",
          [`${DIVISION}/tasks/T-222222222222-two.md`]: "# Task Two\n\n**Status:** open\n**Raised:** 2026-11-02\n",
          [`${DIVISION}/tasks/T-333333333333-three.md`]: "# Task Three\n\n**Status:** open\n**Raised:** 2026-11-03\n",
          [`${DIVISION}/tasks/T-444444444444-four.md`]: "# Task Four\n\n**Status:** open\n**Raised:** 2026-11-04\n",
        },
      });
      ageFiles(checkout);
      const sources = fakeSources({ workspaces: { [PROJECT]: [reposWs] } });
      expect(idsOf(await listRecords(QUERY, sources))).toEqual([
        "T-444444444444",
        "T-333333333333",
        "T-222222222222",
        "T-111111111111",
      ]);

      // 1) Change file 1 in place; 2) replace file 2 with a new file; 3) remove file 3; 4) replace file 4 with a symlink.
      write(
        path.join(checkout, DIVISION, "tasks", "T-111111111111-one.md"),
        "# Task One Changed\n\n**Status:** blocked\n**Raised:** 2026-11-01\n",
      );
      const fileTwo = path.join(checkout, DIVISION, "tasks", "T-222222222222-two.md");
      fs.rmSync(fileTwo);
      write(fileTwo, "# Task Two Replaced\n\n**Status:** done\n**Raised:** 2026-11-02\n");
      fs.rmSync(path.join(checkout, DIVISION, "tasks", "T-333333333333-three.md"));
      const fileFour = path.join(checkout, DIVISION, "tasks", "T-444444444444-four.md");
      fs.rmSync(fileFour);
      fs.symlinkSync(target, fileFour);
      moveHead(checkout, "c".repeat(40));

      const after = await listRecords(QUERY, sources);
      expect(after.ok && after.truncated).toBe(true);
      expect(idsOf(after)).toEqual(["T-222222222222", "T-111111111111"]);
      expect(titlesOf(after)).toEqual(["Task Two Replaced", "Task One Changed"]);
      expect(JSON.stringify(after)).not.toContain("Leaked outside file");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("masks records read before a secret is added or changed on the very next answer", async () => {
    const firstSecret = fakeCredential("first");
    const secondSecret = fakeCredential("second");
    const checkout = makeCheckout(path.join(reposWs, "arc", "arc-repos", "example-plan-repo"), {
      files: {
        [`${DIVISION}/tasks/T-111111111111-one.md`]: `# One _${firstSecret}_\n\n**Status:** open\n`,
        [`${DIVISION}/tasks/T-222222222222-two.md`]: `# Two ${secondSecret}\n\n**Status:** open\n`,
      },
    });
    ageFiles(checkout);
    const before = await listRecords(QUERY, fakeSources({ workspaces: { [PROJECT]: [reposWs] } }));
    // plainText drops `_` when unmasked, so the secret's letters appear before masking and vanish once added.
    expect(before.ok && JSON.stringify(before)).toContain(firstSecret.replaceAll("_", ""));
    expect(counted.parses).toBe(2);

    // Same HEAD, secret added: must re-parse and mask immediately.
    const added = await listRecords(
      QUERY,
      fakeSources({ workspaces: { [PROJECT]: [reposWs] }, secrets: [{ name: "S1", value: firstSecret }] }),
    );
    expect(added.ok && JSON.stringify(added)).not.toContain(firstSecret);
    expect(added.ok && JSON.stringify(added)).not.toContain(firstSecret.replaceAll("_", ""));
    expect(added.ok && JSON.stringify(added)).toContain(secondSecret.replaceAll("_", ""));
    expect(counted.parses).toBe(4);

    // Moved HEAD, secret rotated/changed: must re-parse every file and mask the new secret.
    moveHead(checkout, "d".repeat(40));
    const rotated = await listRecords(
      QUERY,
      fakeSources({
        workspaces: { [PROJECT]: [reposWs] },
        secrets: [
          { name: "S1", value: firstSecret },
          { name: "S2", value: secondSecret },
        ],
      }),
    );
    expect(rotated.ok && JSON.stringify(rotated)).not.toContain(firstSecret);
    expect(rotated.ok && JSON.stringify(rotated)).not.toContain(firstSecret.replaceAll("_", ""));
    expect(rotated.ok && JSON.stringify(rotated)).not.toContain(secondSecret);
    expect(rotated.ok && JSON.stringify(rotated)).not.toContain(secondSecret.replaceAll("_", ""));
    expect(counted.parses).toBe(6);
  });
});

describe("parse-time secret masking and parallel named-repo reads", () => {
  it("masks secrets in record paths, URLs, and markdown-split fields identically across cold and warm reads", async () => {
    const pathToken = ["path", "tok", "value", "12345"].join("");
    const splitToken = ["split", "tok", "value", "98765"].join("_");
    const checkout = makeCheckout(path.join(reposWs, "arc", "arc-repos", "example-plan-repo"), {
      files: {
        [`${DIVISION}/tasks/T-111111111111-${pathToken}.md`]: `# Heading\n\n**Owner:** **${splitToken}**\n**Status:** open\n`,
      },
    });
    ageFiles(checkout);
    const sources = fakeSources({
      workspaces: { [PROJECT]: [reposWs] },
      secrets: [
        { name: "P", value: pathToken },
        { name: "S", value: splitToken },
      ],
    });
    const cold = await listRecords(QUERY, sources);
    const warm = await listRecords(QUERY, sources);
    expect(warm).toEqual(cold);
    const wire = JSON.stringify(warm);
    expect(wire).not.toContain(pathToken);
    expect(wire).not.toContain(splitToken);
    expect(warm.ok && warm.items[0]?.file).toContain("[masked]");
    expect(warm.ok && warm.items[0]?.url).toContain(encodeURIComponent("[masked]"));
    expect(warm.ok && warm.items[0]?.owner).toBe("[masked]");
  });

  it("reads multiple named repos in parallel while preserving exact order, totals, and missing entries", async () => {
    const lines = ["<!-- records-repos -->"];
    for (let i = 0; i < 4; i += 1) {
      makeCheckout(path.join(reposWs, "arc", "arc-repos", `repo-${i}`), {
        url: scpOrigin(`example-org/repo-${i}.git`),
        files: {
          [`${DIVISION}/tasks/T-${String(i + 1).repeat(12)}-x.md`]: `# Repo ${i}\n\n**Status:** open\n**Raised:** 2026-11-0${i + 1}\n`,
        },
      });
      lines.push(`- Repo ${i}: \`example-org/repo-${i}\``);
    }
    lines.push("- Missing: `example-org/no-such-repo`");
    write(path.join(reposWs, "arc", "ARC.md"), lines.join("\n"));
    const sources = fakeSources({ workspaces: { [PROJECT]: [emptyWs, reposWs] } });

    const first = await listRecords(QUERY, sources);
    const second = await listRecords(QUERY, sources);
    expect(second).toEqual(first);
    expect(idsOf(first)).toEqual(["T-444444444444", "T-333333333333", "T-222222222222", "T-111111111111"]);
    expect(first.ok && first.missing).toEqual([
      { repo: "example-org/no-such-repo", name: "Missing", code: "not_found" },
    ]);
  });

  it("caps concurrent named-repo reads so multi-repo lists do not saturate the thread pool", async () => {
    const lines = ["<!-- records-repos -->"];
    for (let i = 0; i < 8; i += 1) {
      makeCheckout(path.join(reposWs, "arc", "arc-repos", `capped-${i}`), {
        url: scpOrigin(`example-org/capped-${i}.git`),
        files: {
          [`${DIVISION}/tasks/T-${String(i + 1).repeat(12)}-x.md`]: `# Capped ${i}\n\n**Status:** open\n**Raised:** 2026-11-0${i + 1}\n`,
        },
      });
      lines.push(`- Capped ${i}: \`example-org/capped-${i}\``);
    }
    write(path.join(reposWs, "arc", "ARC.md"), lines.join("\n"));
    const base = fakeSources({ workspaces: { [PROJECT]: [reposWs] } });
    const basePolicy = base.protectedPaths();
    let active = 0;
    let maxActive = 0;
    const origCheck = basePolicy.assertFolderHoldsNoProtectedPath.bind(basePolicy);
    vi.spyOn(basePolicy, "assertFolderHoldsNoProtectedPath").mockImplementation(async (params) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return await origCheck(params);
      } finally {
        active -= 1;
      }
    });
    const sources: RecordsSources = {
      ...base,
      protectedPaths: () => basePolicy,
    };
    const answer = await listRecords(QUERY, sources);
    expect(answer.ok && answer.items).toHaveLength(8);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(3);
  });
});
