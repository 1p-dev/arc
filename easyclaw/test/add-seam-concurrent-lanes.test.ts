import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Two lanes registering two seams at the same time must not conflict.
 *
 * This is the failure the registration layout was changed to prevent. On
 * 2026-08-29 three pairs of lanes each added a seam and each pair rebased into a
 * conflict, every time at the SAME insertion point: the last entry of the
 * entrypoint array, the last row of SEAM_BUDGETS, the line before the tests
 * catch-all, and the end of the package.json export block. Four files, one
 * shared line each, and neither lane had read the file it broke.
 *
 * Asserted the way it actually happens: two real git branches off one base, one
 * `add-seam` run on each, and a real merge. Not a line-range comparison -- git's
 * merge is the thing that failed, so git's merge is the thing that has to pass.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const SCRIPT = path.join(REPO_ROOT, "easyclaw/scripts/add-seam.mjs");
const REAL_GENERATOR = path.join(REPO_ROOT, "plugin/scripts/generate-sdk-mocks.mjs");

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(root: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "lane",
      GIT_AUTHOR_EMAIL: "lane@example.invalid",
      GIT_COMMITTER_NAME: "lane",
      GIT_COMMITTER_EMAIL: "lane@example.invalid",
    },
  });
}

function addSeam(root: string, name: string): void {
  execFileSync(process.execPath, [SCRIPT, name, "--exports", path.join(root, "exports-body.d.ts"), "--root", root], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const put = (root: string, rel: string, text: string) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, "utf8");
};

/**
 * A repository carrying every registration point, with a realistic spread of
 * already-registered subpaths.
 *
 * The spread matters. A fixture holding three subpaths puts the whole export
 * block inside git's three lines of merge context, so ANY two additions look
 * like one edit and the test reports a conflict the real 183-entry file would
 * never have. One name per letter is enough to separate them the way the real
 * manifest does.
 */
function fixture(seams: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "add-seam-lanes-"));
  created.push(root);

  const existing = "abcdefghijklmnopqrstuvwxyz".split("").map((letter) => `easy-${letter}${letter}`);
  put(root, "easyclaw/src/plugin-sdk/leaf.ts", `export const leaf = 2;\n`);
  for (const name of [...existing, ...seams]) {
    put(
      root,
      `easyclaw/src/plugin-sdk/${name}.ts`,
      `import { leaf } from "./leaf";\nexport const seamValue = leaf;\n`,
    );
  }
  for (const entry of ["index", ...existing]) {
    put(
      root,
      `easyclaw/scripts/lib/plugin-sdk-entrypoints/${entry}.json`,
      `${JSON.stringify({ subpath: entry }, null, 2)}\n`,
    );
  }
  for (const name of existing) {
    put(
      root,
      `easyclaw/src/plugin-sdk/budgets/${name}.json`,
      `${JSON.stringify({ subpath: name, modules: 2 }, null, 2)}\n`,
    );
  }
  const exports: Record<string, unknown> = {
    ".": { default: "./dist/index.js" },
    "./plugin-sdk": {
      types: "./dist/plugin-sdk/index.d.ts",
      default: "./dist/plugin-sdk/index.js",
    },
  };
  for (const name of existing) {
    exports[`./plugin-sdk/${name}`] = {
      types: `./dist/plugin-sdk/${name}.d.ts`,
      default: `./dist/plugin-sdk/${name}.js`,
    };
  }
  exports["./package.json"] = "./package.json";
  put(root, "easyclaw/package.json", `${JSON.stringify({ name: "easy", exports }, null, 2)}\n`);

  put(root, "plugin/src/consumer.ts", `export const used = 1;\n`);
  put(root, "plugin/test/real-seams.json", `{\n  "_why": "fixture"\n}\n`);
  fs.mkdirSync(path.join(root, "plugin/test/sdk-mocks"), { recursive: true });
  fs.mkdirSync(path.join(root, "plugin/scripts"), { recursive: true });
  fs.copyFileSync(REAL_GENERATOR, path.join(root, "plugin/scripts/generate-sdk-mocks.mjs"));
  put(
    root,
    "tests/vitest.config.ts",
    [
      `export default {`,
      `  test: {`,
      `    alias: [`,
      `      {`,
      `        // LAST RESORT, and it must stay last.`,
      `        find: /^(?:easy|openclaw)\\/plugin-sdk\\/(.+)$/,`,
      `        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/$1.ts"),`,
      `      },`,
      `    ],`,
      `  },`,
      `};`,
      ``,
    ].join("\n"),
  );
  put(root, "exports-body.d.ts", `export const seamValue: number;\n`);

  git(root, ["init", "-q", "-b", "base"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  return root;
}

/** Register `name` on its own branch off `base`, exactly as a lane would. */
function laneBranch(root: string, branch: string, name: string): void {
  git(root, ["checkout", "-q", "-b", branch, "base"]);
  addSeam(root, name);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", `seam ${name}`]);
}

function mergeSecondIntoFirst(root: string, first: string, second: string) {
  git(root, ["checkout", "-q", first]);
  try {
    git(root, ["merge", "--no-edit", second]);
    return { conflicted: [] as string[] };
  } catch {
    const conflicted = git(root, ["diff", "--name-only", "--diff-filter=U"])
      .split("\n")
      .filter(Boolean);
    return { conflicted };
  }
}

describe("two lanes registering seams at once", () => {
  it("merges cleanly when the two seam names sort apart", () => {
    // The real case, and the one that failed three times: two chunks, two
    // unrelated names. Every registration point is either a file of its own or
    // a derived block the two names land in different parts of.
    const root = fixture(["easy-alpha", "easy-yankee"]);
    laneBranch(root, "lane-a", "easy-alpha");
    laneBranch(root, "lane-b", "easy-yankee");

    expect(mergeSecondIntoFirst(root, "lane-a", "lane-b").conflicted).toEqual([]);

    // And both seams survive the merge, fully registered.
    for (const name of ["easy-alpha", "easy-yankee"]) {
      const check = execFileSync(
        process.execPath,
        [SCRIPT, "--check", name, "--root", root],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      expect(check).toContain("all registrations consistent");
    }
    const exports = JSON.parse(
      fs.readFileSync(path.join(root, "easyclaw/package.json"), "utf8"),
    ).exports;
    expect(Object.keys(exports)).toContain("./plugin-sdk/easy-alpha");
    expect(Object.keys(exports)).toContain("./plugin-sdk/easy-yankee");
  });

  it("keeps the per-seam files conflict-free even when the names sort adjacently", () => {
    // The worst case for anything ordered: two names that sort into the SAME gap,
    // so a sorted block puts both insertions at one position and git sees two
    // edits to one place. The per-seam registration points do not care -- they
    // are different files.
    //
    // package.json cannot become a directory: it is the manifest Node resolves
    // through and the one src/plugins/sdk-alias.ts enumerates, so it stays a
    // shared file and this is the residual case. It is a mechanical fix rather
    // than a judgement -- the block is fully derived, so
    // `pnpm plugin-sdk:sync-exports` regenerates it -- and it is documented in
    // the migration-lane skill.
    const root = fixture(["easy-mid-a", "easy-mid-b"]);
    laneBranch(root, "lane-a", "easy-mid-a");
    laneBranch(root, "lane-b", "easy-mid-b");

    const { conflicted } = mergeSecondIntoFirst(root, "lane-a", "lane-b");
    // Stated exactly, so this test says which file is still shared rather than
    // implying none is. Anything MORE than package.json here is a regression.
    expect(conflicted).toEqual(["easyclaw/package.json"]);
  });

  it("never touches the tests alias or the guard, whoever adds the seam", () => {
    // Two of the four original insertion points are gone entirely rather than
    // made merge-free: add-seam writes no alias (the catch-all covers it) and no
    // row in the guard (the budget is its own file).
    const root = fixture(["easy-alpha"]);
    const before = {
      alias: fs.readFileSync(path.join(root, "tests/vitest.config.ts"), "utf8"),
    };
    addSeam(root, "easy-alpha");
    expect(fs.readFileSync(path.join(root, "tests/vitest.config.ts"), "utf8")).toBe(before.alias);
    expect(git(root, ["status", "--porcelain"])).not.toContain("tests/vitest.config.ts");
  });
});
