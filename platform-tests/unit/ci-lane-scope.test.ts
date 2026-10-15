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
import { afterAll, describe, expect, it } from "vitest";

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
      env: { ...process.env, ...env },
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
  plan: ["planning", "some-topic", "PLAN.md"].join("/"),
  skill: ["dev-skills", "router-testing", "SKILL.md"].join("/"),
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
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("names no commit this checkout has");
  });

  it("carries --changed-since through the lock, which re-runs the script with every flag it lists", async () => {
    const dir = tmp("lock-");
    const fake = join(dir, "lock.sh");
    writeFileSync(fake, 'printf "%s\\n" "$@"\n');
    const out = execFileSync("bash", [TEST_ALL, "--lanes=runtime-unit:2/4", "--changed-since=HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, TEST_ALL_LOCK: fake, TEST_ALL_OUT: join(dir, "out") },
    });
    expect(out.split("\n")).toEqual(
      expect.arrayContaining(["--lanes=runtime-unit", "--shard=2/4", "--changed-since=HEAD"]),
    );
  });
});

describe("what a change reaches", () => {
  it("skips every lane for prose", async () => {
    const all = await scopes(Object.values(PROSE));
    for (const [lane, scope] of Object.entries(all)) {
      expect(scope, lane).toMatch(/^skip:/);
    }
  });

  it("runs every lane whole when the battery's own machinery changes", async () => {
    for (const path of ["scripts/ci/battery-plan.sh", "scripts/test-all.sh", ".github/workflows/battery.yml"]) {
      for (const [lane, scope] of Object.entries(await scopes([path]))) {
        expect(scope, `${path} ${lane}`).toBe(`full:global-trigger=${path}`);
      }
    }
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
    for (const lane of ["ui", "ui-build", "ui-dev-boot", "tc-ui", "search-indexer", "web-sdk", "tc-web-sdk"]) {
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

  it("counts another lane's test file as that lane's change only", async () => {
    const s = await scopes(["services/search-indexer/src/__tests__/agent-files.test.ts"]);
    expect(s["search-indexer"]).toBe("candidate:in-reach");
    expect(s["tc-searchidx"]).toBe("full:root=services/search-indexer/src/__tests__/agent-files.test.ts");
    expect(s["web-sdk"]).toMatch(/^skip:/);
  });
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
    rmSync(join(repo, "empty.txt"));
    const out = execFileSync("python3", [join(ROOT, "scripts/lane-scope.py"), "changed", "--root", repo, "--since", "HEAD"], {
      encoding: "utf8",
    });
    // The deleted empty file is a change (0 lines either way, but status D).
    expect(out.trim().split("\n")).toEqual(["content.txt", "empty.txt", "new.txt"]);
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
    // Its roots are runtime/** (and docs/**). A step that reached outside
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
