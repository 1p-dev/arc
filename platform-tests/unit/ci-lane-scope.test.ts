/**
 * The PATH STAGE of a changed-files battery: which lanes a set of changed
 * files can reach, decided from the paths alone (scripts/lane-scope.py, read
 * through `scripts/test-all.sh --list --changed-since`). It runs in the
 * battery's lanes job, before any runner is spent, so a lane it skips costs
 * nothing -- and a lane it skips wrongly is a test that never ran. Every case
 * below is a decision the operator would otherwise make by hand from a diff.
 *
 * The rule under all of them: an uncertainty resolves to FULL. Listing only:
 * nothing here runs a lane.
 */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import { batteryFreeEnv } from "../helpers/battery-env.js";

// Asynchronous: a scope listing reads the tree and test-parallel's plan for a
// few seconds, and a synchronous call that long starves the vitest worker's RPC.
const run = promisify(execFile);

const ROOT = resolve(process.cwd(), "..");
const TEST_ALL = join(ROOT, "scripts/test-all.sh");

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
});
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

const listed = async (args: string[], env: Record<string, string> = {}) =>
  (
    await run("bash", [TEST_ALL, "--list", ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: batteryFreeEnv(env),
      maxBuffer: 16 * 1024 * 1024,
    })
  ).stdout;

/** lane -> scope, for a change of exactly these paths. */
async function scopes(paths: string[], extra: string[] = []): Promise<Record<string, string>> {
  const file = join(tmp("scope-"), "changed.txt");
  writeFileSync(file, `${paths.join("\n")}\n`);
  const out = await listed(["--changed-since=HEAD", ...extra], { TEST_ALL_CHANGED_FILES: file });
  return Object.fromEntries(
    out
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => line.split(/\s+/))
      .map((cols) => [cols[0]!, cols[2]!]),
  );
}

const lanes = async () =>
  (await listed([]))
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.split(/\s+/)[0]!);
// Prose paths, spelt in pieces: a test file that held one of these paths
// literally would itself be a test naming it, and the reference rule would --
// correctly -- make its lane a candidate for the change it pretends.
const PROSE = {
  event: ["engram", "events", "2026-10-15-note.md"].join("/"),
  // The plans moved to private-repo (aaf25fd36a) and planning/ left the prose list with them.
  concept: ["engram", "concepts", "some-topic.md"].join("/"),
  chat: ["build-chat", "2026-10-15.md"].join("/"),
  todo: "TODO" + ".md",
};
const RUNTIME_GRAPH = async () =>
  (await lanes()).filter((l) => l.startsWith("runtime-") && !["runtime-lint", "runtime-boundaries"].includes(l));

describe("the listing", () => {
  it("is exactly what it was without --changed-since, and only gains a SCOPE column with it", async () => {
    const plain = (await listed([])).trim().split("\n");
    expect(plain[0]).toBe(`${"LANE".padEnd(20)} ${"DIR".padEnd(22)} COMMAND`);
    expect(plain.join("\n")).not.toMatch(/\b(full|skip|candidate):/);
    const file = join(tmp("scope-"), "changed.txt");
    writeFileSync(file, "runtime/src/gateway/x.ts\n");
    const scoped = (await listed(["--changed-since=HEAD"], { TEST_ALL_CHANGED_FILES: file })).trim().split("\n");
    expect(scoped[0]).toMatch(/^LANE\s+DIR\s+SCOPE\s+COMMAND$/);
    const row = (line: string, withScope: boolean) => {
      const m = withScope ? /^(\S+)\s+(\S+)\s+\S+\s+(.*)$/.exec(line) : /^(\S+)\s+(\S+)\s+(.*)$/.exec(line);
      return m ? [m[1], m[2], m[3]] : [line];
    };
    expect(scoped.slice(1).map((l) => row(l, true))).toEqual(plain.slice(1).map((l) => row(l, false)));
  });

  it("gives every lane a declared scope, the e2e lane included", async () => {
    const all = await scopes([PROSE.event], ["--with-e2e"]);
    expect(Object.keys(all)).toContain("runtime-e2e");
    for (const [lane, scope] of Object.entries(all)) {
      expect(scope, lane).not.toBe("full:undeclared");
      expect(scope, lane).not.toMatch(/^full:bad-select/);
    }
  });

  it("refuses a base it cannot read, rather than running everything or nothing", async () => {
    const r = spawnSync("bash", [TEST_ALL, "--list", "--changed-since=0123456789abcdef0123456789abcdef01234567"], {
      cwd: ROOT,
      encoding: "utf8",
      env: batteryFreeEnv(),
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("names no commit this checkout has");
  });

  it("hands the script under test none of the battery's own inputs", () => {
    // What a changed-files battery leaves in the tests-unit step's environment:
    // its own change list, which test-all.sh would take in place of reading the
    // base, and then answer 0 for a base that does not exist.
    const changed = join(tmp("battery-inputs-"), "changed.txt");
    writeFileSync(changed, "runtime/src/index.ts\n");
    vi.stubEnv("TEST_ALL_CHANGED_FILES", changed);
    vi.stubEnv("BATTERY_CHANGED_SINCE", "HEAD");
    try {
      const env = batteryFreeEnv({ TEST_ALL_OUT: "/dev/null" });
      expect(env.TEST_ALL_CHANGED_FILES).toBeUndefined();
      expect(env.BATTERY_CHANGED_SINCE).toBeUndefined();
      expect(env.TEST_ALL_OUT).toBe("/dev/null");
      expect(env.PATH).toBe(process.env.PATH);
      const r = spawnSync("bash", [TEST_ALL, "--list", "--changed-since=0123456789abcdef0123456789abcdef01234567"], {
        cwd: ROOT,
        encoding: "utf8",
        env: batteryFreeEnv(),
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("names no commit this checkout has");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("carries --changed-since through the lock, which re-runs the script with every flag it lists", async () => {
    const dir = tmp("lock-");
    const fake = join(dir, "lock.sh");
    writeFileSync(fake, 'printf "%s\\n" "$@"\n');
    const out = execFileSync("bash", [TEST_ALL, "--lanes=runtime-unit:2/4", "--changed-since=HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      env: batteryFreeEnv({ TEST_ALL_LOCK: fake, TEST_ALL_OUT: join(dir, "out") }),
    });
    expect(out.split("\n")).toEqual(
      expect.arrayContaining(["--lanes=runtime-unit", "--shard=2/4", "--changed-since=HEAD"]),
    );
  });

  it("fails closed when TEST_ALL_LOCK is explicitly set to a missing helper, and runs unlocked when unset", () => {
    const dir = tmp("lock-optin-");
    const missing = join(dir, "no-such-lock.sh");
    const blocked = spawnSync("bash", [TEST_ALL, "--lanes=no-such-lane"], {
      cwd: ROOT,
      encoding: "utf8",
      env: batteryFreeEnv({ TEST_ALL_LOCK: missing, TEST_ALL_OUT: join(dir, "out-blocked") }),
    });
    expect(blocked.status).toBe(6);
    expect(blocked.stderr).toContain(`no lock helper at ${missing}`);

    // Without TEST_ALL_LOCK set, test-all runs unlocked (failing on the
    // unknown lane rather than exit 6).
    const unlocked = spawnSync("bash", [TEST_ALL, "--lanes=no-such-lane"], {
      cwd: ROOT,
      encoding: "utf8",
      env: batteryFreeEnv({ TEST_ALL_LOCK: "", TEST_ALL_OUT: join(dir, "out-unlocked") }),
    });
    expect(unlocked.status).not.toBe(6);
    expect(unlocked.stderr).not.toContain("no lock helper");
  });
});

describe("what a change reaches", () => {
  it("skips every lane for prose", async () => {
    const all = await scopes(Object.values(PROSE));
    for (const [lane, scope] of Object.entries(all)) {
      expect(scope, lane).toMatch(/^skip:/);
    }
  });

  // One case per path: each run of the scope script took 5 to 9 s on a busy
  // NAS runner, so seven of them in one case passed its 60 s limit (battery
  // run 41185604433).
  it.each([
    "scripts/ci/battery-plan.sh",
    "scripts/ci/battery-run-lane.sh",
    "scripts/ci/battery-matrix.sh",
    "scripts/ci/affected-tests.mjs",
    "scripts/test-all.sh",
  ])("runs every lane whole when %s, which runs inside a lane job, changes", async (path) => {
    for (const [lane, scope] of Object.entries(await scopes([path]))) {
      expect(scope, lane).toBe(`full:global-trigger=${path}`);
    }
  });

  // None of these changes what runs inside a lane job. The workflow file is
  // judged by scripts/ci/battery-changes.sh instead, on its lane job and env
  // only, since the copy that runs comes from the default branch.
  it.each([
    "scripts/ci/battery-summary.sh",
    "scripts/ci/battery-bases.py",
    "scripts/ci/battery-changes.sh",
    "scripts/ci/ui-image-framing-smoke.sh",
    ".github/workflows/battery.yml",
  ])("keeps every lane's scope when only %s changes", async (path) => {
    const s = await scopes([path]);
    for (const [lane, scope] of Object.entries(s)) {
      expect(scope, lane).not.toMatch(/global-trigger/);
    }
    // A lane that builds or checks only its own roots has nothing to do.
    expect(s["tc-runtime"]).toMatch(/^skip:/);
  });

  it("makes the runtime test lanes candidates for a runtime module, and runs what checks runtime whole", async () => {
    const s = await scopes(["runtime/src/gateway/x.ts"]);
    // runtime-gateway's add_lane has an empty fifth field: the declaration
    // lives in its own table, so the empty field cannot swallow it.
    for (const lane of await RUNTIME_GRAPH()) {
      expect(s[lane], lane).toBe("candidate:in-reach");
    }
    for (const lane of ["tc-runtime", "runtime-lint", "runtime-boundaries", "tc-tests"]) {
      expect(s[lane], lane).toBe("full:root=runtime/src/gateway/x.ts");
    }
    expect(s["tests-unit"]).toBe("candidate:in-reach");
    for (const lane of ["ui", "ui-motion", "ui-build", "ui-dev-boot", "tc-ui", "search-indexer", "web-sdk", "tc-web-sdk"]) {
      expect(s[lane], lane).toMatch(/^skip:/);
    }
  });

  it("reaches the UI from the runtime modules the UI imports", async () => {
    const s = await scopes(["runtime/src/canon/x.ts"]);
    expect(s.ui).toBe("candidate:in-reach");
    expect(s["tc-ui"]).toBe("full:root=runtime/src/canon/x.ts");
    expect(s["ui-build"]).toBe("full:root=runtime/src/canon/x.ts");
  });

  it("reaches the runtime lanes from the search indexer's contracts, which runtime tests import", async () => {
    const s = await scopes(["services/search-indexer/contracts/x.mjs"]);
    for (const lane of await RUNTIME_GRAPH()) {
      expect(s[lane], lane).toBe("candidate:in-reach");
    }
    expect(s["search-indexer"]).toBe("candidate:in-reach");
  });

  it("runs a lane whole for a manifest import tracing cannot see", async () => {
    const s = await scopes(["runtime/package.json"]);
    for (const lane of await RUNTIME_GRAPH()) {
      expect(s[lane], lane).toBe("full:config=runtime/package.json");
    }
    expect(s["search-indexer"]).toMatch(/^skip:/);
    expect(s["tc-searchidx"]).toBe("full:root=runtime/package.json");
    // The lucide icons runtime-unit checks against are the UI's install.
    expect((await scopes(["ui/package.json"]))["runtime-unit"]).toBe("full:trigger=ui/package.json");
  });

  it("runs a lane whole for data its code reads at run time", async () => {
    const s = await scopes(["runtime/src/catalog/models/anthropic.jsonc"]);
    for (const lane of await RUNTIME_GRAPH()) {
      expect(s[lane], lane).toBe("full:non-module=runtime/src/catalog/models/anthropic.jsonc");
    }
  });

  it("runs a lane whole for test support, which tests load without importing", async () => {
    expect((await scopes(["runtime/test/helpers/models.ts"]))["runtime-unit"]).toBe(
      "full:test-support=runtime/test/helpers/models.ts",
    );
    expect((await scopes(["runtime/scripts/test-parallel.mjs"]))["runtime-unit"]).toBe(
      "full:test-runner=runtime/scripts/test-parallel.mjs",
    );
  });

  it("makes a lane a candidate when one of its tests names the changed file", async () => {
    // ui/src/test/generated-face.test.ts reads the runtime's avatar module as
    // text; nothing in the UI imports it.
    expect((await scopes(["runtime/src/agents/generated-avatar.ts"])).ui).toBe("candidate:reference");
  });

  it("makes a lane a candidate when one of its tests walks the changed file's directory", async () => {
    // runtime/src/agents/tools/user-prompt-verify.test.ts walks ../ui/src.
    const s = await scopes(["ui/src/components/some-new-file.tsx"]);
    expect(s["runtime-unit"]).toBe("candidate:walker");
    // ...but only the lanes that run such a test: channels runs none.
    expect(s["runtime-channels"]).toMatch(/^skip:/);
  });

  it("takes a changed snapshot as a change to its test, in the lane that runs that test", async () => {
    const s = await scopes(["runtime/src/canon/__snapshots__/a2ui-chat-catalogue.one-owner.test.ts.snap"]);
    expect(s["runtime-unit"]).toBe("candidate:snapshot");
    // A snapshot of a test runtime-unit does not run is no snapshot reason for
    // it (a walker or a helper may still make it a candidate on other grounds).
    const other = await scopes(["runtime/src/gateway/__snapshots__/server-methods.test.ts.snap"]);
    expect(other["runtime-unit"]).not.toBe("candidate:snapshot");
  });

  it("runs a lane whole for a deleted module in its reach, which no test's graph still holds", async () => {
    // vitest drops a dependency that does not exist, so a deletion selects
    // nothing and the lane read as unaffected while its tests failed on the
    // missing import (services/search-indexer/src/hash.ts, still imported by
    // session-documents.ts).
    const gone = "services/search-indexer/src/hash.ts";
    const s = await scopes([gone, `#deleted: ${gone}`]);
    expect(s["search-indexer"]).toBe(`full:deleted=${gone}`);
    // A deleted test file has nothing left to run and nothing imports it.
    const test = "services/search-indexer/src/__tests__/agent-files.test.ts";
    expect((await scopes([test, `#deleted: ${test}`]))["search-indexer"]).toBe("candidate:in-reach");
  });

  it("type-checks runtime on a change to the search indexer contract its program compiles", async () => {
    const d = "services/search-indexer/contracts/gateway-session-reader/check-shape.d.mts";
    const s = await scopes([d]);
    expect(s["tc-runtime"]).toBe(`full:root=${d}`);
    expect(s["runtime-lint"]).toBe(`full:root=${d}`);
  });

  it("runs the UI lane whole for a card recipe, which its tests read through a template", async () => {
    // ui/src/components/ui-cards/chat/frame.test.ts reads `recipes/${name}.json`
    // with the name a bare string, so no rule could match the file.
    const recipe = "runtime/assets/ui-cards/recipes/bar-chart.json";
    expect((await scopes([recipe])).ui).toBe(`full:trigger=${recipe}`);
  });

  it("runs every lane whole when the change list says so", async () => {
    const all = await scopes(["#force-all: the workflow file differs", PROSE.event], ["--with-e2e"]);
    for (const [lane, scope] of Object.entries(all)) {
      expect(scope, lane).toBe("full:force-all=the_workflow_file_differs");
    }
  });

  it("runs runtime-e2e whole in every changed-files run, since its base may not have run it", async () => {
    expect((await scopes([PROSE.event], ["--with-e2e"]))["runtime-e2e"]).toBe("full:opt-in-lane-base-unchecked");
  });

  it("counts another lane's test file as that lane's change only", async () => {
    const s = await scopes(["services/search-indexer/src/__tests__/agent-files.test.ts"]);
    expect(s["search-indexer"]).toBe("candidate:in-reach");
    expect(s["tc-searchidx"]).toBe("full:root=services/search-indexer/src/__tests__/agent-files.test.ts");
    expect(s["web-sdk"]).toMatch(/^skip:/);
  });

  it("ignores tests outside a lane's vitest.config include, such as Playwright specs in ui/e2e", async () => {
    // ui/e2e/voice-service-picker.spec.ts starts
    // runtime/test/account-pools/account-pools-ui.harness.ts, but
    // ui/vitest.config.ts only collects ui/src, so Playwright specs must not wake the Vitest ui lane.
    const s = await scopes(["runtime/test/account-pools/account-pools-ui.harness.ts"]);
    expect(s.ui).toMatch(/^skip:/);
    expect(s["ui-motion"]).toMatch(/^skip:/);
  });
});

/**
 * The tests the path stage hands the graph stage to ADD to vitest's import
 * graph, read from lane-scope.py's hits file for one lane's declaration as
 * scripts/test-all.sh spells it.
 */
describe("what the import graph cannot show", () => {
  const source = readFileSync(TEST_ALL, "utf8");
  const reach = (name: string) => new RegExp(`^${name}="([^"]+)"`, "m").exec(source)![1]!;
  const hitsFor = async (paths: string[], lane: string, dir: string, command: string, spec: string) => {
    const work = tmp("hits-");
    writeFileSync(join(work, "changed.txt"), `${paths.join("\n")}\n`);
    const child = execFile("python3", [
      join(ROOT, "scripts/lane-scope.py"),
      "scope",
      "--root",
      ROOT,
      "--changed",
      join(work, "changed.txt"),
      "--hits-out",
      join(work, "hits.json"),
    ]);
    child.stdin!.end(`${lane}\t${dir}\t${command}\t${spec}\n`);
    const scope = await new Promise<string>((done, fail) => {
      let out = "";
      child.stdout!.on("data", (c) => (out += c));
      child.on("error", fail);
      child.on("close", (code) => (code === 0 ? done(out.trim().split("\t")[1]!) : fail(new Error(`exit ${code}`))));
    });
    const hits = JSON.parse(readFileSync(join(work, "hits.json"), "utf8")) as Record<string, Record<string, string[]>>;
    return { scope, hits: hits[lane] ?? {} };
  };
  const runtimeUnit = (paths: string[]) =>
    hitsFor(paths, "runtime-unit", "runtime", "pnpm test -- --reporter=verbose", `graph:${reach("RUNTIME_REACH")}`);

  it("selects a test that loads a module through a computed path on any change it may load", async () => {
    // progress-notes.ui-parity.test.ts imports ui/src/lib/progress-entries.ts
    // with import(/* @vite-ignore */ path.join(uiLib, ...)), which imports
    // ./tool-names: a break there failed only this test, and no rule saw it.
    const r = await runtimeUnit(["ui/src/lib/tool-names.ts"]);
    expect(r.scope).toMatch(/^candidate:/);
    expect(r.hits.dynamicImport).toContain("runtime/src/shared/text/progress-notes.ui-parity.test.ts");
    expect(r.hits.dynamicImport).toContain("runtime/src/infra/resource-disk.ui-parity.test.ts");
    // Prose loads nothing.
    expect((await runtimeUnit([PROSE.event])).scope).toBe("skip:no-change-in-reach");
  }, 60_000);

  it("selects a test that hands a walking module a root it builds from its own location", async () => {
    // tool-refusal.platform-codes.test.ts calls findRefusalProducers(SRC_ROOT),
    // SRC_ROOT = new URL("../../", import.meta.url), and the walk is in
    // tool-refusal.producers.ts: a new refusal code in a producer the guard
    // does not name is exactly what the guard exists to catch.
    const r = await runtimeUnit(["runtime/src/workspaces/tools/workspace-crud.ts"]);
    expect(r.hits.rooted).toContain("runtime/src/agents/tools/tool-refusal.platform-codes.test.ts");
  }, 60_000);

  it("selects a test that reads an unknown file of a directory through a template", async () => {
    // Chart.test.tsx reads `../styles/${file}`: a stylesheet it never imports.
    const r = await hitsFor(
      ["ui/src/components/ui-cards/styles/strip.css"],
      "ui",
      "ui",
      "npm test",
      `graph:${reach("UI_REACH")}`,
    );
    expect(r.hits.rooted).toContain("ui/src/components/ui-cards/components/Chart.test.tsx");
  }, 60_000);

  it("peels full-triggering paths in a single --strip-full pass while preserving narrowed hits", async () => {
    const work = tmp("strip-full-");
    const paths = [
      "scripts/test-all.sh",
      "runtime/assets/compaction/cache-call-instruction.md",
      "runtime/src/agents/compaction-cache-cut.ts",
    ];
    writeFileSync(join(work, "changed.txt"), `${paths.join("\n")}\n`);
    const child = execFile("python3", [
      join(ROOT, "scripts/lane-scope.py"),
      "scope",
      "--root",
      ROOT,
      "--changed",
      join(work, "changed.txt"),
      "--hits-out",
      join(work, "hits.json"),
      "--strip-full",
    ]);
    child.stdin!.end(
      `runtime-unit\truntime\tpnpm vitest run --config vitest.config.ts\tgraph:${reach("RUNTIME_REACH")}\n`,
    );
    const scope = await new Promise<string>((done, fail) => {
      let out = "";
      child.stdout!.on("data", (c) => (out += c));
      child.on("error", fail);
      child.on("close", (code) => (code === 0 ? done(out.trim().split("\t")[1]!) : fail(new Error(`exit ${code}`))));
    });
    const hits = JSON.parse(readFileSync(join(work, "hits.json"), "utf8")) as Record<string, Record<string, string[]>>;
    expect(scope).toBe("full:global-trigger=scripts/test-all.sh");
    expect(hits["runtime-unit"]?.reference).toContain("runtime/src/agents/compaction-cache-cut.test.ts");
    expect(hits["runtime-unit"]?.walker).toContain("runtime/src/agents/pi-headless-import-graph.test.ts");
  }, 60_000);

  it("matches fixed-string reference patterns identically between the GNU grep fast path and git grep", async () => {
    const script = [
      "import importlib.util, json, sys",
      "spec = importlib.util.spec_from_file_location('lane_scope', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(m)",
      "root = sys.argv[2]",
      "pats = set()",
      "for p in [",
      "  'runtime/src/agents/compaction-cache-cut.ts',",
      "  'runtime/src/browser/locate/read.runtime.ts',",
      "  'runtime/src/gateway/server.impl.ts',",
      "  'runtime/src/config/io.ts',",
      "  'runtime/src/sessions/system-entry.ts',",
      "  'runtime/src/agents/tools/host-app/supervisor.ts',",
      "  'runtime/src/agents/generated-avatar.ts',",
      "  'ui/src/lib/tool-names.ts',",
      "]:",
      "  pats |= m.reference_patterns(p, 'runtime')",
      "pats = sorted(pats)",
      "assert len(pats) > 64, f'expected >64 patterns, got {len(pats)}'",
      "m._HAS_GNU_GREP = None",
      "pkg_fast = m.Package(root, 'runtime')",
      "fast_hits = pkg_fast.grep(fixed=pats)",
      "m._HAS_GNU_GREP = False",
      "pkg_git = m.Package(root, 'runtime')",
      "git_hits = pkg_git.grep(fixed=pats)",
      "print(json.dumps({'count': len(pats), 'fast': fast_hits, 'git': git_hits}))",
    ].join("\n");
    const { stdout } = await run("python3", ["-c", script, join(ROOT, "scripts/lane-scope.py"), ROOT], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as { count: number; fast: string[]; git: string[] };
    expect(parsed.count).toBeGreaterThan(64);
    expect(parsed.fast.length).toBeGreaterThan(0);
    expect(parsed.fast).toEqual(parsed.git);
  }, 60_000);
});

/**
 * The fallbacks that keep a narrowed run honest, pinned by RUNNING test-all.sh
 * with a stand-in graph stage (TEST_ALL_FAKE_SELECTOR, pin-only behind
 * TEST_ALL_ALLOW_FAKE). web-sdk is the lane: its whole run takes about a
 * second, and the stand-in's commands print vitest's summary lines themselves.
 */
describe("the graph stage's fallbacks", () => {
  const runWith = async (selection: string, rc = 0) => {
    const dir = tmp("fallback-");
    const selector = join(dir, "selector.sh");
    writeFileSync(selector, 'printf "%s\\n" "$FAKE_SELECTION"\nexit "${FAKE_SELECTION_RC:-0}"\n');
    const changed = join(dir, "changed.txt");
    writeFileSync(changed, "packages/web-sdk/src/x.ts\n");
    // Asynchronous, as above: a lane run is seconds long.
    try {
      const r = await run("bash", [TEST_ALL, "--no-lock", "--lanes=web-sdk", "--changed-since=HEAD"], {
        cwd: ROOT,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        env: batteryFreeEnv({
          TEST_ALL_CHANGED_FILES: changed,
          TEST_ALL_ALLOW_FAKE: "1",
          TEST_ALL_FAKE_SELECTOR: selector,
          TEST_ALL_OUT: join(dir, "out"),
          FAKE_SELECTION: selection,
          FAKE_SELECTION_RC: String(rc),
        }),
      });
      return { status: 0, out: `${r.stdout}${r.stderr}` };
    } catch (error) {
      const e = error as { code?: number; stdout?: string; stderr?: string };
      return { status: e.code ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
  };
  const affected = (command: string) =>
    ["scope=affected", "reason=", "affected=2", "total=9", "breakdown=2/0/0", `command=${command}`].join("\n");

  it("refuses the stand-in unless it is explicitly allowed", () => {
    const r = spawnSync("bash", [TEST_ALL, "--list"], {
      cwd: ROOT,
      encoding: "utf8",
      env: batteryFreeEnv({ TEST_ALL_FAKE_SELECTOR: "/dev/null", TEST_ALL_ALLOW_FAKE: "" }),
    });
    expect(r.status).toBe(7);
  });

  it("runs a lane whole when its selection fails, never skips it", async () => {
    const r = await runWith("", 1);
    expect(r.out).toContain("=== web-sdk SELECTION FAILED (exit 1), so the lane runs whole");
    expect(r.out).toContain("=== web-sdk START ===");
    expect(r.out).toContain("=== web-sdk SCOPE:full:selection-failed ===");
    expect(r.out).not.toContain("UNAFFECTED");
  }, 120_000);

  it("is not clean when fewer files ran than were selected", async () => {
    const r = await runWith(affected("printf ' Test Files  1 passed (1)\\n      Tests  3 passed (3)\\n'"));
    expect(r.out).toContain("=== web-sdk exit=0 files 1/0f tests 3/0f SELECTION-MISMATCH:1/2 ===");
    expect(r.out).toContain("RESULT: NOT CLEAN");
    expect(r.status).not.toBe(0);
  }, 120_000);

  it("calls an affected run that collected none of its files a harness fault", async () => {
    const r = await runWith(affected("echo No test files found, exiting with code 1; exit 1"));
    expect(r.out).toContain("=== web-sdk collected none of the 2 selected files: a harness fault");
    expect(r.out).toContain("=== web-sdk exit=1 NO-SUMMARY ===");
    expect(r.status).not.toBe(0);
  }, 120_000);
});

describe("the changed list a local run computes", () => {
  it("leaves out a change of permission bits alone, and keeps content changes and new files", async () => {
    const repo = tmp("scope-repo-");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=fixture", "-c", "core.fileMode=true", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    git("init", "-q");
    writeFileSync(join(repo, "mode.sh"), "echo mode\n");
    writeFileSync(join(repo, "content.txt"), "one\n");
    writeFileSync(join(repo, "empty.txt"), "");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("config", "core.fileMode", "true");
    chmodSync(join(repo, "mode.sh"), 0o755);
    writeFileSync(join(repo, "content.txt"), "two\n");
    writeFileSync(join(repo, "new.txt"), "new\n");
    // git C-quotes this name by default, and a quoted path matches no glob.
    writeFileSync(join(repo, "caf\u00e9.ts"), "export {};\n");
    rmSync(join(repo, "empty.txt"));
    const out = execFileSync("python3", [join(ROOT, "scripts/lane-scope.py"), "changed", "--root", repo, "--since", "HEAD"], {
      encoding: "utf8",
    });
    // The deleted empty file is a change (0 lines either way, but status D),
    // and is named as deleted.
    expect(out.trim().split("\n")).toEqual(["caf\u00e9.ts", "content.txt", "empty.txt", "new.txt", "#deleted: empty.txt"]);
  });
});

/**
 * Every place runtime/src loads code by a path vitest's import graph cannot
 * follow, against the list the graph stage reads (scripts/ci/opaque-edges.json).
 * A new site fails here until someone decides what it loads.
 */
describe("the loaders the import graph cannot see are all declared", () => {
  const edges = JSON.parse(readFileSync(join(ROOT, "scripts/ci/opaque-edges.json"), "utf8")) as {
    loaders: Array<{ file: string; kind: string; loads: string[]; why: string }>;
    built: Array<{ dist: string; from: string }>;
  };
  const scan = (kind: string, pattern: string, perl = false) =>
    execFileSync(
      "git",
      [
        "grep",
        "-n",
        perl ? "-P" : "-E",
        pattern,
        "--",
        ":(glob)runtime/src/**/*.ts",
        ":(exclude,glob)runtime/src/**/*.test.ts",
        ":(exclude,glob)runtime/src/**/*.d.ts",
        ":(exclude,glob)runtime/src/**/test-helpers/**",
      ],
      { cwd: ROOT, encoding: "utf8" },
    )
      .trim()
      .split("\n")
      .filter(Boolean)
      // A comment that mentions `import()` loads nothing.
      .filter((line) => !/^[^:]+:\d+:\s*(\/\/|\*|\/\*)/.test(line))
      .map((line) => `${line.slice(0, line.indexOf(":"))} ${kind}`);

  it("names every jiti, createRequire and computed import() site, and nothing that is gone", async () => {
    const found = [
      ...scan("jiti", "createJiti\\("),
      ...scan("createRequire", "createRequire\\("),
      ...scan("import", "(?<![\\w.$])import\\(\\s*(?![\"'`]|/\\*)", true),
      ...scan("function-import", "new Function\\([^)]*import", true),
    ];
    // A `new Function("...import(p)")` is also a computed import(): it is
    // declared once, as the function-import it is.
    const declared = edges.loaders.map((s) => `${s.file} ${s.kind}`);
    const functionImports = new Set(edges.loaders.filter((s) => s.kind === "function-import").map((s) => s.file));
    const normalised = found.filter((f) => !(f.endsWith(" import") && functionImports.has(f.slice(0, -" import".length))));
    expect([...new Set(normalised)].sort()).toEqual([...new Set(declared)].sort());
    for (const site of edges.loaders) {
      expect(site.why.length, site.file).toBeGreaterThan(5);
    }
  });

  it("declares every build output a lane imports with the tree it is built from", async () => {
    for (const b of edges.built) {
      expect(b.dist.startsWith(b.from), b.dist).toBe(true);
    }
  });
});

describe("runtime-boundaries reads only what its roots name", () => {
  it("runs check steps that read inside runtime/ alone", async () => {
    // Its roots are runtime/** (and docs/**, and scripts/docs/** for the RPC
    // reference's generator, a Python script this match leaves out). A step that reached outside
    // runtime would need its path in the lane's roots in scripts/test-all.sh,
    // or a change there would skip the lane that checks it.
    const pkg = JSON.parse(readFileSync(join(ROOT, "runtime/package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const files = pkg.scripts
      .check!.split("&&")
      .map((step) => pkg.scripts[step.trim().replace(/^pnpm /, "")] ?? "")
      .flatMap((command) => command.match(/scripts\/\S+\.(?:mjs|ts|js)/g) ?? []);
    expect(files.length).toBeGreaterThan(15);
    for (const file of files) {
      const text = readFileSync(join(ROOT, "runtime", file), "utf8");
      expect(text, file).not.toMatch(/["'`]\.\.\/\.\.\//);
      expect(text, file).not.toMatch(/["'`]\.\.["'`]\s*,\s*["'`]\.\.["'`]/);
    }
  });
});
