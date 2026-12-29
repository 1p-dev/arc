import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STOCK_SLEEP_ROUTING } from "../notifications/modes-contract.js";
import {
  ORCHESTRATION_NON_MIGRATION_META_KEYS,
  ORCHESTRATION_ONE_TIME_MIGRATIONS,
  reapplyOrchestrationMigrationsIntroducedAfter,
  type OrchestrationOneTimeMigration,
} from "./orchestration-schema.js";
import { closeOrchestrationDb, getOrchestrationDb, setOrchestrationDbPathForTests } from "./orchestration-store.js";

const PRE_RING_SLEEP = JSON.stringify({
  urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
  normal: { channels: [], strategy: "all-at-once" },
  low: { channels: [], strategy: "all-at-once" },
});

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const META_WRITE_SQL_RE = /\b(?:INSERT(?:\s+OR\s+[A-Z]+)?\s+INTO|UPDATE)\s+meta\b/i;

const here = dirname(fileURLToPath(import.meta.url));
const ORCHESTRATION_META_WRITER_FILES = [
  resolve(here, "orchestration-schema.ts"),
  resolve(here, "orchestration-store.ts"),
];

type StaticMetaScanResult = {
  keys: string[];
  unrecognized: string[];
};

function readStaticString(node: ts.Expression): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function collectConstStrings(sourceFile: ts.SourceFile): Map<string, string> {
  const bindings = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableStatement(node) && (node.declarationList.flags & ts.NodeFlags.Const) !== 0) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          const text = readStaticString(decl.initializer);
          if (text !== null) {
            bindings.set(decl.name.text, text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return bindings;
}

function enclosingFunctionName(node: ts.Node): string | null {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isFunctionDeclaration(current) && current.name) {
      return current.name.text;
    }
    current = current.parent;
  }
  return null;
}

function extractInlineSqlKey(sql: string): string | null {
  const insertMatch = sql.match(/\bVALUES\s*\(\s*'([^']+)'/i);
  if (insertMatch) {
    return insertMatch[1];
  }
  const updateMatch = sql.match(/\bWHERE\s+key\s*=\s*'([^']+)'/i);
  if (updateMatch) {
    return updateMatch[1];
  }
  return null;
}

function keyArgIndexForSql(sql: string): number {
  const collapsed = sql.replace(/\s+/g, " ");
  if (/^\s*UPDATE\s+meta\b/i.test(collapsed)) {
    // Count `?` parameters before `key = ?` in UPDATE meta SET ... WHERE key = ?.
    const keyPos = collapsed.search(/\bkey\s*=\s*\?/i);
    if (keyPos < 0) {
      return -1;
    }
    const before = collapsed.slice(0, keyPos);
    return (before.match(/\?/g) ?? []).length;
  }
  // INSERT [OR ...] INTO meta (key, value) VALUES (?, ?): key is column index in the column list (default 0).
  const colsMatch = collapsed.match(/\bINTO\s+meta\s*\(([^)]+)\)/i);
  if (colsMatch) {
    const cols = colsMatch[1].split(",").map((col) => col.trim().toLowerCase());
    const idx = cols.indexOf("key");
    if (idx >= 0) {
      return idx;
    }
  }
  return 0;
}

function resolveKeyArg(
  arg: ts.Expression | undefined,
  sourceFile: ts.SourceFile,
  constStrings: Map<string, string>,
  inRollbackFunction: boolean,
): { kind: "key"; value: string } | { kind: "rollback-marker" } | { kind: "unknown"; text: string } {
  if (!arg) {
    return { kind: "unknown", text: "<missing arg>" };
  }
  const literal = readStaticString(arg);
  if (literal !== null) {
    return { kind: "key", value: literal };
  }
  if (ts.isIdentifier(arg)) {
    const resolved = constStrings.get(arg.text);
    if (resolved !== undefined) {
      return { kind: "key", value: resolved };
    }
  }
  // Rollback inside reapplyOrchestrationMigrationsIntroducedAfter only restores `migration.markerKey`
  // from ORCHESTRATION_ONE_TIME_MIGRATIONS.
  if (inRollbackFunction && arg.getText(sourceFile) === "migration.markerKey") {
    return { kind: "rollback-marker" };
  }
  return { kind: "unknown", text: arg.getText(sourceFile) };
}

/**
 * Statically scans a TypeScript source file for every `INSERT`/`UPDATE` against
 * `orchestration.db`'s `meta` table, resolving literal keys and `const` bindings
 * and failing closed on unrecognized dynamic keys.
 */
function extractMetaWriteKeys(sourceText: string, fileName: string): StaticMetaScanResult {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const constStrings = collectConstStrings(sourceFile);
  const keys: string[] = [];
  const unrecognized: string[] = [];

  // Track `const stmt = db.prepare("INSERT ... INTO meta ...")` statements so we can inspect `stmt.run(...)`.
  const preparedMetaVars: Array<{
    varName: string;
    sql: string;
    scope: ts.Node;
    line: number;
    used: boolean;
    inRollback: boolean;
  }> = [];

  const recordRunCall = (sql: string, runArgs: readonly ts.Expression[], line: number, inRollback: boolean) => {
    const inlineKey = extractInlineSqlKey(sql);
    if (inlineKey !== null) {
      keys.push(inlineKey);
      return;
    }
    const keyIdx = keyArgIndexForSql(sql);
    if (keyIdx < 0) {
      unrecognized.push(`${fileName}:${line} (cannot locate key parameter in SQL: ${sql.trim()})`);
      return;
    }
    const resolved = resolveKeyArg(runArgs[keyIdx], sourceFile, constStrings, inRollback);
    if (resolved.kind === "key") {
      keys.push(resolved.value);
    } else if (resolved.kind === "unknown") {
      unrecognized.push(`${fileName}:${line} (dynamic meta key: ${resolved.text})`);
    }
  };

  const visitPrepare = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if ((method === "prepare" || method === "exec") && node.arguments.length >= 1) {
        const sqlArg = node.arguments[0];
        const sql = readStaticString(sqlArg);
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        if (sql === null) {
          if (META_WRITE_SQL_RE.test(sqlArg.getText(sourceFile))) {
            unrecognized.push(`${fileName}:${line} (dynamic SQL writing meta: ${sqlArg.getText(sourceFile)})`);
          }
        } else if (META_WRITE_SQL_RE.test(sql)) {
          const inRollback = enclosingFunctionName(node) === "reapplyOrchestrationMigrationsIntroducedAfter";
          if (method === "exec") {
            const inlineKey = extractInlineSqlKey(sql);
            if (inlineKey !== null) {
              keys.push(inlineKey);
            } else {
              unrecognized.push(`${fileName}:${line} (meta write via exec without static key)`);
            }
          } else if (
            ts.isPropertyAccessExpression(node.parent) &&
            node.parent.name.text === "run" &&
            ts.isCallExpression(node.parent.parent)
          ) {
            recordRunCall(sql, node.parent.parent.arguments, line, inRollback);
          } else if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
            const scope = node.parent.parent.parent.parent ?? sourceFile;
            preparedMetaVars.push({ varName: node.parent.name.text, sql, scope, line, used: false, inRollback });
          } else {
            unrecognized.push(`${fileName}:${line} (untracked prepared statement writing meta)`);
          }
        }
      }
    }
    ts.forEachChild(node, visitPrepare);
  };
  visitPrepare(sourceFile);

  const visitRuns = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "run" &&
      ts.isIdentifier(node.expression.expression)
    ) {
      const varName = node.expression.expression.text;
      for (const entry of preparedMetaVars) {
        if (entry.varName !== varName) {
          continue;
        }
        let cur: ts.Node | undefined = node;
        while (cur && cur !== entry.scope) {
          cur = cur.parent;
        }
        if (cur === entry.scope) {
          entry.used = true;
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          recordRunCall(entry.sql, node.arguments, line, entry.inRollback);
        }
      }
    }
    ts.forEachChild(node, visitRuns);
  };
  visitRuns(sourceFile);

  for (const entry of preparedMetaVars) {
    if (!entry.used) {
      unrecognized.push(
        `${fileName}:${entry.line} (prepared meta writer '${entry.varName}' never called directly via .run)`,
      );
    }
  }

  return { keys, unrecognized };
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "orch-restore-migrations-"));
  setOrchestrationDbPathForTests(join(tmpDir, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("orchestration.db meta key registry guard", () => {
  it("classifies every meta key written on fresh open as either non-migration or a versioned one-time migration", () => {
    const db = getOrchestrationDb();
    const writtenKeys = (db.prepare("SELECT key FROM meta ORDER BY key").all() as Array<{ key: string }>).map(
      (row) => row.key,
    );
    const migrationKeys = new Set(ORCHESTRATION_ONE_TIME_MIGRATIONS.map((entry) => entry.markerKey));

    for (const key of migrationKeys) {
      expect(
        ORCHESTRATION_NON_MIGRATION_META_KEYS.has(key),
        `${key} cannot be listed as both a non-migration meta key and a one-time migration`,
      ).toBe(false);
    }

    const unclassified = writtenKeys.filter(
      (key) => !ORCHESTRATION_NON_MIGRATION_META_KEYS.has(key) && !migrationKeys.has(key),
    );
    expect(
      unclassified,
      `Unclassified orchestration.db meta key(s): ${unclassified.join(", ")}. Add each one-time data migration to ORCHESTRATION_ONE_TIME_MIGRATIONS (with its introducedIn release) so full restores re-run it safely, or to ORCHESTRATION_NON_MIGRATION_META_KEYS if it is not a one-time migration.`,
    ).toEqual([]);

    for (const entry of ORCHESTRATION_ONE_TIME_MIGRATIONS) {
      expect(entry.introducedIn).toMatch(SEMVER_RE);
      expect(writtenKeys).toContain(entry.markerKey);
    }
  });

  it("classifies every meta write in orchestration-schema.ts and orchestration-store.ts, including conditional or lazy writers", () => {
    const migrationKeys = new Set(ORCHESTRATION_ONE_TIME_MIGRATIONS.map((entry) => entry.markerKey));
    const discoveredKeys: string[] = [];
    const unrecognized: string[] = [];

    for (const filePath of ORCHESTRATION_META_WRITER_FILES) {
      const scan = extractMetaWriteKeys(readFileSync(filePath, "utf8"), filePath);
      discoveredKeys.push(...scan.keys);
      unrecognized.push(...scan.unrecognized);
    }

    expect(unrecognized, `Unrecognized orchestration.db meta write(s): ${unrecognized.join("; ")}`).toEqual([]);
    // Sanity check that the scanner actually sees the existing writers.
    expect(discoveredKeys).toContain("sleep_mode_urgent_no_ring_migrated");
    expect(discoveredKeys).toContain("store_version");

    const unclassified = [...new Set(discoveredKeys)].filter(
      (key) => !ORCHESTRATION_NON_MIGRATION_META_KEYS.has(key) && !migrationKeys.has(key),
    );
    expect(
      unclassified,
      `Unclassified orchestration.db meta write(s) in source: ${unclassified.join(", ")}. Add each one-time data migration to ORCHESTRATION_ONE_TIME_MIGRATIONS (with its introducedIn release) or to ORCHESTRATION_NON_MIGRATION_META_KEYS.`,
    ).toEqual([]);
  });

  it("negative control: static meta-write scanner catches conditional/lazy writes and fails closed on dynamic keys", () => {
    const fabricatedSource = `
      const LAZY_KEY = "lazy_backfill_v1";
      export function runLaterOnlyWhenLegacyRowsExist(db: any, dynamicKey: string) {
        if (db.prepare("SELECT 1 FROM contacts").get()) {
          db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run("conditional_literal_v1", "1");
          db.prepare("UPDATE meta SET value = ? WHERE key = ?").run("done", LAZY_KEY);
          db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(dynamicKey, "1");
        }
      }
    `;
    const scan = extractMetaWriteKeys(fabricatedSource, "fabricated.ts");
    expect(scan.keys).toEqual(["conditional_literal_v1", "lazy_backfill_v1"]);
    expect(scan.unrecognized).toHaveLength(1);
    expect(scan.unrecognized[0]).toContain("dynamicKey");
  });
});

describe("reapplyOrchestrationMigrationsIntroducedAfter", () => {
  it("returns empty when the database has no meta table", () => {
    const db = new DatabaseSync(":memory:");
    try {
      expect(reapplyOrchestrationMigrationsIntroducedAfter(db, "4.0.49")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("clears and re-runs only migrations introduced after the backup release", () => {
    const db = getOrchestrationDb();
    const t0 = "2026-12-01T10:00:00.000Z";
    db.prepare(
      `INSERT INTO contacts (id, workspaceId, listId, displayName, kind, isPrimary, metadata, createdAt, updatedAt)
       VALUES ('c_op', 'default', 'list_main', 'Sample Operator', 'operator', 1, NULL, ?, ?)`,
    ).run(t0, t0);
    db.prepare(
      `INSERT INTO contact_modes (id, contactId, name, builtIn, routing, instructions, createdAt, updatedAt)
       VALUES ('sleep', 'c_op', 'Sleep', 1, ?, '', ?, ?)`,
    ).run(PRE_RING_SLEEP, t0, t0);

    // Same release (4.0.50): Sleep migration already ran on the source, so leave both marker and row alone.
    expect(reapplyOrchestrationMigrationsIntroducedAfter(db, "4.0.50")).not.toContain(
      "sleep_mode_urgent_no_ring_migrated",
    );
    expect(
      JSON.parse(
        (
          db.prepare("SELECT routing FROM contact_modes WHERE contactId = 'c_op' AND id = 'sleep'").get() as {
            routing: string;
          }
        ).routing,
      ),
    ).toEqual(JSON.parse(PRE_RING_SLEEP));

    // Older release (4.0.49): clear marker, upgrade untouched Sleep, and re-stamp marker.
    expect(reapplyOrchestrationMigrationsIntroducedAfter(db, "4.0.49")).toContain("sleep_mode_urgent_no_ring_migrated");
    expect(
      JSON.parse(
        (
          db.prepare("SELECT routing FROM contact_modes WHERE contactId = 'c_op' AND id = 'sleep'").get() as {
            routing: string;
          }
        ).routing,
      ),
    ).toEqual(STOCK_SLEEP_ROUTING);
    expect(db.prepare("SELECT value FROM meta WHERE key = 'sleep_mode_urgent_no_ring_migrated'").get()).toEqual({
      value: "1",
    });
  });

  it("still runs a migration if its marker was already cleared by an interrupted boot", () => {
    const db = getOrchestrationDb();
    let calls = 0;
    const custom: OrchestrationOneTimeMigration[] = [
      {
        markerKey: "custom_interrupted_migration",
        introducedIn: "4.0.60",
        run: (conn) => {
          calls += 1;
          conn
            .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
            .run("custom_interrupted_migration", "1");
          return 1;
        },
      },
    ];

    expect(reapplyOrchestrationMigrationsIntroducedAfter(db, "4.0.59", custom)).toEqual([]);
    expect(calls).toBe(1);
    expect(db.prepare("SELECT value FROM meta WHERE key = 'custom_interrupted_migration'").get()).toEqual({
      value: "1",
    });
  });

  it("restores the previous marker when a migration throws so startup does not crash-loop, and leaves absent markers absent", () => {
    const db = getOrchestrationDb();
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run("throwing_migration_with_marker", "v1");

    const throwingWithMarker: OrchestrationOneTimeMigration[] = [
      {
        markerKey: "throwing_migration_with_marker",
        introducedIn: "4.0.60",
        run: () => {
          throw new Error("boom during reapply");
        },
      },
    ];
    expect(() => reapplyOrchestrationMigrationsIntroducedAfter(db, "4.0.59", throwingWithMarker)).toThrow(
      "boom during reapply",
    );
    expect(db.prepare("SELECT value FROM meta WHERE key = 'throwing_migration_with_marker'").get()).toEqual({
      value: "v1",
    });

    const throwingWithoutMarker: OrchestrationOneTimeMigration[] = [
      {
        markerKey: "throwing_migration_without_marker",
        introducedIn: "4.0.60",
        run: () => {
          throw new Error("boom without prior marker");
        },
      },
    ];
    expect(() => reapplyOrchestrationMigrationsIntroducedAfter(db, "4.0.59", throwingWithoutMarker)).toThrow(
      "boom without prior marker",
    );
    expect(db.prepare("SELECT value FROM meta WHERE key = 'throwing_migration_without_marker'").get()).toBeUndefined();
  });
});
