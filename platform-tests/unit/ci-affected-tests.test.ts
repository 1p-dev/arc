/**
 * The GRAPH STAGE of a changed-files battery: scripts/ci/affected-tests.mjs
 * picks, from a candidate lane's tests, the ones a change can affect.
 *
 * It runs here on a package small enough to reason about by hand
 * (platform-tests/fixtures/affected-tests/pkg): six tests, one importing a
 * module, one importing a module that imports another, one that only reads a
 * file by name, one that walks a directory, one that starts a process, and one
 * that imports nothing. Which of them a change affects is known in advance, so
 * every answer below is checked against that rather than against itself.
 *
 * The package is copied into a temporary tree and given a node_modules, and it
 * runs against BOTH vitest majors this repository installs -- platform-tests'
 * 3.2 and runtime's 4.1 -- because the walker the selection rests on is
 * vitest's own internal one, and it moved between them (vite-node in 3, the
 * SSR environment in 4). The tests-unit job installs both packages.
 *
 * The last block runs scripts/test-all.sh itself on that package, end to end:
 * the run a changed-files battery's job makes.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { batteryFreeEnv } from "../helpers/battery-env.js";

const ROOT = resolve(process.cwd(), "..");
const FIXTURE = join(ROOT, "platform-tests/fixtures/affected-tests/pkg");
const HELPER = join(ROOT, "scripts/ci/affected-tests.mjs");
const VITESTS: Record<string, string> = {
  "vitest 3 (platform-tests)": join(ROOT, "platform-tests/node_modules"),
  "vitest 4 (runtime)": join(ROOT, "runtime/node_modules"),
};
const TESTS = [
  "a.fixture-test.mjs",
  "b.fixture-test.mjs",
  "name.fixture-test.mjs",
  "plain.fixture-test.mjs",
  "spawns.fixture-test.mjs",
  "walks.fixture-test.mjs",
];

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A repository root holding the fixture at pkg/, with the given vitest. */
function tree(nodeModules: string): string {
  const root = mkdtempSync(join(tmpdir(), "affected-"));
  temps.push(root);
  cpSync(FIXTURE, join(root, "pkg"), { recursive: true });
  symlinkSync(nodeModules, join(root, "pkg/node_modules"), "dir");
  return root;
}

type Selection = {
  status: number;
  out: Record<string, string>;
  report: {
    scope: string;
    reason: string | null;
    total: number;
    affected: number;
    byGraph: number;
    byReference: number;
    byOpaque: number;
    selected: string[];
    triggers: { configDependencies?: string[]; setupClosure?: string[] };
  } | null;
  stderr: string;
};

function select(
  root: string,
  opts: {
    changed: string[];
    shard?: string;
    reach?: string;
    hits?: Record<string, string[]>;
    command?: string;
  },
): Selection {
  const work = mkdtempSync(join(tmpdir(), "affected-run-"));
  temps.push(work);
  writeFileSync(join(work, "changed.txt"), `${opts.changed.join("\n")}\n`);
  writeFileSync(join(work, "hits.json"), JSON.stringify({ fixture: opts.hits ?? {} }));
  const args = [
    HELPER,
    "--root",
    root,
    "--lane",
    "fixture",
    "--dir",
    "pkg",
    "--command",
    opts.command ?? "npm test",
    "--changed",
    join(work, "changed.txt"),
    "--reach",
    opts.reach ?? "pkg/**",
    "--hits",
    join(work, "hits.json"),
    "--out",
    join(work, "selection.json"),
    ...(opts.shard ? ["--shard", opts.shard] : []),
  ];
  const r = spawnSync(process.execPath, args, { encoding: "utf8", cwd: root, env: batteryFreeEnv() });
  const out = Object.fromEntries(
    (r.stdout ?? "")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  const file = join(work, "selection.json");
  return {
    status: r.status ?? -1,
    out,
    report: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null,
    stderr: r.stderr ?? "",
  };
}

const names = (s: Selection) => (s.report?.selected ?? []).map((f) => f.split("/").pop());

describe.each(Object.entries(VITESTS))("the graph stage on %s", (_label, nodeModules) => {
  const root = tree(nodeModules);

  it("selects the tests whose import graph holds the change, and only those", () => {
    const s = select(root, { changed: ["pkg/src/c.mjs"] });
    expect(s.status, s.stderr).toBe(0);
    // b imports b.mjs, which imports c.mjs: two hops, still in the graph.
    expect(s.out.scope).toBe("affected");
    expect(names(s)).toEqual(["b.fixture-test.mjs"]);
    expect([s.report!.affected, s.report!.total, s.report!.byGraph]).toEqual([1, TESTS.length, 1]);
    // What the lane runs instead: the package's own vitest, the selected file
    // by absolute path (a relative filter is a substring match), no --shard.
    expect(s.out.command).toBe(`./node_modules/.bin/vitest run ${join(root, "pkg/tests/b.fixture-test.mjs")}`);
  });

  it("says nothing is affected when no test can reach the change", () => {
    const s = select(root, { changed: ["pkg/src/walked/item.mjs"] });
    expect(s.out.scope).toBe("none");
    expect(s.report!.affected).toBe(0);
  });

  it("runs the lane whole when the change is in the setup file's closure, which no test imports", () => {
    const s = select(root, { changed: ["pkg/src/setup-helper.mjs"] });
    expect(s.out.scope).toBe("full");
    expect(s.out.reason).toBe("setup-closure=pkg/src/setup-helper.mjs");
    expect(s.report!.triggers.setupClosure).toEqual(["pkg/setup.mjs", "pkg/src/setup-helper.mjs"]);
  });

  it("runs the lane whole when the change is a module the config imports", () => {
    const s = select(root, { changed: ["pkg/config-dep.mjs"] });
    expect(s.out.scope).toBe("full");
    expect(s.out.reason).toBe("config-dependency=pkg/config-dep.mjs");
  });

  it("adds the tests the path stage found by name and by walk", () => {
    const byName = select(root, {
      changed: ["pkg/src/read-by-name.mjs"],
      hits: { reference: ["pkg/tests/name.fixture-test.mjs"] },
    });
    expect(names(byName)).toEqual(["name.fixture-test.mjs"]);
    expect(byName.report!.byReference).toBe(1);
    const byWalk = select(root, {
      changed: ["pkg/src/walked/item.mjs"],
      hits: { walker: ["pkg/tests/walks.fixture-test.mjs"] },
    });
    expect(names(byWalk)).toEqual(["walks.fixture-test.mjs"]);
  });

  it("adds a test that runs code in another process on any change in reach", () => {
    const s = select(root, {
      changed: ["pkg/src/a.mjs"],
      hits: { opaqueSupport: ["pkg/tests/spawns.fixture-test.mjs"] },
    });
    expect(names(s).sort()).toEqual(["a.fixture-test.mjs", "spawns.fixture-test.mjs"]);
    expect([s.report!.byGraph, s.report!.byOpaque]).toEqual([1, 1]);
    // Prose is not a change in reach: the opaque test stays out.
    const doc = select(root, {
      changed: ["docs/notes/example.md", "pkg/src/walked/item.mjs"],
      hits: { opaqueSupport: ["pkg/tests/spawns.fixture-test.mjs"] },
      reach: "pkg/tests/**,pkg/*.mjs,pkg/src/a.mjs,pkg/src/b.mjs,pkg/src/c.mjs,pkg/src/setup-helper.mjs",
    });
    expect(doc.out.scope).toBe("none");
  });

  it("cuts the lane into the slices vitest's own sequencer gives, and their selections add up", () => {
    const opts = {
      changed: ["pkg/src/a.mjs", "pkg/src/c.mjs"],
      hits: { opaqueSupport: ["pkg/tests/spawns.fixture-test.mjs"], reference: ["pkg/tests/name.fixture-test.mjs"] },
    };
    const whole = select(root, opts);
    const one = select(root, { ...opts, shard: "1/2" });
    const two = select(root, { ...opts, shard: "2/2" });
    expect(one.report!.total + two.report!.total).toBe(TESTS.length);
    expect(one.report!.total).toBeGreaterThan(0);
    expect(two.report!.total).toBeGreaterThan(0);
    const union = [...one.report!.selected, ...two.report!.selected].sort();
    expect(union).toEqual([...whole.report!.selected].sort());
    expect(new Set(union).size).toBe(union.length);
    expect(whole.report!.affected).toBe(4);
  });

  it("runs the lane whole, with a warning naming the path, when a test imports outside the declared reach", () => {
    const s = select(root, { changed: ["pkg/tests/a.fixture-test.mjs"], reach: "pkg/tests/**,pkg/*.mjs" });
    expect(s.out.scope).toBe("full");
    expect(s.out.reason).toMatch(/^reach-violation=pkg\/src\//);
    expect(s.stderr).toContain("::warning title=Affected-test selection::fixture");
  });

  it("exits 3, so the lane runs whole, on a command it cannot model", () => {
    expect(select(root, { changed: ["pkg/src/a.mjs"], command: "npm test | tee out.log" }).status).toBe(3);
    expect(select(root, { changed: ["pkg/src/a.mjs"], command: "make test" }).status).toBe(3);
  });
});

/**
 * scripts/test-all.sh, its lane table replaced by the fixture's one lane, in a
 * throwaway repository: the run a changed-files battery job makes.
 */
describe("test-all.sh --changed-since runs only what the change affects", () => {
  const repo = (() => {
    const root = mkdtempSync(join(tmpdir(), "affected-repo-"));
    temps.push(root);
    mkdirSync(join(root, "scripts/ci"), { recursive: true });
    // test-all.sh asks runtime's unit config whether it claims src/agents.
    mkdirSync(join(root, "runtime"));
    for (const rel of [
      "scripts/lane-scope.py",
      "scripts/ci/affected-tests.mjs",
      "scripts/ci/opaque-edges.json",
      "scripts/ci/must-run-tests.txt",
    ]) {
      cpSync(join(ROOT, rel), join(root, rel));
    }
    // Every lane and typecheck becomes a no-op, and the fixture is the one lane.
    let script = readFileSync(join(ROOT, "scripts/test-all.sh"), "utf8");
    script = script.replace(/^(\s*)(add_lane|add_tc|set_select) .*$/gm, "$1:");
    // A replacer function, not a string: `$'` in a replacement string is the
    // text after the match, and bash's $'\t' is exactly that shape.
    const fixtureLane = [
      `LANES=("fixture"$'\\t'"pkg"$'\\t'"npm test"$'\\t'"tests"$'\\t'"")`,
      `LANE_SELECT[fixture]="graph:pkg/**"`,
    ].join("\n");
    script = script.replace(/^# A lane whose fixtures install OUTSIDE its own package/m, (line) => `${fixtureLane}\n${line}`);
    writeFileSync(join(root, "scripts/test-all.sh"), script);
    cpSync(FIXTURE, join(root, "pkg"), { recursive: true });
    symlinkSync(VITESTS["vitest 3 (platform-tests)"]!, join(root, "pkg/node_modules"), "dir");
    writeFileSync(join(root, ".gitignore"), "node_modules\nout*/\n");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=fixture", ...args], {
        cwd: root,
        encoding: "utf8",
      });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    return { root, base: git("rev-parse", "HEAD").trim(), git };
  })();
  let run = 0;
  const testAll = (...args: string[]) => {
    run += 1;
    const out = join(repo.root, `out${run}`);
    const r = spawnSync("bash", [join(repo.root, "scripts/test-all.sh"), "--no-lock", ...args], {
      cwd: repo.root,
      encoding: "utf8",
      env: batteryFreeEnv({ TEST_ALL_OUT: out }),
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, dir: out };
  };
  const edit = (rel: string, text: string) => writeFileSync(join(repo.root, rel), text);
  const reset = () => repo.git("checkout", "-q", "--", ".");

  it("the stand-in table holds the one fixture lane", () => {
    const listed = testAll("--list");
    expect(listed.status, listed.out).toBe(0);
    expect(listed.out.trim().split("\n").slice(1)).toEqual([expect.stringMatching(/^fixture\s+pkg\s+npm test$/)]);
  });

  it("runs the affected tests only, and says so on the lane line and in the verdict", () => {
    edit("pkg/src/c.mjs", "export const c = 3; // edited\n");
    const r = testAll("--lanes=fixture", `--changed-since=${repo.base}`);
    reset();
    expect(r.status, r.out).toBe(0);
    // b by import; spawns because it starts a process, which the path stage
    // found by its text and which runs on any change in reach.
    expect(r.out).toContain(`=== fixture SCOPE:affected:2/${TESTS.length}:1/0/1 ===`);
    expect(r.out).toContain("=== fixture exit=0 files 2/0f tests 2/0f ===");
    expect(r.out).toContain(`RESULT: clean for what ran -- UNAFFECTED (evidence is ${repo.base}): none; AFFECTED-ONLY: fixture`);
    expect(r.out).not.toContain("RESULT: all lanes clean");
    const selection = JSON.parse(readFileSync(join(r.dir, "fixture.selection.json"), "utf8"));
    expect(selection.selected).toEqual(["pkg/tests/b.fixture-test.mjs", "pkg/tests/spawns.fixture-test.mjs"]);
  });

  it("skips a lane nothing reaches, and still leaves its log and selection file", () => {
    edit("NOTES.md", "prose\n");
    const r = testAll("--lanes=fixture", `--changed-since=${repo.base}`);
    rmSync(join(repo.root, "NOTES.md"));
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("=== fixture SCOPE:skip:no-change-in-reach ===");
    expect(r.out).toContain("=== fixture exit=0 UNAFFECTED (no-change-in-reach) ===");
    expect(r.out).toContain("UNAFFECTED (evidence is");
    expect(readFileSync(join(r.dir, "fixture.log"), "utf8")).toContain("UNAFFECTED");
    expect(existsSync(join(r.dir, "fixture.selection.json"))).toBe(true);
  });

  it("runs the whole lane when the graph cannot see the change, and names why", () => {
    edit("pkg/src/setup-helper.mjs", "export function installed() {\n  return true; // edited\n}\n");
    const r = testAll("--lanes=fixture", `--changed-since=${repo.base}`);
    reset();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("=== fixture SCOPE:full:setup-closure=pkg/src/setup-helper.mjs ===");
    expect(r.out).toContain(`=== fixture exit=0 files ${TESTS.length}/0f tests ${TESTS.length}/0f ===`);
    expect(r.out).toContain("RESULT: all lanes clean");
  });

  it("returns 5 under --gate for a lane it skipped, as for any partial run", () => {
    edit("NOTES.md", "prose\n");
    repo.git("add", "NOTES.md");
    repo.git("commit", "-q", "-m", "prose");
    const r = testAll("--gate", "--lanes=fixture", `--changed-since=${repo.base}`);
    expect(r.out).toContain("RESULT: PARTIAL GATE -- changed-files run since");
    expect(r.status).toBe(5);
  });

  it("refuses a base it cannot read rather than quietly running everything", () => {
    const r = testAll("--lanes=fixture", "--changed-since=0123456789abcdef0123456789abcdef01234567");
    expect(r.status).toBe(2);
    expect(r.out).toContain("names no commit this checkout has");
  });
});
