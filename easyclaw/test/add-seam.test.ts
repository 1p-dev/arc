import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * scripts/add-seam.mjs registers a plugin-sdk seam in the seven places a seam
 * has to be registered. The failure it exists to prevent is a partial
 * registration: a seam with an entrypoint but no package export type-checks and
 * then cannot be resolved by the bundler; one with no harness mock leaves every
 * plugin suite that touches it dead at collection; one with no SEAM_BUDGETS row
 * is invisible to the guard that keeps seams out of the channel extensions.
 *
 * Everything here runs against a temporary FIXTURE repository, never a real
 * seam: a real one would make the test a restatement of the tree, and a green
 * run would prove only that nobody had changed the tree that day. The fixture
 * carries the real generator (copied, not stubbed) so "the generator ran" is a
 * fact rather than a mocked call.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const SCRIPT = path.join(REPO_ROOT, "easyclaw/scripts/add-seam.mjs");
const REAL_GENERATOR = path.join(REPO_ROOT, "plugin/scripts/generate-sdk-mocks.mjs");

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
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
const readJson = (root: string, rel: string) =>
  JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
const readText = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

/** A repository with all five registration files and one already-registered seam. */
function fixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "add-seam-"));
  created.push(root);

  put(root, "easyclaw/src/plugin-sdk/easy-old.ts", `export const old = 1;\n`);
  put(root, "easyclaw/src/plugin-sdk/leaf.ts", `export const leaf = 2;\n`);
  put(
    root,
    "easyclaw/src/plugin-sdk/easy-fixture.ts",
    `import { leaf } from "./leaf";\nexport const fixtureValue = leaf;\nexport function fixtureFn() {\n  return fixtureValue;\n}\n`,
  );
  for (const entry of ["index", "easy-old"]) {
    put(
      root,
      `easyclaw/scripts/lib/plugin-sdk-entrypoints/${entry}.json`,
      `${JSON.stringify({ subpath: entry }, null, 2)}\n`,
    );
  }
  put(
    root,
    "easyclaw/package.json",
    `${JSON.stringify(
      {
        name: "easy",
        exports: {
          ".": { default: "./dist/index.js" },
          "./plugin-sdk": { types: "./dist/plugin-sdk/index.d.ts", default: "./dist/plugin-sdk/index.js" },
          "./plugin-sdk/easy-old": {
            types: "./dist/plugin-sdk/easy-old.d.ts",
            default: "./dist/plugin-sdk/easy-old.js",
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
    "easyclaw/src/plugin-sdk/budgets/easy-old.json",
    `${JSON.stringify({ subpath: "easy-old", modules: 1 }, null, 2)}\n`,
  );
  put(
    root,
    "plugin/src/types/openclaw-plugin-sdk.d.ts",
    `declare module "easy/plugin-sdk/easy-old" {\n  export const old: number;\n}\n`,
  );
  put(
    root,
    "plugin/src/consumer.ts",
    `import { fixtureFn } from "easy/plugin-sdk/easy-fixture";\nimport { old } from "easy/plugin-sdk/easy-old";\nexport const used = fixtureFn() + old;\n`,
  );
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
      `        // LAST RESORT, and it must stay last: every explicit entry above wins.`,
      `        find: /^(?:easy|openclaw)\\/plugin-sdk\\/(.+)$/,`,
      `        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/$1.ts"),`,
      `      },`,
      `    ],`,
      `  },`,
      `};`,
      ``,
    ].join("\n"),
  );
  put(root, "exports-body.d.ts", `export const fixtureValue: number;\nexport function fixtureFn(): number;\n`);
  return root;
}

describe("add-seam.mjs", () => {
  it("leaves a fresh seam consistent across every registration", () => {
    const root = fixture();

    // Before: the seam module exists and nothing else knows about it.
    const before = run(root, ["--check", "easy-fixture"]);
    expect(before.status).toBe(1);
    expect(before.stdout).toContain("no entrypoint file");
    expect(before.stdout).toContain("no ambient declare block");
    expect(before.stdout).toContain("no budget file");

    const added = run(root, ["easy-fixture", "--exports", path.join(root, "exports-body.d.ts")]);
    expect(added.stderr).toBe("");
    expect(added.status).toBe(0);

    // 1. entrypoint
    expect(readJson(root, "easyclaw/scripts/lib/plugin-sdk-entrypoints/easy-fixture.json")).toEqual({
      subpath: "easy-fixture",
    });
    // 2. package export, in the shape the exports sync writes
    expect(readJson(root, "easyclaw/package.json").exports["./plugin-sdk/easy-fixture"]).toEqual({
      types: "./dist/plugin-sdk/easy-fixture.d.ts",
      default: "./dist/plugin-sdk/easy-fixture.js",
    });
    // ... the block is sorted, and the keys that are not plugin-sdk keep their place
    expect(Object.keys(readJson(root, "easyclaw/package.json").exports)).toEqual([
      ".",
      "./plugin-sdk",
      "./plugin-sdk/easy-fixture",
      "./plugin-sdk/easy-old",
      "./package.json",
    ]);
    // 3. ambient block, carrying the body given on the command line
    const ambient = readText(root, "plugin/src/types/openclaw-plugin-sdk-easy-fixture.d.ts");
    expect(ambient).toContain(`declare module "easy/plugin-sdk/easy-fixture" {`);
    expect(ambient).toContain("export function fixtureFn(): number;");
    // 4. NO tests alias. The catch-all already maps every subpath to its gateway
    // source, which is exactly what an explicit seam entry used to say; writing
    // one would put this lane on the same line as every other lane's for no
    // change in resolution.
    const vitestConfig = readText(root, "tests/vitest.config.ts");
    expect(vitestConfig).not.toContain("easy-fixture");
    // 5. the harness mock the real generator wrote from plugin/src's own imports
    const mock = readText(root, "plugin/test/sdk-mocks/easy-fixture.ts");
    expect(mock).toContain("export const fixtureFn = vi.fn();");
    // 6. a MEASURED budget file: the seam module plus its one leaf
    const budget = readJson(root, "easyclaw/src/plugin-sdk/budgets/easy-fixture.json");
    expect(budget.subpath).toBe("easy-fixture");
    expect(budget.modules).toBe(2);

    // And the check the coordinator runs agrees.
    const after = run(root, ["--check", "easy-fixture"]);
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
    const pkgPath = path.join(root, "easyclaw/package.json");
    const pkg = JSON.parse(readText(root, "easyclaw/package.json"));
    // Deliberately out of order, and with a non-plugin-sdk key on each side.
    pkg.exports = {
      ".": pkg.exports["."],
      "./plugin-sdk/easy-old": pkg.exports["./plugin-sdk/easy-old"],
      "./plugin-sdk": pkg.exports["./plugin-sdk"],
      "./package.json": pkg.exports["./package.json"],
    };
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    const beforeExports = JSON.parse(readText(root, "easyclaw/package.json")).exports;

    const added = run(root, ["easy-fixture", "--exports", path.join(root, "exports-body.d.ts")]);
    expect(added.stderr).toBe("");
    expect(added.status).toBe(0);

    const after = readJson(root, "easyclaw/package.json").exports;
    expect(Object.keys(after)).toEqual([
      ".",
      "./plugin-sdk",
      "./plugin-sdk/easy-fixture",
      "./plugin-sdk/easy-old",
      "./package.json",
    ]);
    expect(after["./plugin-sdk/easy-fixture"]).toEqual({
      types: "./dist/plugin-sdk/easy-fixture.d.ts",
      default: "./dist/plugin-sdk/easy-fixture.js",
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
    run(root, ["easy-fixture", "--exports", path.join(root, "exports-body.d.ts")]);
    const files = [
      "easyclaw/scripts/lib/plugin-sdk-entrypoints/easy-fixture.json",
      "easyclaw/package.json",
      "plugin/src/types/openclaw-plugin-sdk-easy-fixture.d.ts",
      "tests/vitest.config.ts",
      "easyclaw/src/plugin-sdk/budgets/easy-fixture.json",
    ];
    const snapshot = files.map((file) => readText(root, file));

    const second = run(root, ["easy-fixture", "--exports", path.join(root, "exports-body.d.ts")]);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("nothing to do");
    expect(files.map((file) => readText(root, file))).toEqual(snapshot);
  });

  it("updates the ambient block in place when it already lives in the monolithic d.ts", () => {
    const root = fixture();
    put(root, "exports-body.d.ts", `export const old: number;\nexport const alsoOld: string;\n`);
    const result = run(root, ["easy-old", "--exports", path.join(root, "exports-body.d.ts")]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("updated the block in plugin/src/types/openclaw-plugin-sdk.d.ts");
    const monolith = readText(root, "plugin/src/types/openclaw-plugin-sdk.d.ts");
    expect(monolith).toContain("export const alsoOld: string;");
    // One declaration, not two: a second `declare module` for the same specifier
    // merges silently and the stale half keeps answering.
    expect(monolith.match(/declare module "easy\/plugin-sdk\/easy-old"/g)).toHaveLength(1);
    expect(fs.existsSync(path.join(root, "plugin/src/types/openclaw-plugin-sdk-easy-old.d.ts"))).toBe(false);
  });

  it("refuses to write a budget row for a seam that reaches a channel extension", () => {
    const root = fixture();
    put(root, "easyclaw/extensions/discord/index.ts", `export const discord = 1;\n`);
    put(
      root,
      "easyclaw/src/plugin-sdk/easy-leaky.ts",
      `import { discord } from "../../extensions/discord/index";\nexport const leaky = discord;\n`,
    );
    const result = run(root, ["easy-leaky", "--exports", path.join(root, "exports-body.d.ts")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reaches a channel extension");
    expect(result.stderr).toContain("extensions/discord/index.ts");
    expect(
      fs.existsSync(path.join(root, "easyclaw/src/plugin-sdk/budgets/easy-leaky.json")),
    ).toBe(false);
  });

  it("refuses to register a seam whose module does not exist", () => {
    const root = fixture();
    const result = run(root, ["easy-imaginary", "--exports", path.join(root, "exports-body.d.ts")]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("write easyclaw/src/plugin-sdk/easy-imaginary.ts first");
    expect(
      fs.existsSync(
        path.join(root, "easyclaw/scripts/lib/plugin-sdk-entrypoints/easy-imaginary.json"),
      ),
    ).toBe(false);
  });

  it("--check-all names the seam with the gap and exits 1", () => {
    const root = fixture();
    // easy-fixture is imported by plugin/src and registered nowhere.
    const result = run(root, ["--check-all"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("easy-old");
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
    put(root, "plugin/test/sdk-mocks/easy-orphan.ts", `export const orphan = 1;\n`);
    put(
      root,
      "easyclaw/src/plugin-sdk/budgets/easy-orphan.json",
      `${JSON.stringify({ subpath: "easy-orphan", modules: 1 }, null, 2)}\n`,
    );

    const result = run(root, ["--check-all"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("easy-orphan");
    expect(result.stdout).toContain("no entrypoint file");
  });

  it("--check-all reads the ambient files for what they DECLARE, not their names", () => {
    // The control for the case above, and it is not hypothetical: deriving the
    // seam name from the ambient FILENAME reported three false gaps on its
    // first run. Those files are named for a topic, and one can declare several
    // subpaths -- `openclaw-plugin-sdk-media.d.ts` declares `agent-runtime` and
    // `media-understanding-runtime`, and there is no subpath called `media`.
    const root = fixture();
    // The fixture always has one gap of its own, so "exits 0" is not available
    // as the assertion. What must hold is that adding the file changes NOTHING.
    const before = run(root, ["--check-all"]).stdout;
    put(
      root,
      "plugin/src/types/openclaw-plugin-sdk-topic.d.ts",
      `declare module "easy/plugin-sdk/easy-old" {\n  export const old: number;\n}\n`,
    );
    const after = run(root, ["--check-all"]).stdout;

    // `easy-old` is registered and no seam called `topic` exists, so the
    // filename must not become a name.
    expect(after).not.toContain("topic");
    expect(after).toBe(before);
  });

  it("flags an explicit tests alias that only restates the catch-all", () => {
    // The control for the check above: it must actually fire, or "no redundant
    // alias" is a clean zero from a finder aimed one level off. Fifty such
    // entries were deleted on 2026-08-29 and this is what stops them returning.
    const root = fixture();
    run(root, ["easy-fixture", "--exports", path.join(root, "exports-body.d.ts")]);
    expect(run(root, ["--check", "easy-fixture"]).status).toBe(0);

    const config = readText(root, "tests/vitest.config.ts");
    put(
      root,
      "tests/vitest.config.ts",
      config.replace(
        "      {\n        // LAST RESORT",
        [
          "      {",
          "        find: /^(?:easy|openclaw)\\/plugin-sdk\\/easy-fixture$/,",
          '        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-fixture.ts"),',
          "      },",
          "      {",
          "        // LAST RESORT",
        ].join("\n"),
      ),
    );

    const flagged = run(root, ["--check", "easy-fixture"]);
    expect(flagged.status).toBe(1);
    expect(flagged.stdout).toContain("only restates the catch-all");
  });

  it("sees a consumer in the plugin ROOT file, and one that imports dynamically", () => {
    const root = fixture();

    // Both of these used to read as "not imported", and the consequence was
    // not a false gap but a MISSING one: `--check` asks for a harness mock
    // only for a subpath it believes the plugin imports, so `--check-all`
    // answered zero gaps while the harness had no double at all. Found by
    // chunk 21 -- `easy-backup` (consumed from the plugin root AND
    // dynamically), and then `easy-agent-management` and
    // `easy-llm-capture-hooks`, which had no mock file on the branch.
    for (const name of ["easy-root-only", "easy-dynamic-only"]) {
      put(root, `easyclaw/src/plugin-sdk/${name}.ts`, `export const value = 1;\n`);
      put(
        root,
        `easyclaw/scripts/lib/plugin-sdk-entrypoints/${name}.json`,
        `${JSON.stringify({ subpath: name }, null, 2)}\n`,
      );
      put(
        root,
        `easyclaw/src/plugin-sdk/budgets/${name}.json`,
        `${JSON.stringify({ subpath: name, modules: 1 }, null, 2)}\n`,
      );
      put(
        root,
        `plugin/src/types/openclaw-plugin-sdk-${name}.d.ts`,
        `declare module "easy/plugin-sdk/${name}" {\n  export const value: number;\n}\n`,
      );
    }
    const pkgPath = path.join(root, "easyclaw/package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      exports: Record<string, unknown>;
    };
    for (const name of ["easy-root-only", "easy-dynamic-only"]) {
      pkg.exports[`./plugin-sdk/${name}`] = {
        types: `./dist/plugin-sdk/${name}.d.ts`,
        default: `./dist/plugin-sdk/${name}.js`,
      };
    }
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

    // The plugin ROOT entry point, outside plugin/src entirely.
    put(
      root,
      "plugin/index.ts",
      `import { value } from "easy/plugin-sdk/easy-root-only";\nexport const bootValue = value;\n`,
    );
    // A dynamic import, with the specifier on its own line as a formatter
    // leaves it -- the pattern has to span the newline.
    put(
      root,
      "plugin/src/dynamic-consumer.ts",
      [
        `export async function load() {`,
        `  const { value } = await import(`,
        `    "easy/plugin-sdk/easy-dynamic-only"`,
        `  );`,
        `  return value;`,
        `}`,
        ``,
      ].join("\n"),
    );

    // Scoped per seam: the base fixture carries a deliberate gap of its own
    // (easy-fixture has no entrypoint), so --check-all exits 1 either way and
    // would pass this test for the wrong reason.
    for (const name of ["easy-root-only", "easy-dynamic-only"]) {
      const before = run(root, ["--check", name]);
      expect(before.status, name).toBe(1);
      expect(before.stdout + before.stderr, name).toContain("no harness mock");
    }

    // The real generator, run the way a lane runs it, closes both.
    execFileSync(process.execPath, ["scripts/generate-sdk-mocks.mjs"], {
      cwd: path.join(root, "plugin"),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(readText(root, "plugin/test/sdk-mocks/easy-root-only.ts")).toContain(
      "export const value = vi.fn();",
    );
    expect(readText(root, "plugin/test/sdk-mocks/easy-dynamic-only.ts")).toContain(
      "export const value = vi.fn();",
    );

    for (const name of ["easy-root-only", "easy-dynamic-only"]) {
      const after = run(root, ["--check", name]);
      expect(after.stdout + after.stderr, name).toContain("all registrations consistent");
      expect(after.status, name).toBe(0);
    }
  });

  it("reads .ts under plugin/scripts but never .mjs, including its own source", () => {
    const root = fixture();
    // `scripts/` is walked now and is almost all `.mjs` -- including the mock
    // generator, whose own source carries the very patterns both tools match.
    // Reading it would invent a consumer for a subpath nothing imports. The
    // walk is therefore `.ts` only, and this pins both halves of that.
    const name = "easy-scripts-only";
    put(root, `easyclaw/src/plugin-sdk/${name}.ts`, `export const value = 1;\n`);
    put(
      root,
      `easyclaw/scripts/lib/plugin-sdk-entrypoints/${name}.json`,
      `${JSON.stringify({ subpath: name }, null, 2)}\n`,
    );
    put(
      root,
      `easyclaw/src/plugin-sdk/budgets/${name}.json`,
      `${JSON.stringify({ subpath: name, modules: 1 }, null, 2)}\n`,
    );
    put(
      root,
      `plugin/src/types/openclaw-plugin-sdk-${name}.d.ts`,
      `declare module "easy/plugin-sdk/${name}" {\n  export const value: number;\n}\n`,
    );
    const pkgPath = path.join(root, "easyclaw/package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      exports: Record<string, unknown>;
    };
    pkg.exports[`./plugin-sdk/${name}`] = {
      types: `./dist/plugin-sdk/${name}.d.ts`,
      default: `./dist/plugin-sdk/${name}.js`,
    };
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

    // NEGATIVE: an .mjs script importing it is not a consumer, so no harness
    // mock is required and the seam reads as consistent without one. The real
    // generator already sits beside it in plugin/scripts.
    put(
      root,
      "plugin/scripts/tool.mjs",
      `import { value } from "easy/plugin-sdk/${name}";\nexport const v = value;\n`,
    );
    const asMjs = run(root, ["--check", name]);
    expect(asMjs.stdout + asMjs.stderr).not.toContain("no harness mock");
    expect(asMjs.status).toBe(0);

    // POSITIVE: the same import in a .ts script IS a consumer, so the missing
    // mock becomes a gap. Without this half the negative above would also pass
    // on a walk that skipped plugin/scripts entirely.
    put(
      root,
      "plugin/scripts/tool.ts",
      `import { value } from "easy/plugin-sdk/${name}";\nexport const v = value;\n`,
    );
    const asTs = run(root, ["--check", name]);
    expect(asTs.status).toBe(1);
    expect(asTs.stdout + asTs.stderr).toContain("no harness mock");
  });

  it("flags a subpath that is both mocked and routed at the real module", () => {
    const root = fixture();
    run(root, ["easy-fixture", "--exports", path.join(root, "exports-body.d.ts")]);
    put(root, "plugin/test/real-seams.json", `{\n  "_why": "fixture",\n  "easy-fixture": "real"\n}\n`);
    const result = run(root, ["--check", "easy-fixture"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("the mock is inert");
  });
});
