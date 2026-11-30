import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const RUNTIME_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REPO_ROOT = path.resolve(RUNTIME_ROOT, "..");
const NON_PRODUCTION_CODE_FILES = new Set([
  path.join(RUNTIME_ROOT, "scripts", "zai-fallback-repro.ts"),
  path.join(RUNTIME_ROOT, "src", "config", "test-helpers.ts"),
  // Seeds a temp-directory `1p.json` for suites that need a booted
  // gateway's runtime snapshot (#664). It writes the file the way a tenant's
  // installer does, on purpose: the point of the fixture is that the writer
  // under test finds a real, unstamped file there. Only reachable from tests --
  // and only listed here because it is a helper rather than a `.test.ts`, which
  // the walker skips by name.
  path.join(RUNTIME_ROOT, "src", "test-utils", "booted-gateway-config.ts"),
  path.join(RUNTIME_ROOT, "src", "gateway", "test-helpers.e2e.ts"),
  path.join(RUNTIME_ROOT, "src", "gateway", "test-helpers.mocks.ts"),
  path.join(RUNTIME_ROOT, "src", "gateway", "test-helpers.server.ts"),
  path.join(RUNTIME_ROOT, "src", "gateway", "test-temp-config.ts"),
  // Writes the agents list into a temp-directory `1p.json` for the A2A suites;
  // a helper rather than a `.test.ts`, and imported only by tests.
  path.join(RUNTIME_ROOT, "src", "a2a", "a2a.test-helpers.ts"),
]);

async function readRuntimeSource(relativePath: string): Promise<string> {
  return await fs.readFile(path.join(RUNTIME_ROOT, relativePath), "utf8");
}

async function readRepoSource(relativePath: string): Promise<string> {
  return await fs.readFile(path.join(REPO_ROOT, relativePath), "utf8");
}

async function listProductionCodeFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const absolutePath = path.join(root, entry.name);
    if (entry.isDirectory() && entry.name === "node_modules") {
      continue;
    }
    if (NON_PRODUCTION_CODE_FILES.has(absolutePath)) {
      continue;
    }
    if (entry.isDirectory()) {
      files.push(...(await listProductionCodeFiles(absolutePath)));
      continue;
    }
    if (
      entry.isFile() &&
      /\.(?:[cm]?js|ts)$/u.test(entry.name) &&
      !/\.(?:test|spec)\.(?:[cm]?js|ts)$/u.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
    ) {
      files.push(absolutePath);
    }
  }
  return files;
}

type ProductionSource = { filePath: string; source: string };

// The sweeps below walk the same trees (src/ and extensions/ four times over), so each tree is listed and read once
// per run of this file rather than once per sweep.
const productionSourcesByRoot = new Map<string, Promise<ProductionSource[]>>();

function productionSources(root: string): Promise<ProductionSource[]> {
  let sources = productionSourcesByRoot.get(root);
  if (!sources) {
    sources = (async () => {
      const read: ProductionSource[] = [];
      // One at a time: thousands of files read at once would open as many descriptors.
      for (const filePath of await listProductionCodeFiles(root)) {
        read.push({ filePath, source: await fs.readFile(filePath, "utf8") });
      }
      return read;
    })();
    productionSourcesByRoot.set(root, sources);
  }
  return sources;
}

function handlerBlock(source: string, method: "config.set" | "config.patch" | "config.apply") {
  const start = source.indexOf(`  "${method}":`);
  if (start < 0) {
    throw new Error(`Missing ${method} handler`);
  }
  const next = source.indexOf('\n  "config.', start + method.length + 5);
  return source.slice(start, next < 0 ? undefined : next);
}

const RAW_FS_MUTATION_NAMES = new Set([
  "appendFile",
  "appendFileSync",
  "copyFile",
  "copyFileSync",
  "rename",
  "renameSync",
  "rm",
  "rmSync",
  "truncate",
  "truncateSync",
  "unlink",
  "unlinkSync",
  "writeFile",
  "writeFileAtomic",
  "writeFileAtomicSync",
  "writeFileSync",
  "writeConfigAtomic",
  "writeConfigAtomicSync",
  "writeConfigFileAtomic",
]);

const RAW_FS_MUTATION_NAME_IN_TEXT = new RegExp(`\\b(?:${[...RAW_FS_MUTATION_NAMES].join("|")})\\b`, "u");

// The escapes through which source text spells a name the parser reads as that name: `\u{...}` and `\uXXXX` in
// identifiers and strings, and `\xHH`, legacy octal, a line continuation and an identity escape (`\i` is `i`) in
// strings (callName reads `fs["\x77riteFile"]` as writeFile).
const SOURCE_ESCAPE =
  /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([0-7]{1,3})|(\r\n|[\n\r\u2028\u2029])|([^]))/gu;

function decodeSourceEscapes(source: string): string {
  return source.replace(SOURCE_ESCAPE, (escape: string, ...groups: Array<string | undefined>): string => {
    const [braced, unicode, hex, octal, lineBreak, identity] = groups;
    if (lineBreak !== undefined) {
      return "";
    }
    if (identity !== undefined) {
      return identity;
    }
    const codePoint = Number.parseInt(braced ?? unicode ?? hex ?? octal ?? "", octal === undefined ? 16 : 8);
    return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : escape;
  });
}

/**
 * Whether findRawCanonicalConfigWrites (without additionalRawWriterNames) could
 * report anything for `source`. It reports only calls to a raw writer name, and
 * every such name is one of RAW_FS_MUTATION_NAMES, an import that names one, or
 * a local function whose body calls one: each puts a raw name in the text, as
 * written or behind an escape. So a file that names none, either way, is skipped
 * without parsing it, which is most files.
 */
function mayHoldRawWriter(source: string): boolean {
  return (
    RAW_FS_MUTATION_NAME_IN_TEXT.test(source) ||
    (source.includes("\\") && RAW_FS_MUTATION_NAME_IN_TEXT.test(decodeSourceEscapes(source)))
  );
}

function identifierLooksCanonicalConfig(name: string): boolean {
  return /^(?:CONFIG_FILE|canonicalConfigPath|configFile|configPath|liveConfigPath)$/u.test(name);
}

function collectCanonicalBindingNames(name: ts.BindingName, target: Set<string>): void {
  if (ts.isIdentifier(name)) {
    if (identifierLooksCanonicalConfig(name.text)) {
      target.add(name.text);
    }
    return;
  }
  for (const element of name.elements) {
    if (!ts.isOmittedExpression(element)) {
      collectCanonicalBindingNames(element.name, target);
    }
  }
}

function isPlayerOneConfigLiteral(expression: ts.Expression): boolean {
  const current = unwrapExpression(expression);
  return ts.isStringLiteralLike(current) && current.text === "1p.json";
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function callName(expression: ts.Expression): string | null {
  const current = unwrapExpression(expression);
  if (ts.isIdentifier(current)) {
    return current.text;
  }
  if (ts.isPropertyAccessExpression(current)) {
    return current.name.text;
  }
  if (
    ts.isElementAccessExpression(current) &&
    current.argumentExpression &&
    ts.isStringLiteralLike(current.argumentExpression)
  ) {
    return current.argumentExpression.text;
  }
  return null;
}

function expressionCanResolveToCanonicalConfig(
  expression: ts.Expression,
  canonicalAliases: ReadonlySet<string>,
): boolean {
  const current = unwrapExpression(expression);
  if (ts.isIdentifier(current)) {
    return canonicalAliases.has(current.text);
  }
  if (ts.isStringLiteralLike(current)) {
    return /(?:^|[/\\])1p\.json$/u.test(current.text);
  }
  if (ts.isTemplateExpression(current) || ts.isNoSubstitutionTemplateLiteral(current)) {
    return current.getText().includes("1p.json");
  }
  if (
    ts.isPropertyAccessExpression(current) &&
    (current.name.text === "configPath" || current.name.text === "configFile")
  ) {
    return true;
  }
  if (ts.isPropertyAccessExpression(current) && current.name.text === "PLAYER_ONE_CONFIG_PATH") {
    return true;
  }
  if (
    ts.isElementAccessExpression(current) &&
    current.argumentExpression &&
    ts.isStringLiteralLike(current.argumentExpression) &&
    current.argumentExpression.text === "PLAYER_ONE_CONFIG_PATH"
  ) {
    return true;
  }
  if (ts.isAwaitExpression(current)) {
    return expressionCanResolveToCanonicalConfig(current.expression, canonicalAliases);
  }
  if (ts.isCallExpression(current)) {
    const name = callName(current.expression);
    if (name === "getConfigPath" || name === "resolveConfigPath") {
      return true;
    }
    if (
      (name === "join" || name === "resolve") &&
      current.arguments.some((argument) => isPlayerOneConfigLiteral(argument))
    ) {
      return true;
    }
    if (
      current.arguments.length === 1 &&
      (name === "canonicalizeConfigPathSync" || name === "realpathSync" || name === "resolve")
    ) {
      return expressionCanResolveToCanonicalConfig(current.arguments[0], canonicalAliases);
    }
    return false;
  }
  if (ts.isConditionalExpression(current)) {
    return (
      expressionCanResolveToCanonicalConfig(current.whenTrue, canonicalAliases) ||
      expressionCanResolveToCanonicalConfig(current.whenFalse, canonicalAliases)
    );
  }
  if (ts.isObjectLiteralExpression(current)) {
    return current.properties.some((property) => {
      if (!ts.isPropertyAssignment(property)) {
        return false;
      }
      const name = property.name;
      const propertyName = ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
      return (
        (propertyName === "configPath" || propertyName === "configFile") &&
        expressionCanResolveToCanonicalConfig(property.initializer, canonicalAliases)
      );
    });
  }
  if (ts.isBinaryExpression(current)) {
    if (
      current.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken &&
      current.operatorToken.kind !== ts.SyntaxKind.BarBarToken &&
      current.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      return false;
    }
    return (
      expressionCanResolveToCanonicalConfig(current.left, canonicalAliases) ||
      expressionCanResolveToCanonicalConfig(current.right, canonicalAliases)
    );
  }
  return false;
}

function findRawCanonicalConfigWrites(
  source: string,
  options: {
    assumeConfigNamesCanonical?: boolean;
    traceLocalWrappers?: boolean;
    additionalRawWriterNames?: readonly string[];
  } = {},
): string[] {
  const sourceFile = ts.createSourceFile(
    "config-writer-boundary-fixture.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const rawFunctionNames = new Set([...RAW_FS_MUTATION_NAMES, ...(options.additionalRawWriterNames ?? [])]);
  const aliasCandidates: Array<{ name: string; expression: ts.Expression }> = [];
  const functionBodies = new Map<string, ts.ConciseBody>();
  const canonicalAliasSeeds = new Set<string>();

  const collectAliases = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      (node.moduleSpecifier.text === "fs" ||
        node.moduleSpecifier.text === "fs/promises" ||
        node.moduleSpecifier.text === "node:fs" ||
        node.moduleSpecifier.text === "node:fs/promises")
    ) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const importedName = element.propertyName?.text ?? element.name.text;
          if (RAW_FS_MUTATION_NAMES.has(importedName)) {
            rawFunctionNames.add(element.name.text);
          }
        }
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      aliasCandidates.push({ name: node.name.text, expression: node.initializer });
      if (options.assumeConfigNamesCanonical && identifierLooksCanonicalConfig(node.name.text)) {
        canonicalAliasSeeds.add(node.name.text);
      }
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) {
        functionBodies.set(node.name.text, node.initializer.body);
        for (const parameter of node.initializer.parameters) {
          if (options.assumeConfigNamesCanonical) {
            collectCanonicalBindingNames(parameter.name, canonicalAliasSeeds);
          }
        }
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      functionBodies.set(node.name.text, node.body);
      for (const parameter of node.parameters) {
        if (options.assumeConfigNamesCanonical) {
          collectCanonicalBindingNames(parameter.name, canonicalAliasSeeds);
        }
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      aliasCandidates.push({ name: node.left.text, expression: node.right });
    }
    ts.forEachChild(node, collectAliases);
  };
  collectAliases(sourceFile);

  const bodyCallsRawWriter = (body: ts.ConciseBody): boolean => {
    let callsRawWriter = false;
    const visit = (node: ts.Node): void => {
      if (callsRawWriter) {
        return;
      }
      if (ts.isCallExpression(node)) {
        const name = callName(node.expression);
        if (name && rawFunctionNames.has(name)) {
          callsRawWriter = true;
          return;
        }
      }
      if (node !== body && ts.isFunctionLike(node)) {
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(body);
    return callsRawWriter;
  };
  if (options.traceLocalWrappers) {
    let foundRawWrapper = true;
    while (foundRawWrapper) {
      foundRawWrapper = false;
      for (const [name, body] of functionBodies) {
        if (!rawFunctionNames.has(name) && bodyCallsRawWriter(body)) {
          rawFunctionNames.add(name);
          foundRawWrapper = true;
        }
      }
    }
  }

  const canonicalAliases = new Set(canonicalAliasSeeds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of aliasCandidates) {
      if (
        !canonicalAliases.has(candidate.name) &&
        expressionCanResolveToCanonicalConfig(candidate.expression, canonicalAliases)
      ) {
        canonicalAliases.add(candidate.name);
        changed = true;
      }
    }
  }

  const matches: string[] = [];
  const collectCalls = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = callName(node.expression);
      if (
        name &&
        rawFunctionNames.has(name) &&
        node.arguments.some((argument) => expressionCanResolveToCanonicalConfig(argument, canonicalAliases))
      ) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        matches.push(`${line + 1}:${name}`);
      }
    }
    ts.forEachChild(node, collectCalls);
  };
  collectCalls(sourceFile);
  return matches;
}

/**
 * Every `mutateConfigFile` call, with the object literal it passes as options
 * (or null when it passes none).
 */
function findMutateConfigFileCalls(
  source: string,
  filePath: string,
): Array<{ line: number; options: ts.ObjectLiteralExpression | null }> {
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const calls: Array<{ line: number; options: ts.ObjectLiteralExpression | null }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && callName(node.expression) === "mutateConfigFile") {
      const second = node.arguments[1];
      calls.push({
        line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
        options: second && ts.isObjectLiteralExpression(second) ? second : null,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return calls;
}

function optionsCarryWriterLabel(options: ts.ObjectLiteralExpression | null): boolean {
  if (!options) {
    return false;
  }
  return options.properties.some((property) => {
    const name = property.name && ts.isIdentifier(property.name) ? property.name.text : null;
    if (name !== "label") {
      return false;
    }
    if (!ts.isPropertyAssignment(property)) {
      return true;
    }
    const value = property.initializer;
    return !ts.isStringLiteralLike(value) || value.text.trim().length > 0;
  });
}

describe("production config writer boundary", () => {
  it("keeps the known CLI and gateway mutation callers on the central writer", async () => {
    const callers = [
      "src/commands/agents.commands.bind.ts",
      "src/commands/agents.commands.add.ts",
      "src/commands/agents.commands.delete.ts",
      "src/commands/channels/add.ts",
      "src/cli/config-cli.ts",
      "src/gateway/server-methods/agents.ts",
      "src/gateway/server-methods/config.ts",
    ];

    for (const caller of callers) {
      const source = await readRuntimeSource(caller);
      // The central writer, or the read-modify-write over it (`mutateConfigFile`).
      expect(source, caller).toMatch(/\b(?:writeConfigFile|mutateConfigFile)\b/u);
      expect(source, caller).not.toMatch(/\b(?:writeConfigFileAtomic|withConfigWriteLock|acquireFileLock)\b/u);
    }
  });

  it("keeps agent-file deletion inside the central transaction", async () => {
    for (const caller of ["src/commands/agents.commands.delete.ts", "src/gateway/server-methods/agents.ts"]) {
      const source = await readRuntimeSource(caller);
      expect(source, caller).not.toMatch(/\bdeleteAgentEntryFile\b/u);
      expect(source, caller).toMatch(/agentFileDeleteIds\s*:/u);
    }
  });

  it("keeps intentional agent-id revival inside the central transaction", async () => {
    for (const caller of ["src/commands/agents.commands.add.ts", "src/gateway/server-methods/agents.ts"]) {
      const source = await readRuntimeSource(caller);
      expect(source, caller).not.toMatch(/\bclearAgentDeletionTombstone\b/u);
      expect(source, caller).toMatch(/agentFileReviveIds\s*:/u);
    }
  });

  it("has no direct agent-file tombstone mutation outside config internals", async () => {
    // plugin/src retired with THE FLIP (chunk 23): the moved wiring lives
    // under runtime/src/gateway/player-one-registrations and is scanned there.
    const roots = [path.join(RUNTIME_ROOT, "src"), path.join(RUNTIME_ROOT, "extensions")];
    const offenders: string[] = [];
    for (const root of roots) {
      for (const { filePath, source } of await productionSources(root)) {
        if (filePath === path.join(RUNTIME_ROOT, "src", "config", "agent-files.ts")) {
          continue;
        }
        if (/\b(?:deleteAgentEntryFile|clearAgentDeletionTombstone)\b/u.test(source)) {
          offenders.push(path.relative(REPO_ROOT, filePath));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps gateway set, patch, and apply writes bound to their write snapshots", async () => {
    const source = await readRuntimeSource("src/gateway/server-methods/config.ts");

    expect(source).toMatch(/await writeConfigFile\(config,\s*options\)/u);

    const expectedWriteCounts = new Map([
      ["config.set", 1],
      ["config.patch", 2],
      ["config.apply", 1],
    ] as const);
    for (const [method, expectedWriteCount] of expectedWriteCounts) {
      const block = handlerBlock(source, method);
      expect(block, method).toMatch(/readConfigFileSnapshotForWrite\(\)/u);
      const writeCalls = [...block.matchAll(/writeConfigOrRespond\(([\s\S]*?)\)\)/gu)].map((match) => match[1] ?? "");
      expect(writeCalls, method).toHaveLength(expectedWriteCount);
      for (const call of writeCalls) {
        expect(call, `${method} write`).toMatch(/,\s*writeOptions,\s*respond\s*$/u);
      }
    }
  });

  it("keeps CLI config set and unset on explicit write snapshots", async () => {
    const source = await readRuntimeSource("src/cli/config-cli.ts");

    expect(source).toMatch(/readConfigFileSnapshotForWrite/u);
    expect(source).toMatch(/writeConfigFile\(next,\s*writeRead!\.writeOptions\)/u);
    // The property is that BOTH set and unset write through an explicit write
    // snapshot rather than a raw write -- the shape of the options object is
    // incidental to that. The unset path no longer passes `unsetPaths` (#569:
    // it had already applied the removal itself, so the seam applied it twice,
    // which is destructive for an array index), but it still writes through the
    // snapshot's own writeOptions, which is what this guard exists to protect.
    expect(source).toMatch(/writeConfigFile\(next,\s*writeOptions\)/u);
  });

  it("keeps the doctor preflight from copying any config file", async () => {
    // The preflight once copied a ~/.clawdbot or ~/.moldbot config into place,
    // missing-only. The rename to Player One dropped that copy: the host step
    // folds those old configs into 1p.json (RULES.md H13), so the preflight
    // now reads the config and never writes or copies one.
    const source = await readRuntimeSource("src/commands/doctor-config-preflight.ts");
    const copyCalls = [...source.matchAll(/\bfs\.copyFile\s*\(([^)]*)\)/gu)].map((match) => match[1] ?? "");

    expect(copyCalls).toEqual([]);
    expect(source).not.toMatch(/\b(?:copyFile|writeFile|rename)(?:Sync)?\s*\(/u);
  });

  it("runs non-wizard channel lifecycle effects only after the central write", async () => {
    const source = await readRuntimeSource("src/commands/channels/add.ts");
    const start = source.indexOf("  const prevConfig = nextConfig;");
    const block = source.slice(start);
    const writeIndex = block.indexOf("await writeConfigFile(nextConfig)");
    const lifecycleIndex = block.indexOf("await plugin.lifecycle?.onAccountConfigChanged?.");

    expect(writeIndex).toBeGreaterThanOrEqual(0);
    expect(lifecycleIndex).toBeGreaterThan(writeIndex);
  });

  it("keeps plugin agent and site-admin mutations on the shared transaction surfaces", async () => {
    const callers = [
      // Moved into the runtime in plugin-migration chunk 13, same as the
      // site-admin writer below: the ratchet follows the code.
      ["runtime/src/agents/registry/create.ts", /\bmutateConfigFile\b/u],
      ["runtime/src/agents/registry/delete.ts", /\bmutateConfigFile\b/u],
      // Moved into the runtime in plugin-migration chunk 14. The ratchet
      // follows the code: this writer must still go through the lease.
      ["runtime/src/agents/tools/site-admin.ts", /\bconfigWriteLease\b/u],
    ] as const;

    for (const [caller, requiredBoundary] of callers) {
      const source = await readRepoSource(caller);
      expect(source, caller).toMatch(requiredBoundary);
      expect(source, caller).not.toMatch(/\b(?:writeConfigFileAtomic|withConfigWriteLock)\b/u);
    }

    const createSource = await readRepoSource("runtime/src/agents/registry/create.ts");
    const deleteSource = await readRepoSource("runtime/src/agents/registry/delete.ts");
    const provisionSource = await readRepoSource("runtime/src/agents/registry/provision.ts");
    expect(createSource).toMatch(/agentFileReviveIds\s*:/u);
    expect(deleteSource).toMatch(/agentFileDeleteIds\s*:/u);
    expect(provisionSource).toMatch(/agentFileReviveIds:\s*\["debugger"\]/u);
    expect(provisionSource).toMatch(/agentFileReviveIds:\s*createdCoreAgentIds/u);
  });

  it("guards files that exist, and the ones it names are the real writers", async () => {
    // The ratchet above reads its targets BY PATH. `fs.readFile` throws on a
    // vanished file, so a move that forgets to repoint fails loudly -- but a
    // path repointed at some other file that happens to satisfy the pattern
    // would pass while guarding nothing. These two checks close that: the
    // named files exist, and the site_admin entry names the file that actually
    // defines the tool.
    const guarded = [
      "runtime/src/agents/registry/create.ts",
      "runtime/src/agents/registry/delete.ts",
      "runtime/src/agents/tools/site-admin.ts",
    ];
    for (const relativePath of guarded) {
      await expect(
        fs.access(path.join(REPO_ROOT, relativePath)),
        `${relativePath} is named by the writer ratchet but does not exist`,
      ).resolves.toBeUndefined();
    }

    const siteAdmin = await readRepoSource("runtime/src/agents/tools/site-admin.ts");
    // Identity, not just a matching pattern: this is the site_admin tool.
    expect(siteAdmin).toMatch(/name:\s*"site_admin"/u);
    expect(siteAdmin).toMatch(/export function createSiteAdminTool\b/u);
  });

  it("keeps raw plugin config writers away from the canonical live config", async () => {
    // plugin/src retired with THE FLIP (chunk 23); the flipped wiring is
    // production runtime code now and the runtime-wide sweeps above and
    // below hold it. What this case still pins is the flipped tree
    // specifically -- the files that were the plugin -- so a raw writer
    // cannot ride back in through a future edit there.
    const pluginRoot = path.join(RUNTIME_ROOT, "src", "gateway", "player-one-registrations");
    const rawWriterCallers: string[] = [];
    for (const { filePath, source } of await productionSources(pluginRoot)) {
      if (/\bwriteConfigAtomic(?:Sync)?\s*\(/u.test(source)) {
        rawWriterCallers.push(path.relative(REPO_ROOT, filePath));
      }
    }

    // ZERO. The plugin holds no raw config writer at all as of plugin-migration
    // chunk 11 unit 6 -- `plugin/src/onboard-auth.ts`, the last one, is gone
    // and its remove path is a runtime module. The count went 3 -> 2 -> 0 across
    // units 5 and 6, and this is a ratchet: it may only ever stay at zero.
    // Anything that reappears here is a NEW raw writer, not a survivor.
    expect(rawWriterCallers).toEqual([]);
  });

  it("keeps the gateway's inherited raw writers away from the canonical live config", async () => {
    // The ratchet follows the WRITER, not the directory. When a raw writer moves
    // into the runtime the plugin-only scan above stops seeing it, so the same
    // guarantee has to be restated here or the code arrives unguarded --
    // the precedent being chunk 14's `gateway.restart` line and chunk 11's
    // dev-fake line in the case below.
    // Both halves of the connect/remove pair: unit 5 brought the writer, unit 6
    // brought the remover.
    const holders = [
      "runtime/src/agents/auth-profiles/auth-config-patch.ts",
      "runtime/src/agents/auth-profiles/auth-remove.ts",
    ];
    for (const held of holders) {
      const source = await readRepoSource(held);

      // The canonical config goes through the locked, CAS-checked boundary.
      expect(source, held).toMatch(/\bmutateConfigFile\b/u);

      // The raw helper survives ONLY for non-live legacy copies, and it is
      // reached exclusively through `findLegacyConfigFiles`, which excludes any
      // path aliasing the canonical file.
      expect(source, held).toMatch(/\bwriteLegacyConfigCopySync\s*\(/u);
      expect(source, held).not.toMatch(/writeLegacyConfigCopySync\(canonical(?:Config)?Path\b/u);
      expect(source, held).toMatch(/findLegacyConfigFiles\s*\(/u);
    }

    // The alias rule itself has ONE implementation, in auth-config-patch.ts:
    // dev+ino first, realpath as the fallback. auth-remove.ts imports the
    // predicate rather than repeating the checks.
    const owner = await readRepoSource(holders[0]);
    expect(owner).toMatch(/realpathSync/u);
    expect(owner).toMatch(/\b(?:dev|ino)\b/u);
    const importer = await readRepoSource(holders[1]);
    expect(importer).not.toMatch(/realpathSync/u);

    // These are the ONLY auth modules holding the raw helper, and both reach it
    // through the same predicate. A third would be a third copy of the alias
    // rule, which is the thing this whole boundary exists to prevent.
    const authRoot = path.join(REPO_ROOT, "runtime", "src", "agents", "auth-profiles");
    const rawInAuth: string[] = [];
    for (const { filePath, source } of await productionSources(authRoot)) {
      if (/\bwriteLegacyConfigCopySync\s*\(/u.test(source)) {
        rawInAuth.push(path.relative(REPO_ROOT, filePath));
      }
    }
    expect(rawInAuth.toSorted()).toEqual(holders.toSorted());
  });

  it("routes every former live plugin raw writer through the shared mutation boundary", async () => {
    for (const caller of [
      // `gateway.restart`, formerly plugin/src/rpc/admin.ts, moved into the
      // runtime's system handlers in plugin-migration chunk 14. The ratchet
      // follows the code: this writer must still go through mutateConfigFile.
      "runtime/src/gateway/server-methods/system.ts",
      // The boot chain's pluginData migration, formerly plugin/src/boot/init.ts,
      // moved into the runtime's boot sequence in plugin-migration chunk 23.
      "runtime/src/gateway/player-one-boot.ts",
      // Runtime-owned since chunk 11; a pin by path follows the file it pins.
      "runtime/src/dev-fake/index.ts",
    ]) {
      const source = await readRepoSource(caller);
      expect(source, caller).toMatch(/\bmutateConfigFile\b/u);
      expect(source, caller).not.toMatch(/\bwriteConfigAtomic(?:Sync)?\b/u);
    }

    const devFakeSource = await readRepoSource("runtime/src/dev-fake/index.ts");
    expect(devFakeSource).toMatch(
      /label:\s*"dev-fake-provider-reconcile",\s*agentFileReviveIds,\s*agentFileDeleteIds,/u,
    );
  });

  it("detects inline, imported-alias, and arbitrarily named canonical raw writes", () => {
    expect(
      findRawCanonicalConfigWrites(`
        import { writeFile as persist } from "node:fs/promises";
        const livePath = getConfigPath();
        const arbitraryAlias = livePath;
        await persist(arbitraryAlias, "{}");
        fs.renameSync(tempPath, getConfigPath());
      `),
    ).toEqual(["5:persist", "6:renameSync"]);

    expect(
      findRawCanonicalConfigWrites(
        `
        import fs from "node:fs";
        function renamedWriter(target, body) { fs.writeFileSync(target, body); }
        const livePath = path.join(process.env.PLAYER_ONE_STATE_DIR, "1p.json");
        renamedWriter(livePath, "{}");
      `,
        { assumeConfigNamesCanonical: true, traceLocalWrappers: true },
      ),
    ).toEqual(["5:renamedWriter"]);

    expect(
      findRawCanonicalConfigWrites(
        `
        import { dangerousCopy as renamedImport } from "./unsafe.js";
        const CONFIG_FILE = getConfigPath();
        renamedImport(seedPath, CONFIG_FILE);
      `,
        { additionalRawWriterNames: ["renamedImport"] },
      ),
    ).toEqual(["4:renamedImport"]);
  });

  // Control for the sweep's shortcut: a file it skips unparsed is one the finder could never flag, and the files it
  // must not skip (an imported alias, a local wrapper, the central writers themselves) are kept.
  it("skips unparsed only the files that name no raw writer", async () => {
    const importedAlias = `
      import { writeFile as persist } from "node:fs/promises";
      await persist(getConfigPath(), "{}");
    `;
    const localWrapper = `
      function renamedWriter(target, body) { fs.writeFileSync(target, body); }
      renamedWriter(CONFIG_FILE, "{}");
    `;
    expect(mayHoldRawWriter(importedAlias)).toBe(true);
    expect(mayHoldRawWriter(localWrapper)).toBe(true);
    // A name spelled through an escape is the name to the parser, so the shortcut must not skip it either.
    const escaped = {
      unicodeIdentifier: 'import fs from "node:fs";\nfs.wr\\u0069teFileSync(getConfigPath(), "{}");',
      bracedIdentifier: 'import fs from "node:fs";\nfs.wr\\u{69}teFileSync(getConfigPath(), "{}");',
      hexString: 'import fs from "node:fs";\nfs["\\x77riteFileSync"](getConfigPath(), "{}");',
      octalString: 'import fs from "node:fs";\nfs["\\167riteFileSync"](getConfigPath(), "{}");',
      lineContinuation: 'import fs from "node:fs";\nfs["write\\\nFileSync"](getConfigPath(), "{}");',
      identityString: 'import fs from "node:fs";\nfs["wr\\iteFileSync"](getConfigPath(), "{}");',
    };
    for (const [form, source] of Object.entries(escaped)) {
      expect(findRawCanonicalConfigWrites(source), form).toEqual(["2:writeFileSync"]);
      expect(mayHoldRawWriter(source), form).toBe(true);
    }
    // The #690 review's case B: both spellings in one file, no raw name written plainly anywhere in it.
    const caseB = [
      'import fs from "node:fs";',
      'fs.wr\\u0069teFileSync(getConfigPath(), "{}");',
      'fs["wr\\x69teFileSync"](getConfigPath(), "{}");',
    ].join("\n");
    expect(RAW_FS_MUTATION_NAME_IN_TEXT.test(caseB)).toBe(false);
    expect(findRawCanonicalConfigWrites(caseB)).toEqual(["2:writeFileSync", "3:writeFileSync"]);
    expect(mayHoldRawWriter(caseB)).toBe(true);
    for (const central of ["src/config/io.ts", "src/config/io-recovery.ts", "src/config/legacy-config-copy.ts"]) {
      expect(mayHoldRawWriter(await readRuntimeSource(central)), central).toBe(true);
    }

    const noRawName = `
      const CONFIG_FILE = getConfigPath();
      persistConfig(CONFIG_FILE, "{}");
      const note = "rmdir and writeFiles are other names";
    `;
    expect(mayHoldRawWriter(noRawName)).toBe(false);
    expect(
      findRawCanonicalConfigWrites(noRawName, { assumeConfigNamesCanonical: true, traceLocalWrappers: true }),
    ).toEqual([]);
  });

  it("allows only the reviewed missing-only helper at Docker's two canonical publication sites", async () => {
    const dockerSetup = await readRepoSource("ops/deploy/docker-setup.mjs");
    // The helper moved to the runtime in plugin-migration chunk 11
    // (`runtime/src/migrations/filesystem-migrations.ts`); docker-setup, which
    // is the container pre-flight script and not part of the runtime's own
    // graph, reaches it by bare specifier: the script ships at `/app/deploy`,
    // inside the `player-one` package, so Node answers it by self-reference through
    // the package's `exports` map. A pin by path follows the file it pins.
    const helper = await readRepoSource("runtime/src/migrations/filesystem-migrations.ts");

    expect(dockerSetup).toMatch(
      /import\s*\{[\s\S]*?copyFileAtomicMissingOnly[\s\S]*?\}\s*from\s*"player-one\/plugin-sdk\/player-one-filesystem-migrations"/u,
    );
    expect(
      findRawCanonicalConfigWrites(dockerSetup, {
        assumeConfigNamesCanonical: true,
        additionalRawWriterNames: ["copyFileAtomicMissingOnly"],
      }),
    ).toEqual([
      expect.stringMatching(/:copyFileAtomicMissingOnly$/u),
      expect.stringMatching(/:copyFileAtomicMissingOnly$/u),
    ]);
    expect(dockerSetup).toMatch(/copyFileAtomicMissingOnly\(SEED_CONFIG,\s*CONFIG_FILE\)/u);
    expect(dockerSetup).toMatch(/copyFileAtomicMissingOnly\(homeConfigFile,\s*configFile\)/u);
    expect(helper).toMatch(/fs\.linkSync\(tempPath,\s*target\)/u);
    expect(helper).toMatch(/publishedError\.published\s*=\s*true/u);
    expect(helper).not.toMatch(/fs\.(?:rmSync|unlinkSync)\(\s*target\b/u);
  });

  it("has no raw canonical filesystem writer outside the central Player One store", async () => {
    // plugin/ retired entirely (PLAN phase 2.3). The container pre-flight it
    // used to hold now lives beside start.sh in ops/deploy and stays in the
    // sweep from there.
    const roots = [
      path.join(RUNTIME_ROOT, "src"),
      path.join(RUNTIME_ROOT, "extensions"),
      path.join(RUNTIME_ROOT, "scripts"),
      path.join(REPO_ROOT, "ops", "deploy"),
    ];
    const approvedCentralFiles = new Set([
      path.join(RUNTIME_ROOT, "src", "commands", "doctor-config-preflight.ts"),
      path.join(RUNTIME_ROOT, "src", "config", "io.ts"),
      path.join(RUNTIME_ROOT, "src", "config", "io-recovery.ts"),
      path.join(RUNTIME_ROOT, "src", "config", "legacy-config-copy.ts"),
    ]);
    const offenders: string[] = [];
    const scriptRoots = [path.join(RUNTIME_ROOT, "scripts"), path.join(REPO_ROOT, "ops", "deploy")];
    for (const root of roots) {
      for (const { filePath, source } of await productionSources(root)) {
        if (approvedCentralFiles.has(filePath) || !mayHoldRawWriter(source)) {
          continue;
        }
        const isScript = scriptRoots.some(
          (scriptRoot) => filePath === scriptRoot || filePath.startsWith(`${scriptRoot}${path.sep}`),
        );
        for (const match of findRawCanonicalConfigWrites(source, {
          assumeConfigNamesCanonical: isScript,
          traceLocalWrappers: isScript,
        })) {
          offenders.push(`${path.relative(REPO_ROOT, filePath)}:${match}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it("keeps boot and first-create scripts off non-exclusive canonical config writes", async () => {
    const dockerSetup = await readRepoSource("ops/deploy/docker-setup.mjs");
    const pinBundled = await readRepoSource("ops/deploy/pin-bundled-plugins.mjs");
    const sandboxAgent = await readRepoSource("runtime/scripts/sandbox-agent.sh");
    const podmanSetup = await readRepoSource("runtime/scripts/podman/setup.sh");
    const podmanRun = await readRepoSource("runtime/scripts/run-player-one-podman.sh");

    const offenders: string[] = [];
    for (const [label, source, pattern] of [
      ["ops/deploy/docker-setup.mjs: raw canonical writer", dockerSetup, /\bwriteConfigFileAtomic\(CONFIG_FILE\b/u],
      ["ops/deploy/docker-setup.mjs: non-exclusive seed", dockerSetup, /\bcopyFileSync\(SEED_CONFIG,\s*CONFIG_FILE\b/u],
      ["ops/deploy/pin-bundled-plugins.mjs: raw canonical writer", pinBundled, /\bfs\.writeFileSync\(configFile\b/u],
      ["runtime/scripts/sandbox-agent.sh: root create mutation", sandboxAgent, /\bwrite_player_one_entry\s*\(\)/u],
      ["runtime/scripts/sandbox-agent.sh: Python root write", sandboxAgent, /\bp\.write_text\(/u],
      ["runtime/scripts/sandbox-agent.sh: Python root replacement", sandboxAgent, /\bos\.replace\(tmp,\s*p\)/u],
      ["runtime/scripts/sandbox-agent.sh: direct agent-file unlink", sandboxAgent, /\baf\.unlink\(\)/u],
      ["runtime/scripts/sandbox-agent.sh: inline registration rewrite", sandboxAgent, /c\["agents"\]\["list"\]/u],
      [
        "runtime/scripts/podman/setup.sh: non-exclusive first create",
        podmanSetup,
        /if \[\[ ! -f "\$PLAYER_ONE_CONFIG\/1p\.json" \]\]; then[\s\S]*?cat > '\$PLAYER_ONE_CONFIG\/1p\.json'/u,
      ],
      [
        "runtime/scripts/run-player-one-podman.sh: non-exclusive first create",
        podmanRun,
        /if \[\[ ! -f "\$CONFIG_JSON" \]\]; then[\s\S]*?>"\$CONFIG_JSON"/u,
      ],
    ] as const) {
      if (pattern.test(source)) {
        offenders.push(label);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("publishes missing-only podman configs with complete durable bytes and hard-link exclusivity", async () => {
    for (const caller of ["runtime/scripts/podman/setup.sh", "runtime/scripts/run-player-one-podman.sh"]) {
      const source = await readRepoSource(caller);
      expect(source, caller).toMatch(/mktemp ["']?\$\{?target\}?\.candidate\./u);
      expect(source, caller).toMatch(/sync -f ["']?\$candidate["']?/u);
      expect(source, caller).toMatch(/if ln -- ["']?\$candidate["']? ["']?\$target["']?/u);
      expect(source, caller).toMatch(/rm -f -- ["']?\$candidate["']?/u);
      const linkIndex = source.indexOf('if ln -- "$candidate" "$target"');
      const parentSync = 'sync -f "$(dirname "$target")"';
      const durablePublishIndex = source.indexOf(parentSync, linkIndex);
      const cleanupIndex = source.indexOf('rm -f -- "$candidate"', durablePublishIndex);
      const durableCleanupIndex = source.indexOf(parentSync, cleanupIndex);
      expect(linkIndex, caller).toBeGreaterThan(-1);
      expect(durablePublishIndex, caller).toBeGreaterThan(linkIndex);
      expect(cleanupIndex, caller).toBeGreaterThan(durablePublishIndex);
      expect(durableCleanupIndex, caller).toBeGreaterThan(cleanupIndex);
    }
  });

  /**
   * Every config write names its writer.
   *
   * `mutateConfigFile` carries its `label` through to the `Config overwrite:`
   * line, so an unlabelled call leaves `writer=unlabelled` on the trail and the
   * reader has to guess from the neighbouring log lines. Nine of twenty-three
   * call sites were unlabelled, which is how an auth-profile registration wrote
   * 1p.json twice on mai (13:48Z and 16:37Z, 2026-08-31) with nothing
   * saying who did it. The label is the whole mechanism, so the guard is on the
   * call rather than on the output.
   */
  it("names the writer on every central config mutation", async () => {
    const offenders: string[] = [];
    for (const root of [path.join(RUNTIME_ROOT, "src"), path.join(RUNTIME_ROOT, "extensions")]) {
      for (const { filePath, source } of await productionSources(root)) {
        if (!source.includes("mutateConfigFile")) {
          continue;
        }
        for (const call of findMutateConfigFileCalls(source, filePath)) {
          if (optionsCarryWriterLabel(call.options)) {
            continue;
          }
          offenders.push(`${path.relative(REPO_ROOT, filePath)}:${call.line}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  // Control: the finder is looking at the right thing. Without this, the sweep
  // above would read clean against a detector that had stopped matching.
  it("the writer-label finder sees a bare call and an empty label", () => {
    const bare = findMutateConfigFileCalls("await mutateConfigFile((config) => { return true; });\n", "probe.ts");
    expect(bare).toHaveLength(1);
    expect(optionsCarryWriterLabel(bare[0].options)).toBe(false);

    const empty = findMutateConfigFileCalls('await mutateConfigFile((config) => true, { label: "" });\n', "probe.ts");
    expect(optionsCarryWriterLabel(empty[0].options)).toBe(false);

    const named = findMutateConfigFileCalls(
      'await mutateConfigFile((config) => true, { lockTimeoutMs: 5, label: "probe" });\n',
      "probe.ts",
    );
    expect(optionsCarryWriterLabel(named[0].options)).toBe(true);
  });

  it("keeps sandbox lifecycle OS-only while retaining shipped no-op flags", async () => {
    const source = await readRepoSource("runtime/scripts/sandbox-agent.sh");

    expect(source).toMatch(/--no-register\)\s+shift/u);
    expect(source).toMatch(/--no-unregister\)\s+shift/u);
    expect(source).not.toMatch(/--name\|--emoji\|--tool-profile\)/u);
    expect(source).not.toMatch(/\b(?:write_player_one_entry|remove_player_one_entry|clearAgentDeletionTombstone)\b/u);
    expect(source).toMatch(/owned-by-runtime/u);
  });
});
