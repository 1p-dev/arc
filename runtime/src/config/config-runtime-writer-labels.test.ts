import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Every direct `writeConfigFile` call — and any callback or alias reference to
 * `writeConfigFile` — in the gateway, core runtime, and bundled extensions
 * names its writer in the `Config overwrite:` audit log line.
 *
 * `config-writer-boundary.test.ts` holds `mutateConfigFile` and the gateway
 * `config.*` RPC handlers to the same rule, while the CLI/command tree has its
 * own sweep. This test covers the remaining core runtime directories and every
 * bundled extension under `runtime/extensions/`.
 */

const RUNTIME_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SRC_ROOT = path.join(RUNTIME_ROOT, "src");
const EXTENSIONS_ROOT = path.join(RUNTIME_ROOT, "extensions");

/** Top-level `runtime/src/` directories owned by the CLI/command writer sweep. */
const CLI_COMMAND_ROOTS = new Set(["cli", "commands", "hooks", "secrets", "security", "wizard"]);

/** Non-production test helpers under `runtime/src/` that seed temp configs. */
const SRC_TEST_HELPERS = new Set([
  "a2a/a2a.test-helpers.ts",
  "browser/server.control-server.test-harness.ts",
  "config/test-helpers.ts",
  "gateway/server.auth.shared.ts",
  "gateway/test-helpers.e2e.ts",
  "gateway/test-helpers.mocks.ts",
  "gateway/test-helpers.server.ts",
  "gateway/test-temp-config.ts",
]);

/**
 * Forwarding helpers whose `writeConfigFile` call delegates to options or a
 * callback supplied by a named caller (verified by dedicated assertions below).
 */
const FORWARDING_HELPERS = new Set(["src/gateway/startup-auth.ts", "extensions/matrix/src/matrix/monitor/startup.ts"]);

/**
 * Core API factories that intentionally expose `writeConfigFile` as a method on
 * a returned config/runtime object (all callers of those objects are checked).
 */
const API_OBJECT_EXPORTERS = new Set(["src/config/io.ts", "src/plugins/runtime/runtime-config.ts"]);

type UnnamedWrite = { line: number; call: string };

function isNamed(options: ts.Expression | undefined): boolean {
  if (!options || !ts.isObjectLiteralExpression(options)) {
    return false;
  }
  return options.properties.some((property) => {
    if (!property.name || !ts.isIdentifier(property.name) || property.name.text !== "writerLabel") {
      return false;
    }
    return (
      !ts.isPropertyAssignment(property) ||
      !ts.isStringLiteralLike(property.initializer) ||
      property.initializer.text.trim().length > 0
    );
  });
}

function isInsideTypeNode(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isTypeNode(current) || ts.isInterfaceDeclaration(current) || ts.isTypeAliasDeclaration(current)) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

/**
 * True when an `Identifier` named `writeConfigFile` is in a declaration,
 * import/export, or property-name position rather than a runtime value use.
 */
function isNonValuePosition(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent || isInsideTypeNode(node)) {
    return true;
  }
  if (
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent)
  ) {
    return true;
  }
  if (
    (ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isBindingElement(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  if (ts.isPropertyAssignment(parent) && parent.name === node) {
    return true;
  }
  // `obj.writeConfigFile` is handled at the enclosing PropertyAccessExpression.
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return true;
  }
  return false;
}

/**
 * Calls in a file that write config without a `writerLabel`, plus bare value
 * references that pass `writeConfigFile` as a callback or alias without
 * wrapping it to attach a `writerLabel`.
 */
function findUnnamedWrites(source: string, opts?: { allowApiObjectShorthand?: boolean }): UnnamedWrite[] {
  const file = ts.createSourceFile("probe.ts", source, ts.ScriptTarget.Latest, true);
  const writes: ts.CallExpression[] = [];
  const reads: ts.CallExpression[] = [];
  const bareRefs: ts.Node[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : "";
      if (name === "writeConfigFile") {
        writes.push(node);
      } else if (name === "readConfigFileSnapshotForWrite") {
        reads.push(node);
      }
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === "writeConfigFile") {
      const parent = node.parent;
      const isCallee = parent && ts.isCallExpression(parent) && parent.expression === node;
      if (!isCallee && !isInsideTypeNode(node)) {
        bareRefs.push(node);
      }
    } else if (ts.isIdentifier(node) && node.text === "writeConfigFile") {
      if (!isNonValuePosition(node)) {
        const parent = node.parent;
        const isCallee = parent && ts.isCallExpression(parent) && parent.expression === node;
        const isAllowedShorthand =
          opts?.allowApiObjectShorthand === true &&
          parent &&
          ts.isShorthandPropertyAssignment(parent) &&
          parent.name === node;
        if (!isCallee && !isAllowedShorthand) {
          bareRefs.push(node);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  const at = (node: ts.Node, call: string): UnnamedWrite => ({
    line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
    call,
  });

  const unnamed: UnnamedWrite[] = [];
  let forwardsBaseline = false;
  for (const write of writes) {
    const options = write.arguments[1];
    if (options && !ts.isObjectLiteralExpression(options)) {
      // The options came from the baseline read, so the label must be given there.
      forwardsBaseline = true;
    } else if (!isNamed(options)) {
      unnamed.push(at(write, "writeConfigFile"));
    }
  }
  if (forwardsBaseline) {
    const unnamedReads = reads.filter((read) => !isNamed(read.arguments[0]));
    unnamed.push(...unnamedReads.map((read) => at(read, "readConfigFileSnapshotForWrite")));
    if (reads.length === 0) {
      unnamed.push({ line: 1, call: "writeConfigFile with options from another file" });
    }
  }
  for (const ref of bareRefs) {
    unnamed.push(at(ref, "writeConfigFile passed as value"));
  }
  return unnamed;
}

async function listTsFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist") {
          continue;
        }
        await walk(path.join(dir, entry.name));
        continue;
      }
      if (entry.isFile() && entry.name.endsWith(".ts") && !/\.(?:test|spec|d)\.ts$/u.test(entry.name)) {
        found.push(path.join(dir, entry.name));
      }
    }
  };
  await walk(root);
  return found;
}

describe("config writes made by gateway, core runtime, and extensions", () => {
  it("name their writer on every core non-CLI writeConfigFile call or callback", async () => {
    const offenders: string[] = [];
    let writers = 0;
    for (const absolutePath of await listTsFiles(SRC_ROOT)) {
      const relativeFromSrc = path.relative(SRC_ROOT, absolutePath).split(path.sep).join("/");
      const topDir = relativeFromSrc.split("/")[0] ?? "";
      if (
        CLI_COMMAND_ROOTS.has(topDir) ||
        topDir === "test-utils" ||
        SRC_TEST_HELPERS.has(relativeFromSrc) ||
        FORWARDING_HELPERS.has(`src/${relativeFromSrc}`)
      ) {
        continue;
      }
      const source = await fs.readFile(absolutePath, "utf8");
      if (!source.includes("writeConfigFile")) {
        continue;
      }
      const key = `src/${relativeFromSrc}`;
      if (source.includes("writeConfigFile(")) {
        writers += 1;
      }
      offenders.push(
        ...findUnnamedWrites(source, {
          allowApiObjectShorthand: API_OBJECT_EXPORTERS.has(key),
        }).map((write) => `${key}:${write.line} ${write.call}`),
      );
    }
    expect(offenders).toEqual([]);
    expect(writers).toBeGreaterThanOrEqual(5);
  });

  it("name their writer on every extension writeConfigFile call or callback", async () => {
    const offenders: string[] = [];
    let writers = 0;
    for (const absolutePath of await listTsFiles(EXTENSIONS_ROOT)) {
      const relativeFromExt = path.relative(EXTENSIONS_ROOT, absolutePath).split(path.sep).join("/");
      if (FORWARDING_HELPERS.has(`extensions/${relativeFromExt}`)) {
        continue;
      }
      const source = await fs.readFile(absolutePath, "utf8");
      if (!source.includes("writeConfigFile")) {
        continue;
      }
      if (source.includes("writeConfigFile(")) {
        writers += 1;
      }
      offenders.push(
        ...findUnnamedWrites(source).map((write) => `extensions/${relativeFromExt}:${write.line} ${write.call}`),
      );
    }
    expect(offenders).toEqual([]);
    expect(writers).toBeGreaterThanOrEqual(10);
  });

  it("wires named writer labels into forwarding and callback helpers", async () => {
    const serverImpl = await fs.readFile(path.join(SRC_ROOT, "gateway/server.impl.ts"), "utf8");
    expect(serverImpl).toContain('writerLabel: "gateway-startup-auth"');
    expect(serverImpl).toContain('writerLabel: "gateway/startup-control-ui-origins"');

    const matrixMonitorIndex = await fs.readFile(
      path.join(EXTENSIONS_ROOT, "matrix/src/matrix/monitor/index.ts"),
      "utf8",
    );
    expect(matrixMonitorIndex).toContain('writerLabel: "extension/matrix.startup-avatar-sync"');
  });

  it("detects unnamed writes, empty labels, unnamed baseline reads, and bare value references", () => {
    expect(findUnnamedWrites("await writeConfigFile(next);")).toHaveLength(1);
    expect(findUnnamedWrites('await writeConfigFile(next, { writerLabel: "" });')).toHaveLength(1);
    expect(findUnnamedWrites('await writeConfigFile(next, { writerLabel: "gateway/test" });')).toEqual([]);
    expect(
      findUnnamedWrites(`
        const { writeOptions } = await readConfigFileSnapshotForWrite();
        await writeConfigFile(next, writeOptions);
      `),
    ).toHaveLength(1);
    expect(
      findUnnamedWrites(`
        const { writeOptions } = await readConfigFileSnapshotForWrite({ writerLabel: "extension/test" });
        await writeConfigFile(next, writeOptions);
      `),
    ).toEqual([]);
    expect(findUnnamedWrites("maybeSeed({ writeConfig: writeConfigFile });")).toEqual([
      { line: 1, call: "writeConfigFile passed as value" },
    ]);
    expect(findUnnamedWrites("maybeSeed({ writeConfigFile });")).toEqual([
      { line: 1, call: "writeConfigFile passed as value" },
    ]);
    expect(findUnnamedWrites("maybeSeed(runtime.config.writeConfigFile);")).toEqual([
      { line: 1, call: "writeConfigFile passed as value" },
    ]);
    expect(findUnnamedWrites("const save = writeConfigFile;")).toEqual([
      { line: 1, call: "writeConfigFile passed as value" },
    ]);
    expect(findUnnamedWrites("await (deps?.writeCfg ?? writeConfigFile)(next);")).toEqual([
      { line: 1, call: "writeConfigFile passed as value" },
    ]);
    expect(
      findUnnamedWrites(
        'maybeSeed({ writeConfig: async (cfg) => await writeConfigFile(cfg, { writerLabel: "gateway/seed" }) });',
      ),
    ).toEqual([]);
  });
});
