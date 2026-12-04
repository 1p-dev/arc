import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs guard script, no declarations; this is its self-test.
import * as guardModule from "../../scripts/check-runtime-whole-scans.mjs";

/**
 * Self-test and mutation suite for the runtime whole-scan guard
 * (`scripts/check-runtime-whole-scans.mjs`, whole-scan audit slice J).
 *
 * Every rule gets its own minimal fixture that passes every other rule, so no
 * guard rule goes unproven by accident. A second block plants real scan shapes
 * removed by slices A-I inside fixture trees and verifies the full import-graph
 * and periodic-job checks fail red before allowing the tree back to green.
 */

type Violation = {
  line: number;
  rule: string;
  detail: string;
  marker: string | null;
};

type HotPathScanResult = {
  modules: number;
  missingEntries: string[];
  unmarked: (Violation & { file: string; chain: string[] })[];
  allowed: (Violation & { file: string; source: string })[];
  stalePending: { file: string; rule: string; pendingPr?: string }[];
};

type PeriodicJobScanResult = {
  registered: { file: string; line: number; kind: string; name: string }[];
  unregistered: { file: string; line: number; kind: string; name: string }[];
};

const guard = guardModule as unknown as {
  HOT_PATH_ENTRIES: { file: string; category: string; why: string }[];
  GRAPH_STOPS: { file: string; why: string }[];
  STORE_OWNERS: { file: string; why: string }[];
  ALLOWLISTED_SCAN_SITES: {
    file: string;
    rule: string;
    why: string;
    bound: string;
    pendingPr?: string;
  }[];
  REGISTERED_PERIODIC_JOBS: { file: string; name: string; bound: string }[];
  findViolations: (source: string, fileName?: string) => Violation[];
  scanHotPaths: (options?: Record<string, unknown>) => HotPathScanResult;
  scanPeriodicJobs: (options?: Record<string, unknown>) => PeriodicJobScanResult;
};

const rules = (source: string): string[] => guard.findViolations(source, "probe.ts").map((v) => v.rule);

const runtimeRoot = path.resolve(import.meta.dirname, "../..");

describe("each whole-scan rule, proven by its own isolated fixture", () => {
  it("catches recursive readdir ({ recursive: true })", () => {
    expect(rules("const all = fs.readdirSync(target, { recursive: true });")).toEqual(["recursive-readdir"]);
    expect(rules("const all = await fs.promises.readdir(target, { recursive: true, withFileTypes: true });")).toEqual([
      "recursive-readdir",
    ]);
  });

  it("catches deep glob('**') walks", () => {
    expect(rules('const files = await glob("**/*.md", { cwd: root });')).toEqual(["glob-deep-walk"]);
    expect(rules('const files = fs.globSync("workspaces/**/FLOW.md");')).toEqual(["glob-deep-walk"]);
    expect(rules('const files = await fastGlob("**/*", { cwd: base });')).toEqual(["glob-deep-walk"]);
  });

  it("catches root-directory readdir/opendir on sessions, agents, workspaces, flows, or runs roots", () => {
    expect(rules("const entries = fs.readdirSync(sessionsDir);")).toEqual(["root-readdir"]);
    expect(rules("const entries = await fs.readdir(agentsDir);")).toEqual(["root-readdir"]);
    expect(rules("const entries = fs.readdirSync(workspaceRoot);")).toEqual(["root-readdir"]);
    expect(rules("const entries = await fs.readdir(runsDir);")).toEqual(["root-readdir"]);
    expect(rules("const dir = await fs.opendir(sessionsDir);")).toEqual(["root-readdir"]);
  });

  it("catches readdir/opendir inside iterative loops and self-recursive directory walkers", () => {
    expect(
      rules(
        [
          "while (queue.length > 0) {",
          "  const cur = queue.pop()!;",
          "  const entries = await fs.promises.readdir(cur);",
          "}",
        ].join("\n"),
      ),
    ).toEqual(["recursive-or-loop-readdir"]);

    expect(
      rules(
        [
          "function walk(dir: string) {",
          "  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {",
          "    if (e.isDirectory()) walk(path.join(dir, e.name));",
          "  }",
          "}",
        ].join("\n"),
      ),
    ).toEqual(["recursive-or-loop-readdir"]);

    expect(
      rules(
        [
          "function visit(dir: string) {",
          "  const entries = fs.readdirSync(dir);",
          "  if (entries.length > 0) visit(dir);",
          "}",
        ].join("\n"),
      ),
    ).toEqual(["recursive-or-loop-readdir"]);
  });

  it("catches whole-transcript reads via SessionManager.open or loop-readFile on transcripts", () => {
    expect(rules("const sm = SessionManager.open(file);")).toEqual(["whole-transcript-read"]);
    expect(
      rules(
        ["for (const transcriptPath of list) {", '  const raw = await fs.readFile(transcriptPath, "utf8");', "}"].join(
          "\n",
        ),
      ),
    ).toEqual(["whole-transcript-read"]);
  });

  it("catches whole-session scans via SessionStore.forEach or store materializers", () => {
    expect(rules("SessionStore.forEach(storePath, (row) => rows.push(row));")).toEqual(["whole-session-scan"]);
    expect(rules("const all = loadSessionStore(storePath);")).toEqual(["whole-session-scan"]);
    expect(rules("const { store } = loadCombinedSessionStoreForGateway(cfg);")).toEqual(["whole-session-scan"]);
  });

  it("catches unbounded SQL selects over session tables without LIMIT, aggregate, or point filter", () => {
    expect(rules('db.prepare("SELECT sessionKey, title FROM session_index ORDER BY updatedAt DESC").all();')).toEqual([
      "unbounded-session-sql",
    ]);
    expect(rules("db.prepare(`SELECT session_key, data_json FROM sessions`).all();")).toEqual([
      "unbounded-session-sql",
    ]);
  });

  it("catches expensive auth-store and config loads inside loops and array callbacks", () => {
    expect(
      rules(
        [
          "const out = candidates.map((row) => {",
          "  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });",
          "  return check(row, store);",
          "});",
        ].join("\n"),
      ),
    ).toEqual(["loop-expensive-load"]);

    expect(
      rules(
        [
          "for (const model of catalog) {",
          "  const display = readDisplayAuthStore(agentDir);",
          "  annotate(model, display);",
          "}",
        ].join("\n"),
      ),
    ).toEqual(["loop-expensive-load"]);

    expect(
      rules(
        [
          "for (const id of ids) {",
          '  const raw = fs.readFileSync(resolvePlayerOneConfigPath(), "utf8");',
          "  parse(id, raw);",
          "}",
        ].join("\n"),
      ),
    ).toEqual(["loop-expensive-load"]);
  });
});

describe("cry-wolf controls: bounded shapes must pass", () => {
  it("allows point queries, bounded SQL with LIMIT, and SQL aggregates", () => {
    expect(rules("const entry = resolveSessionEntryByKey(storePath, sessionKey);")).toEqual([]);
    expect(rules('db.prepare("SELECT sessionKey FROM session_index ORDER BY sortAt DESC LIMIT ?").all(50);')).toEqual(
      [],
    );
    expect(rules('db.prepare("SELECT COUNT(*) AS n FROM session_index").get();')).toEqual([]);
    expect(rules('db.prepare("SELECT sessionKey FROM session_index WHERE sessionKey = ?").get(key);')).toEqual([]);
    expect(rules('db.prepare("SELECT agentId, COUNT(*) AS cnt FROM session_index GROUP BY agentId").all();')).toEqual(
      [],
    );
  });

  it("allows single-load expressions in loop iterables and .map receivers", () => {
    expect(rules("const profiles = readRoutingProfiles({ cfg: loadConfig() }).map((p) => p.id);")).toEqual([]);
    expect(rules(["for (const p of resolvePaths(loadConfig())) {", "  inspect(p);", "}"].join("\n"))).toEqual([]);
  });

  it("allows single-folder non-root readdir outside loops and non-deep globs", () => {
    expect(rules("const items = await fs.readdir(singleAttachmentDir);")).toEqual([]);
    expect(rules('const top = await glob("*.json", { cwd: dir });')).toEqual([]);
  });
});

describe("inline allow markers and stale-tolerant pending allowlist entries", () => {
  const withMarker = (marker: string) =>
    guard.findViolations([`// ${marker}`, "const files = fs.readdirSync(sessionsDir);"].join("\n"), "probe.ts");

  it("accepts a marker with a reason inline or in the preceding comment block", () => {
    expect(withMarker("whole-scan: allowed because bounded by mtime cache")[0]?.marker).toBe("allowed");
    const inline = guard.findViolations(
      "const files = fs.readdirSync(sessionsDir); // whole-scan: allowed because cached by dir stat",
      "probe.ts",
    );
    expect(inline[0]?.marker).toBe("allowed");
  });

  it("recognizes existing turn-path allow markers too", () => {
    expect(withMarker("turn-path: whole-read allowed because maintenance sweep")[0]?.marker).toBe("allowed");
  });

  it("refuses a bare marker with no reason and blocks markers across intervening code", () => {
    expect(withMarker("whole-scan: allowed because")[0]?.marker).toBeNull();
    const separated = [
      "// whole-scan: allowed because the line below is fine",
      "const x = 1;",
      "const files = fs.readdirSync(sessionsDir);",
    ].join("\n");
    expect(guard.findViolations(separated, "probe.ts")[0]?.marker).toBeNull();
  });

  it("treats pendingPr allowlist entries as stale-tolerant once the PR removes the scan", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "whole-scan-pending-"));
    try {
      fs.mkdirSync(path.join(root, "src/gateway"), { recursive: true });
      fs.writeFileSync(path.join(root, "src/gateway/rpc.ts"), "export const ok = () => 1;\n");
      const scan = guard.scanHotPaths({
        repoRoot: root,
        entries: [{ file: "src/gateway/rpc.ts", category: "rpc", why: "fixture rpc" }],
        stops: [],
        owners: [],
        allowlist: [
          {
            file: "src/gateway/rpc.ts",
            rule: "root-readdir",
            why: "removed by pending PR",
            bound: "cached in pending PR",
            pendingPr: "#747",
          },
        ],
      });
      expect(scan.unmarked).toEqual([]);
      expect(scan.stalePending).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("mutations: reintroducing scans removed by slices A-I fails the guard", () => {
  function makeFixtureTree(files: Record<string, string>): { root: string; cleanup: () => void } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "whole-scan-mutation-"));
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
  }

  it("mutation 1 (slice A): per-row ensureAuthProfileStore inside route resolution fails loop-expensive-load", () => {
    const { root, cleanup } = makeFixtureTree({
      "src/gateway/server-methods/routing.ts":
        'import { judgeCandidates } from "../../agents/routing/router.js";\nexport const handle = () => judgeCandidates([]);\n',
      "src/agents/routing/router.ts": [
        "export function judgeCandidates(rows: string[]) {",
        "  return rows.map((row) => {",
        "    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });",
        "    return { row, store };",
        "  });",
        "}",
        "",
      ].join("\n"),
    });
    try {
      const scan = guard.scanHotPaths({
        repoRoot: root,
        entries: [{ file: "src/gateway/server-methods/routing.ts", category: "rpc", why: "routing RPC" }],
        stops: [],
        owners: [],
        allowlist: [],
      });
      expect(scan.unmarked).toHaveLength(1);
      expect(scan.unmarked[0]?.rule).toBe("loop-expensive-load");
      expect(scan.unmarked[0]?.chain).toEqual([
        "src/gateway/server-methods/routing.ts",
        "src/agents/routing/router.ts",
      ]);
    } finally {
      cleanup();
    }
  });

  it("mutation 2 (slice F): uncached recursive walkFlowFiles reached from timer fails recursive-or-loop-readdir", () => {
    const { root, cleanup } = makeFixtureTree({
      "src/gateway/player-one-registrations/flowCronScheduler.ts":
        'import { listFlows } from "../../flowdown/list.js";\nexport const tick = () => listFlows("/ws");\n',
      "src/flowdown/list.ts": [
        'import fs from "node:fs";',
        "export function listFlows(dir: string): string[] {",
        "  const out: string[] = [];",
        "  function walk(cur: string) {",
        "    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {",
        "      if (entry.isDirectory()) walk(cur + '/' + entry.name);",
        "      else out.push(entry.name);",
        "    }",
        "  }",
        "  walk(dir);",
        "  return out;",
        "}",
        "",
      ].join("\n"),
    });
    try {
      const scan = guard.scanHotPaths({
        repoRoot: root,
        entries: [
          {
            file: "src/gateway/player-one-registrations/flowCronScheduler.ts",
            category: "timer",
            why: "flow cron timer",
          },
        ],
        stops: [],
        owners: [],
        allowlist: [],
      });
      expect(scan.unmarked).toHaveLength(1);
      expect(scan.unmarked[0]?.rule).toBe("recursive-or-loop-readdir");
      expect(scan.unmarked[0]?.file).toBe("src/flowdown/list.ts");
    } finally {
      cleanup();
    }
  });

  it("mutation 3 (slice I): boot repair using SessionStore.forEach reached from startup fails whole-session-scan", () => {
    const { root, cleanup } = makeFixtureTree({
      "src/gateway/server-startup.ts":
        'import { repairRoots } from "../sessions/repair.js";\nexport const boot = () => repairRoots("/s");\n',
      "src/sessions/repair.ts": [
        "export function repairRoots(storePath: string) {",
        "  SessionStore.forEach(storePath, (row: unknown) => void row);",
        "}",
        "",
      ].join("\n"),
    });
    try {
      const scan = guard.scanHotPaths({
        repoRoot: root,
        entries: [{ file: "src/gateway/server-startup.ts", category: "startup", why: "gateway startup" }],
        stops: [],
        owners: [],
        allowlist: [],
      });
      expect(scan.unmarked).toHaveLength(1);
      expect(scan.unmarked[0]?.rule).toBe("whole-session-scan");
      expect(scan.unmarked[0]?.chain).toEqual(["src/gateway/server-startup.ts", "src/sessions/repair.ts"]);
    } finally {
      cleanup();
    }
  });

  it("mutation 4 (slice C / E): unbounded SELECT over session_index or readdirSync(agentsDir) fails", () => {
    const { root, cleanup } = makeFixtureTree({
      "src/gateway/server-methods/sidebar.ts": [
        'import { discoverAgents } from "../../config/sessions/targets.js";',
        "export function listAll(db: { prepare: (sql: string) => { all: () => unknown[] } }) {",
        "  discoverAgents('/agents');",
        '  return db.prepare("SELECT sessionKey, title FROM session_index ORDER BY updatedAt DESC").all();',
        "}",
        "",
      ].join("\n"),
      "src/config/sessions/targets.ts": [
        'import fs from "node:fs";',
        "export function discoverAgents(agentsDir: string) {",
        "  return fs.readdirSync(agentsDir);",
        "}",
        "",
      ].join("\n"),
    });
    try {
      const scan = guard.scanHotPaths({
        repoRoot: root,
        entries: [{ file: "src/gateway/server-methods/sidebar.ts", category: "rpc", why: "sidebar RPC" }],
        stops: [],
        owners: [],
        allowlist: [],
      });
      expect(scan.unmarked.map((v) => `${v.file}:${v.rule}`).toSorted()).toEqual([
        "src/config/sessions/targets.ts:root-readdir",
        "src/gateway/server-methods/sidebar.ts:unbounded-session-sql",
      ]);
    } finally {
      cleanup();
    }
  });

  it("mutation 5 (timer registry): adding an unregistered maintenance job fails scanPeriodicJobs", () => {
    const { root, cleanup } = makeFixtureTree({
      "src/gateway/sneaky-timer.ts": [
        "export function startSneaky() {",
        '  return registerMaintenanceJob({ name: "sneaky-full-scan", intervalMs: 30_000, run: async () => {} });',
        "}",
        "",
      ].join("\n"),
    });
    try {
      const result = guard.scanPeriodicJobs({ repoRoot: root, registry: [] });
      expect(result.unregistered).toHaveLength(1);
      expect(result.unregistered[0]?.name).toBe("sneaky-full-scan");
    } finally {
      cleanup();
    }
  });
});

describe("today's runtime tree", () => {
  it("lists real entries, stops, owners, allowlist reasons, and registered periodic jobs", () => {
    expect(guard.HOT_PATH_ENTRIES.length).toBeGreaterThanOrEqual(30);
    for (const entry of [...guard.HOT_PATH_ENTRIES, ...guard.GRAPH_STOPS, ...guard.STORE_OWNERS]) {
      expect(fs.existsSync(path.join(runtimeRoot, entry.file)), entry.file).toBe(true);
      expect(entry.why.length, entry.file).toBeGreaterThan(15);
    }
    for (const entry of guard.ALLOWLISTED_SCAN_SITES) {
      expect(entry.why.length, `${entry.file}:${entry.rule}`).toBeGreaterThan(15);
      expect(entry.bound.length, `${entry.file}:${entry.rule}`).toBeGreaterThan(15);
    }
    for (const job of guard.REGISTERED_PERIODIC_JOBS) {
      expect(fs.existsSync(path.join(runtimeRoot, job.file)), job.file).toBe(true);
      expect(job.bound.length, `${job.file}:${job.name}`).toBeGreaterThan(15);
    }
  });

  // No wall-clock assertion here: shared Vitest shards run parallel forks on
  // contended runners, where wall time stretches well past isolated runs.
  // Splitting the hot-path graph walk and the periodic-job scan into separate
  // cases also keeps each synchronous check away from Vitest's worker watchdog.
  it("passes cleanly with zero unmarked whole-scans on the hot-path graph", () => {
    const hot = guard.scanHotPaths();
    expect(hot.missingEntries).toEqual([]);
    expect(hot.modules).toBeGreaterThan(500);
    expect(hot.unmarked.map((s) => `${s.file}:${s.line} (${s.rule})`)).toEqual([]);
  });

  it("passes cleanly with zero unregistered periodic tasks or maintenance jobs", () => {
    const periodic = guard.scanPeriodicJobs();
    expect(periodic.unregistered.map((j) => `${j.file}:${j.line} ${j.name}`)).toEqual([]);
  });
});
