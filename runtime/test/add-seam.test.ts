import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * scripts/add-seam.mjs registers a plugin-sdk seam in the four places a seam
 * has to be registered since THE FLIP retired the plugin-facing half (the
 * ambient d.ts mirror, the harness sdk-mocks and the plugin-import census
 * died with plugin/src and plugin/test -- their cases here retired with
 * them, reasons in the commit). The failure the tool still exists to
 * prevent is a partial registration: a seam with an entrypoint but no
 * package export type-checks and then cannot be resolved; one with no
 * budget row is invisible to the guard that keeps seams out of the channel
 * extensions.
 *
 * Everything here runs against a temporary FIXTURE repository, never a real
 * seam: a real one would make the test a restatement of the tree, and a green
 * run would prove only that nobody had changed the tree that day.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const SCRIPT = path.join(REPO_ROOT, "runtime/scripts/add-seam.mjs");

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type Run = { status: number; stdout: string; stderr: string };

function run(root: string, args: string[]): Run {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args, "--root", root], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

const put = (root: string, rel: string, text: string) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, "utf8");
};
const readJson = (root: string, rel: string) => JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
const readText = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

/** A repository with the registration files and one already-registered seam. */
function fixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "add-seam-"));
  created.push(root);

  put(root, "runtime/src/plugin-sdk/player-one-old.ts", `export const old = 1;\n`);
  put(root, "runtime/src/plugin-sdk/leaf.ts", `export const leaf = 2;\n`);
  put(
    root,
    "runtime/src/plugin-sdk/player-one-fixture.ts",
    `import { leaf } from "./leaf";\nexport const fixtureValue = leaf;\nexport function fixtureFn() {\n  return fixtureValue;\n}\n`,
  );
  for (const entry of ["index", "player-one-old"]) {
    put(
      root,
      `runtime/scripts/lib/plugin-sdk-entrypoints/${entry}.json`,
      `${JSON.stringify({ subpath: entry }, null, 2)}\n`,
    );
  }
  put(
    root,
    "runtime/package.json",
    `${JSON.stringify(
      {
        name: "easy",
        exports: {
          ".": { default: "./dist/index.js" },
          "./plugin-sdk": { types: "./dist/plugin-sdk/index.d.ts", default: "./dist/plugin-sdk/index.js" },
          "./plugin-sdk/player-one-old": {
            types: "./dist/plugin-sdk/player-one-old.d.ts",
            default: "./dist/plugin-sdk/player-one-old.js",
          },
          "./package.json": "./package.json",
        },
      },
      null,
      2,
    )}\n`,
  );
  put(
    root,
    "runtime/src/plugin-sdk/budgets/player-one-old.json",
    `${JSON.stringify({ subpath: "player-one-old", modules: 1 }, null, 2)}\n`,
  );
  put(
    root,
    "platform-tests/vitest.config.ts",
    [
      `export default {`,
      `  test: {`,
      `    alias: [`,
      `      {`,
      `        // LAST RESORT, and it must stay last: every explicit entry above wins.`,
      `        find: /^(?:easy|openclaw)\\/plugin-sdk\\/(.+)$/,`,
      `        replacement: resolve(__dirname, "../runtime/src/plugin-sdk/$1.ts"),`,
      `      },`,
      `    ],`,
      `  },`,
      `};`,
      ``,
    ].join("\n"),
  );
  return root;
}

describe("add-seam.mjs", () => {
  it("leaves a fresh seam consistent across every registration", () => {
    const root = fixture();

    // Before: the seam module exists and nothing else knows about it.
    const before = run(root, ["--check", "player-one-fixture"]);
    expect(before.status).toBe(1);
    expect(before.stdout).toContain("no entrypoint file");
    expect(before.stdout).toContain("no budget file");

    const added = run(root, ["player-one-fixture"]);
    expect(added.stderr).toBe("");
    expect(added.status).toBe(0);

    // 1. entrypoint
    expect(readJson(root, "runtime/scripts/lib/plugin-sdk-entrypoints/player-one-fixture.json")).toEqual({
      subpath: "player-one-fixture",
    });
    // 2. package export, in the shape the exports sync writes
    expect(readJson(root, "runtime/package.json").exports["./plugin-sdk/player-one-fixture"]).toEqual({
      types: "./dist/plugin-sdk/player-one-fixture.d.ts",
      default: "./dist/plugin-sdk/player-one-fixture.js",
    });
    // ... the block is sorted, and the keys that are not plugin-sdk keep their place
    expect(Object.keys(readJson(root, "runtime/package.json").exports)).toEqual([
      ".",
      "./plugin-sdk",
      "./plugin-sdk/player-one-fixture",
      "./plugin-sdk/player-one-old",
      "./package.json",
    ]);
    // 3. NO tests alias. The catch-all already maps every subpath to its runtime
    // source, which is exactly what an explicit seam entry used to say; writing
    // one would put this lane on the same line as every other lane's for no
    // change in resolution. (The ambient d.ts and harness-mock registrations
    // retired with the plugin -- THE FLIP.)
    const vitestConfig = readText(root, "platform-tests/vitest.config.ts");
    expect(vitestConfig).not.toContain("player-one-fixture");
    // 4. a MEASURED budget file: the seam module plus its one leaf
    const budget = readJson(root, "runtime/src/plugin-sdk/budgets/player-one-fixture.json");
    expect(budget.subpath).toBe("player-one-fixture");
    expect(budget.modules).toBe(2);

    // And the check the coordinator runs agrees.
    const after = run(root, ["--check", "player-one-fixture"]);
    expect(after.stdout).toContain("all registrations consistent");
    expect(after.status).toBe(0);
  });

  it("derives the export block in sorted order, leaving other keys alone", () => {
    // Two regressions meet here. The block used to be REBUILT in the entrypoint
    // list's order, so any key whose position differed was silently re-sorted
    // and one lane's diff carried four other lanes' entries (lane-10,
    // 2026-08-29). The fix for that -- append one key after the last
    // ./plugin-sdk entry -- put every lane's export on the same line instead,
    // which is what conflicted three times the same day.
    //
    // Sorting by key settles both: the block is rebuilt every run, so it is
    // stable rather than order-dependent, and a name lands where its own
    // spelling puts it, which no other lane shares.
    const root = fixture();
    const pkgPath = path.join(root, "runtime/package.json");
    const pkg = JSON.parse(readText(root, "runtime/package.json"));
    // Deliberately out of order, and with a non-plugin-sdk key on each side.
    pkg.exports = {
      ".": pkg.exports["."],
      "./plugin-sdk/player-one-old": pkg.exports["./plugin-sdk/player-one-old"],
      "./plugin-sdk": pkg.exports["./plugin-sdk"],
      "./package.json": pkg.exports["./package.json"],
    };
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    const beforeExports = JSON.parse(readText(root, "runtime/package.json")).exports;

    const added = run(root, ["player-one-fixture"]);
    expect(added.stderr).toBe("");
    expect(added.status).toBe(0);

    const after = readJson(root, "runtime/package.json").exports;
    expect(Object.keys(after)).toEqual([
      ".",
      "./plugin-sdk",
      "./plugin-sdk/player-one-fixture",
      "./plugin-sdk/player-one-old",
      "./package.json",
    ]);
    expect(after["./plugin-sdk/player-one-fixture"]).toEqual({
      types: "./dist/plugin-sdk/player-one-fixture.d.ts",
      default: "./dist/plugin-sdk/player-one-fixture.js",
    });
    // Every pre-existing entry keeps its VALUE; only the block's order moved.
    for (const key of Object.keys(beforeExports)) {
      expect(after[key]).toEqual(beforeExports[key]);
    }
    // Control: the loop above would pass on an empty diff too, so prove the run
    // actually added something.
    expect(Object.keys(after)).toHaveLength(Object.keys(beforeExports).length + 1);
  });

  it("is idempotent: a second run changes nothing", () => {
    const root = fixture();
    run(root, ["player-one-fixture"]);
    const files = [
      "runtime/scripts/lib/plugin-sdk-entrypoints/player-one-fixture.json",
      "runtime/package.json",
      "platform-tests/vitest.config.ts",
      "runtime/src/plugin-sdk/budgets/player-one-fixture.json",
    ];
    const snapshot = files.map((file) => readText(root, file));

    const second = run(root, ["player-one-fixture"]);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("nothing to do");
    expect(files.map((file) => readText(root, file))).toEqual(snapshot);
  });
  it("refuses to write a budget row for a seam that reaches a channel extension", () => {
    const root = fixture();
    put(root, "runtime/extensions/discord/index.ts", `export const discord = 1;\n`);
    put(
      root,
      "runtime/src/plugin-sdk/player-one-leaky.ts",
      `import { discord } from "../../extensions/discord/index";\nexport const leaky = discord;\n`,
    );
    const result = run(root, ["player-one-leaky"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reaches a channel extension");
    expect(result.stderr).toContain("extensions/discord/index.ts");
    expect(fs.existsSync(path.join(root, "runtime/src/plugin-sdk/budgets/player-one-leaky.json"))).toBe(false);
  });

  it("refuses to register a seam whose module does not exist", () => {
    const root = fixture();
    const result = run(root, ["player-one-imaginary"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("write runtime/src/plugin-sdk/player-one-imaginary.ts first");
    expect(fs.existsSync(path.join(root, "runtime/scripts/lib/plugin-sdk-entrypoints/player-one-imaginary.json"))).toBe(
      false,
    );
  });

  it("--check-all names the seam with the gap and exits 1", () => {
    // Reshaped with the flip: the old gap here was the plugin-import census
    // demanding a harness mock, which retired with the plugin. The surviving
    // gap class is a registration losing a limb -- here, the package export.
    const root = fixture();
    const clean = run(root, ["--check-all"]);
    expect(clean.status).toBe(0);
    expect(clean.stdout).toContain("0 with gaps");

    const pkgPath = path.join(root, "runtime/package.json");
    const pkg = JSON.parse(readText(root, "runtime/package.json"));
    delete pkg.exports["./plugin-sdk/player-one-old"];
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

    const result = run(root, ["--check-all"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("player-one-old");
    expect(result.stdout).toContain('no "./plugin-sdk/player-one-old" export');
    expect(result.stdout).toContain("1 seams checked");
  });

  it("--check-all sees a seam that has artefacts but NO entrypoint", () => {
    // The check iterates registered entrypoints, so a seam whose entrypoint is
    // missing is not a gap in that list -- it is absent from it. On 2026-08-29 a
    // rebase onto the per-file registration dropped two seams' entrypoints, the
    // run reported "0 with gaps", and the only thing that noticed was looking
    // for the four files by name. A seam is now also discovered from the
    // artefacts that exist ONLY for a seam.
    const root = fixture();
    put(
      root,
      "runtime/src/plugin-sdk/budgets/player-one-orphan.json",
      `${JSON.stringify({ subpath: "player-one-orphan", modules: 1 }, null, 2)}\n`,
    );

    const result = run(root, ["--check-all"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("player-one-orphan");
    expect(result.stdout).toContain("no entrypoint file");
  });
  it("flags an explicit tests alias that only restates the catch-all", () => {
    // The control for the check above: it must actually fire, or "no redundant
    // alias" is a clean zero from a finder aimed one level off. Fifty such
    // entries were deleted on 2026-08-29 and this is what stops them returning.
    const root = fixture();
    run(root, ["player-one-fixture"]);
    expect(run(root, ["--check", "player-one-fixture"]).status).toBe(0);

    const config = readText(root, "platform-tests/vitest.config.ts");
    put(
      root,
      "platform-tests/vitest.config.ts",
      config.replace(
        "      {\n        // LAST RESORT",
        [
          "      {",
          "        find: /^(?:easy|openclaw)\\/plugin-sdk\\/player-one-fixture$/,",
          '        replacement: resolve(__dirname, "../runtime/src/plugin-sdk/player-one-fixture.ts"),',
          "      },",
          "      {",
          "        // LAST RESORT",
        ].join("\n"),
      ),
    );

    const flagged = run(root, ["--check", "player-one-fixture"]);
    expect(flagged.status).toBe(1);
    expect(flagged.stdout).toContain("only restates the catch-all");
  });
});
