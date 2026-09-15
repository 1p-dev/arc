import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs guard script, no declarations; this is its self-test.
import * as guardModule from "../../scripts/check-turn-path-whole-reads.mjs";

/**
 * Self-test for the per-turn whole-read guard.
 *
 * A lint's failure mode is failing to fail, and this one stands in for four
 * releases of shakedown: `repairSessionFileIfNeeded` plus `SessionManager.open`
 * (0.3.197, 12,848 ms of blocked loop on one turn), the tail append's
 * whole-file fallback (0.3.194), the transcript listeners' whole-store walk
 * with a `realpathSync` per candidate (0.3.198 and 0.3.201), and the search
 * indexer's crawl (0.3.196). None of them was caught by a test.
 *
 * So the cases below are the four shapes themselves, written as a caller would
 * write them, plus the controls that stop the guard crying wolf on the reads
 * that are genuinely bounded -- a tail window, a point query, a listing surface
 * that is supposed to list.
 *
 * The last block plants a forbidden read in a real fixture tree and runs the
 * whole check over it, entry list and import walk included, so the wiring
 * between "this line is forbidden" and "the check exits 1" is proved rather
 * than assumed. It is the same shape as the `--gate` controls elsewhere: a
 * guard that has never been seen to fail is not a guard.
 */

// The shape written out here rather than declared beside the script: a `.d.mts`
// would agree with the guard by construction, and what this file is for is
// disagreeing with it.
const guard = guardModule as unknown as {
  findViolations: (source: string, fileName: string) => { line: number; rule: string; marker: string | null }[];
  scanTurnPath: (options?: Record<string, unknown>) => {
    modules: number;
    missingEntries: string[];
    unmarked: { file: string; line: number; rule: string; chain: string[] }[];
    allowed: { file: string; line: number }[];
    known: { file: string; line: number }[];
  };
  TURN_PATH_ENTRIES: { file: string; why: string }[];
  GRAPH_STOPS: { file: string; why: string }[];
  STORE_OWNERS: { file: string; why: string }[];
  KNOWN_OPEN_BUDGET: number;
  WHOLE_STORE_FUNCTIONS: string[];
  WHOLE_STORE_IMPORT_ALLOWLIST: { file: string; why: string }[];
  scanWholeStoreImporters: (options?: Record<string, unknown>) => {
    violations: { file: string; line: number; imported: string; specifier: string }[];
  };
};

const rules = (source: string): string[] => guard.findViolations(source, "probe.ts").map((violation) => violation.rule);

const runtimeRoot = path.resolve(import.meta.dirname, "../..");

describe("the four shipped shapes, as the guard must see them", () => {
  it("catches pi's whole-file open -- incident 1, the 0.3.197 block", () => {
    expect(rules("const manager = SessionManager.open(params.sessionFile);")).toEqual(["pi-whole-open"]);
    expect(rules("sessionManager = guardSessionManager(SessionManager.open(file), opts);")).toEqual(["pi-whole-open"]);
  });

  it("catches the repair scan's whole read -- incident 1's larger half", () => {
    expect(rules('const content = await fs.readFile(sessionFile, "utf-8");')).toEqual(["whole-transcript"]);
    expect(rules('const raw = fs.readFileSync(transcriptPath, "utf8");')).toEqual(["whole-transcript"]);
    expect(rules('const raw = await fs.promises.readFile(transcriptPath, "utf-8");')).toEqual(["whole-transcript"]);
    // Bare, imported by name rather than through the namespace.
    expect(rules('const raw = readFileSync(transcriptPath, "utf8");')).toEqual(["whole-transcript"]);
  });

  it("catches a whole-store materialiser -- incident 3's first half", () => {
    expect(rules("const store = loadSessionStore(storePath);")).toEqual(["whole-store"]);
    expect(rules("const { store } = loadCombinedSessionStoreForGateway(cfg);")).toEqual(["whole-store"]);
    expect(rules("const store = loadSessionStoreSummary(storePath);")).toEqual(["whole-store"]);
    expect(rules("const store = readSessionStoreReadOnly(storePath);")).toEqual(["whole-store"]);
  });

  it("catches a realpathSync walk over the store -- incident 3's second half", () => {
    expect(
      rules(
        [
          "for (const [key, entry] of Object.entries(store)) {",
          "  if (fs.realpathSync(entry.sessionFile) === target) return key;",
          "}",
        ].join("\n"),
      ),
    ).toEqual(["store-walk-realpath"]);
    expect(rules("const hit = sessions.find((s) => realpathSync(s.file) === target);")).toEqual([
      "store-walk-realpath",
    ]);
  });

  it("catches a readdir of the sessions directory", () => {
    expect(rules("const files = await fs.readdir(sessionsDir);")).toEqual(["sessions-readdir"]);
    expect(rules("const files = fs.readdirSync(sessionsDir);")).toEqual(["sessions-readdir"]);
  });

  it("reports one site per line, not one per node in the chain", () => {
    expect(guard.findViolations("const keys = Object.keys(loadSessionStore(storePath));", "probe.ts")).toHaveLength(1);
  });
});

describe("what the guard must NOT catch (the cry-wolf controls)", () => {
  it("ignores a point query, which is the replacement it is steering people to", () => {
    expect(rules("const entry = resolveSessionEntryByKey(storePath, sessionKey);")).toEqual([]);
    expect(rules("updateSessionStoreEntry(storePath, sessionKey, patch);")).toEqual([]);
  });

  it("ignores the off-loop loader and the streamed scan", () => {
    expect(rules('const open = await openSessionManagerOffLoop(file, "turn:session-load");')).toEqual([]);
    expect(rules("await readTranscriptLinesOffLoop(sessionFile, onLine);")).toEqual([]);
  });

  it("ignores a read of something that is not a transcript or a store", () => {
    expect(rules('const cfg = fs.readFileSync(configPath, "utf8");')).toEqual([]);
    expect(rules("const files = fs.readdirSync(workspaceDir);")).toEqual([]);
  });

  it("ignores realpathSync outside a loop over the store", () => {
    expect(rules("const resolved = fs.realpathSync(sessionFile);")).toEqual([]);
    expect(rules("const real = files.map((f) => fs.realpathSync(f));")).toEqual([]);
  });

  it("ignores a type declaration that merely names the store", () => {
    expect(rules("type Loader = typeof loadSessionStore;")).toEqual([]);
  });
});

describe("the markers", () => {
  const withMarker = (marker: string) =>
    guard.findViolations([`  // ${marker}`, "  const store = loadSessionStore(storePath);"].join("\n"), "probe.ts");

  it("accepts an allowance carrying a reason", () => {
    expect(withMarker("turn-path: whole-read allowed because the sweep lists by definition")[0].marker).toBe("allowed");
  });

  it("accepts a KNOWN debt carrying a name and a cost", () => {
    expect(withMarker("turn-path: whole-read KNOWN probe -- 250 ms at 22k sessions, per turn")[0].marker).toBe("known");
  });

  it("refuses a bare marker with no reason, which is the way past a red build", () => {
    expect(withMarker("turn-path: whole-read allowed because")[0].marker).toBeNull();
    expect(withMarker("turn-path: whole-read KNOWN")[0].marker).toBeNull();
  });

  it("reads a marker on the line itself as well as in the block above it", () => {
    const inline = guard.findViolations(
      "const store = loadSessionStore(p); // turn-path: whole-read allowed because listing",
      "probe.ts",
    );
    expect(inline[0].marker).toBe("allowed");
  });

  it("does not let a marker reach past intervening code", () => {
    const source = [
      "// turn-path: whole-read allowed because the line below is fine",
      "const other = 1;",
      "const store = loadSessionStore(storePath);",
    ].join("\n");
    expect(guard.findViolations(source, "probe.ts")[0].marker).toBeNull();
  });
});

describe("the entry list is a real list of real modules", () => {
  it("names entries, stops and owners, and every one of them exists", () => {
    // The control that the check is not passing over nothing: a rename that
    // emptied the turn path would otherwise read as a clean run.
    expect(guard.TURN_PATH_ENTRIES.length).toBeGreaterThan(15);
    for (const entry of [...guard.TURN_PATH_ENTRIES, ...guard.GRAPH_STOPS, ...guard.STORE_OWNERS]) {
      expect(fs.existsSync(path.join(runtimeRoot, entry.file)), entry.file).toBe(true);
      expect(entry.why.length, entry.file).toBeGreaterThan(20);
    }
  });

  it("puts the modules of all four incidents on the walked graph", () => {
    const scan = guard.scanTurnPath();
    expect(scan.missingEntries).toEqual([]);
    // Half the runtime, and that is the point: a turn reaches a long way.
    expect(scan.modules).toBeGreaterThan(500);
  });
});

describe("the check itself, run over a fixture tree", () => {
  /**
   * A whole check on a planted violation. `findViolations` above proves the
   * classifier; this proves the part that has actually failed in this repo
   * before -- a guard whose walk, resolver or exemption list quietly stops
   * reaching the code it names. The fixture is a two-module tree so the import
   * walk, not just the scan, is what carries the check to the violation.
   */
  function fixture(body: string): { root: string; cleanup: () => void } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "turn-path-guard-"));
    fs.mkdirSync(path.join(root, "src/turn"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "src/turn/entry.ts"),
      ['import { helper } from "./helper.js";', "export const run = () => helper();", ""].join("\n"),
    );
    fs.writeFileSync(path.join(root, "src/turn/helper.ts"), body);
    return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
  }

  const options = (root: string) => ({
    repoRoot: root,
    entries: [{ file: "src/turn/entry.ts", why: "the fixture's turn entry" }],
    stops: [],
    owners: [],
  });

  it("goes red on a planted whole read one import away from the entry", () => {
    const { root, cleanup } = fixture(
      ["export function helper() {", "  return loadSessionStore(storePath);", "}", ""].join("\n"),
    );
    try {
      const scan = guard.scanTurnPath(options(root));
      expect(scan.unmarked).toHaveLength(1);
      expect(scan.unmarked[0].file).toBe("src/turn/helper.ts");
      expect(scan.unmarked[0].rule).toBe("whole-store");
      // The chain is what tells the author why their module is on the turn path.
      expect(scan.unmarked[0].chain).toEqual(["src/turn/entry.ts", "src/turn/helper.ts"]);
    } finally {
      cleanup();
    }
  });

  it("goes green on the same tree once the read is marked", () => {
    const { root, cleanup } = fixture(
      [
        "export function helper() {",
        "  // turn-path: whole-read allowed because the fixture says so, at length",
        "  return loadSessionStore(storePath);",
        "}",
        "",
      ].join("\n"),
    );
    try {
      const scan = guard.scanTurnPath(options(root));
      expect(scan.unmarked).toEqual([]);
      expect(scan.allowed).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  it("does not follow a type-only import, because it erases at run time", () => {
    const { root, cleanup } = fixture(
      ["export function helper() {", "  return loadSessionStore(storePath);", "}", ""].join("\n"),
    );
    try {
      fs.writeFileSync(
        path.join(root, "src/turn/entry.ts"),
        ['import type { helper } from "./helper.js";', "export type Run = typeof helper;", ""].join("\n"),
      );
      expect(guard.scanTurnPath(options(root)).unmarked).toEqual([]);
    } finally {
      cleanup();
    }
  });
});

describe("the whole-store import allowlist", () => {
  /** A bare tree to plant an importer in. The allowlist scan walks files, not a graph. */
  function makeFixtureTree(): { root: string; cleanup: () => void } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "whole-store-imports-"));
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
  }

  /**
   * The guard has to be SEEN to fail, or it is decoration. Planting an import in
   * a fixture tree is the same control the turn-path half uses.
   */
  it("fails on a new module importing a whole-store function", () => {
    const { root, cleanup } = makeFixtureTree();
    try {
      fs.mkdirSync(path.join(root, "src/somewhere"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "src/somewhere/new-caller.ts"),
        [
          'import { updateSessionStore } from "../config/sessions.js";',
          "export const go = () => updateSessionStore;",
          "",
        ].join("\n"),
      );
      const scan = guard.scanWholeStoreImporters({ repoRoot: root, allowlist: [] });
      expect(scan.violations).toHaveLength(1);
      expect(scan.violations[0]?.file).toBe("src/somewhere/new-caller.ts");
      expect(scan.violations[0]?.imported).toBe("updateSessionStore");
    } finally {
      cleanup();
    }
  });

  it("does not fire on a test file, or on an allowlisted one", () => {
    const { root, cleanup } = makeFixtureTree();
    try {
      fs.mkdirSync(path.join(root, "src/somewhere"), { recursive: true });
      const source = [
        'import { loadSessionStore } from "../config/sessions.js";',
        "export const go = () => loadSessionStore;",
        "",
      ].join("\n");
      fs.writeFileSync(path.join(root, "src/somewhere/thing.test.ts"), source);
      fs.writeFileSync(path.join(root, "src/somewhere/allowed.ts"), source);
      const scan = guard.scanWholeStoreImporters({
        repoRoot: root,
        allowlist: [{ file: "src/somewhere/allowed.ts", why: "fixture" }],
      });
      expect(scan.violations).toEqual([]);
    } finally {
      cleanup();
    }
  });

  /**
   * `src/sessions/session-files.ts` defines its OWN zero-argument
   * `loadSessionStore`. A name-based guard would flag every caller of that
   * unrelated function, which is why this one matches on the IMPORT.
   */
  it("ignores a same-named function imported from somewhere else", () => {
    const { root, cleanup } = makeFixtureTree();
    try {
      fs.mkdirSync(path.join(root, "src/somewhere"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "src/somewhere/other.ts"),
        [
          'import { loadSessionStore } from "../sessions/session-files.js";',
          "export const go = () => loadSessionStore;",
          "",
        ].join("\n"),
      );
      expect(guard.scanWholeStoreImporters({ repoRoot: root, allowlist: [] }).violations).toEqual([]);
    } finally {
      cleanup();
    }
  });
});

describe("today's tree", () => {
  it("has no production module importing a whole-store function off the allowlist", () => {
    expect(guard.scanWholeStoreImporters().violations).toEqual([]);
  });

  it("has no unmarked per-turn whole read, and its known debt is at budget", () => {
    const scan = guard.scanTurnPath();
    expect(scan.unmarked.map((site) => `${site.file}:${site.line} (${site.rule})`)).toEqual([]);
    // Not `toBeLessThanOrEqual`: a debt that has been paid must be recorded as
    // paid, or the budget rots into headroom the way a stale seam budget does.
    expect(scan.known).toHaveLength(guard.KNOWN_OPEN_BUDGET);
  });
});
