import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  OPERATOR_NOTIFY_TOOL_NAME,
  TEAMMATE_TOOL_NAME,
  TOOLS_LOAD_NAME,
} from "../../runtime/src/agents/required-runtime-tools.js";
import { resolveTools, type ToolGroup } from "player-one/plugin-sdk/tool-policy";
import { TEAMMATE_SEND_TOOL_NAME } from "../../runtime/src/agents/tools/policy/teammate-tools.js";
import { listTools } from "../../runtime/src/agents/tools/registry/catalog.js";
import { listToolsets } from "../../runtime/src/agents/tools/registry/toolsets.js";

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDirectory, "../..");

// The two static registration surfaces after the flip: the 163 core factories
// (register-agent-tools became core-tools-install, 1af64c38d) and the flip
// recorder that carries the former plugin/index.ts registrations.
const STATIC_REGISTRATION_FILES = [
  "runtime/src/agents/tools/core-tools-install.ts",
  "runtime/src/gateway/player-one-registrations/install.ts",
] as const;

const DYNAMIC_REGISTRATION_FILES = ["runtime/src/agents/tools/dynamic/registrar.ts"] as const;

const ROLE_GROUPS = [
  "main",
  "coordinator",
  "worker",
  "support",
] as const satisfies readonly ToolGroup[];

/**
 * Registered tools which deliberately are not granted to an agent role.
 *
 * Every entry must remain both registered and unreachable. If either side of
 * that contract changes, the relevance assertion below forces this exception
 * to be removed or reconsidered instead of becoming permanent test debris.
 */
const REGISTERED_NON_AGENT_EXCEPTIONS: Readonly<Record<string, string>> = {
  env_info:
    "Compatibility alias target; agents use consented support pointers instead of loading it directly.",
  flow_instantiate:
    "Flow mutation policy is intentionally unchanged pending a separate safety decision.",
  flow_patch: "Flow mutation policy is intentionally unchanged pending a separate safety decision.",
  flow_response:
    "Direct run response policy is intentionally unchanged pending a separate safety decision.",
  flow_runs_clear:
    "Destructive run-history cleanup remains ungranted pending a separate safety decision.",
  flow_step: "Inline flow driving remains ungranted pending session-binding hardening.",
  oc_vault_manage: "Operator-UI-only Vault surface; owner chat must not load it.",
  teammate_broadcast:
    "Deprecated compatibility registration hidden behind the canonical teammate surface.",
  teammate_message:
    "Deprecated compatibility registration hidden behind the canonical teammate surface.",
  tool_sandbox_migrate:
    "Retained migration utility, deliberately not exposed to an agent role for now.",
};

/** Toolset members intentionally advertised but currently clamped from every role. */
const TOOLSET_REACHABILITY_EXCEPTIONS: Readonly<Record<string, string>> = {
  flow_response:
    "Direct run response policy is intentionally unchanged pending a separate safety decision.",
  flow_runs_clear:
    "Destructive run-history cleanup remains ungranted pending a separate safety decision.",
  flow_step: "Inline flow driving remains ungranted pending session-binding hardening.",
};

/** Native policy names whose runtime construction or aliasing is not a static registry entry. */
const NATIVE_DISCOVERY_EXCEPTIONS: Readonly<Record<string, string>> = {
  apply_patch: "Conditionally constructed only for supported model/runtime combinations.",
  browser: "Legacy runtime alias for the discoverable oc_browser name.",
  oc_gateway: "Legacy policy alias for the discoverable gateway name.",
};

const EXTERNAL_FACTORY_NAMES: Readonly<Record<string, readonly string[]>> = {
  "player-one/plugin-sdk/engram#createEngramStatusTool": ["engram_status"],
};

type ImportBinding = {
  importedName: string;
  moduleSpecifier: string;
};

function parseSource(filePath: string): ts.SourceFile {
  return ts.createSourceFile(
    filePath,
    fs.readFileSync(filePath, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function collectImportBindings(sourceFile: ts.SourceFile): Map<string, ImportBinding> {
  const bindings = new Map<string, ImportBinding>();
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !statement.importClause
    ) {
      continue;
    }
    const moduleSpecifier = statement.moduleSpecifier.text;
    const namedBindings = statement.importClause.namedBindings;
    if (namedBindings && ts.isNamedImports(namedBindings)) {
      for (const element of namedBindings.elements) {
        bindings.set(element.name.text, {
          importedName: (element.propertyName ?? element.name).text,
          moduleSpecifier,
        });
      }
    }
  }
  return bindings;
}

function resolveSourceModule(fromFile: string, moduleSpecifier: string): string | undefined {
  // A migration seam is a real source file, not an external package: the
  // plugin reaches a tool the runtime now owns through
  // `player-one/plugin-sdk/<subpath>`, which is `runtime/src/plugin-sdk/<subpath>.ts`.
  // Resolving it keeps this inventory deriving tool names from the factory's
  // own source. The alternative -- an EXTERNAL_FACTORY_NAMES entry per tool --
  // would restate the names the guard exists to read, so a rename inside the
  // factory would stop being caught.
  const seam = /^player-one\/plugin-sdk\/([\w-]+)$/.exec(moduleSpecifier);
  if (seam) {
    const seamFile = path.join(repoRoot, "runtime", "src", "plugin-sdk", `${seam[1]}.ts`);
    return fs.existsSync(seamFile) ? seamFile : undefined;
  }
  if (!moduleSpecifier.startsWith(".")) return undefined;
  const unresolved = path.resolve(path.dirname(fromFile), moduleSpecifier);
  const candidates = [
    unresolved,
    unresolved.replace(/\.js$/, ".ts"),
    unresolved.replace(/\.mjs$/, ".mts"),
    path.join(unresolved, "index.ts"),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

/**
 * Where a module re-exports `name` from, if it does. A seam module is nothing
 * but `export { ... } from "./real/module.js"` lines, so following one is what
 * turns a seam import into the factory's actual source.
 */
function reexportSource(sourceFile: ts.SourceFile, name: string): string | undefined {
  for (const statement of sourceFile.statements) {
    if (!ts.isExportDeclaration(statement)) continue;
    if (!statement.moduleSpecifier || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
    const clause = statement.exportClause;
    if (!clause || !ts.isNamedExports(clause)) continue;
    for (const element of clause.elements) {
      if (element.name.text !== name) continue;
      return resolveSourceModule(sourceFile.fileName, statement.moduleSpecifier.text);
    }
  }
  return undefined;
}

function topLevelInitializers(sourceFile: ts.SourceFile): Map<string, ts.Expression> {
  const initializers = new Map<string, ts.Expression>();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer) {
        initializers.set(declaration.name.text, declaration.initializer);
      }
    }
  }
  return initializers;
}

/**
 * A string constant a module imports by name, one hop: a factory may name
 * itself with a constant another module owns (`audio_say`'s
 * AUDIO_SAY_TOOL_NAME lives in voice/audio-say-spoken.ts). Without the hop
 * that factory read as nameless, and the delegate search below followed its
 * other calls through five modules to a function that names no tool (the
 * v4.0.15 battery).
 */
function importedStringConstant(sourceFile: ts.SourceFile, local: string): ts.Expression | undefined {
  const binding = collectImportBindings(sourceFile).get(local);
  const modulePath = binding && resolveSourceModule(sourceFile.fileName, binding.moduleSpecifier);
  if (!binding || !modulePath) return undefined;
  const initializer = topLevelInitializers(parseSource(modulePath)).get(binding.importedName);
  return initializer && ts.isStringLiteralLike(initializer) ? initializer : undefined;
}

function staticStrings(
  expression: ts.Expression,
  resolve: (name: string) => ts.Expression | undefined,
  seen: ReadonlySet<string> = new Set(),
): string[] {
  if (ts.isStringLiteralLike(expression)) return [expression.text];
  if (ts.isConditionalExpression(expression)) {
    return [
      ...staticStrings(expression.whenTrue, resolve, seen),
      ...staticStrings(expression.whenFalse, resolve, seen),
    ];
  }
  if (ts.isIdentifier(expression) && !seen.has(expression.text)) {
    const initializer = resolve(expression.text);
    if (initializer) {
      return staticStrings(initializer, resolve, new Set(seen).add(expression.text));
    }
  }
  return [];
}

/**
 * The imported factory a thin wrapper DELEGATES to.
 *
 * The re-export hop above covers a seam, which declares nothing and forwards a
 * name. A wrapper is the other shape: it declares the factory, so the hop above
 * does not fire, but the body is `return someImportedFactory(...)` with a
 * policy argument threaded in and no tool name of its own. `skills-search.ts`
 * is exactly that -- the tool moved to the runtime and what stayed behind is
 * the hint policy the runtime may not import.
 *
 * Following the delegation keeps the tool NAME declared in one place. The
 * alternative -- restating `name: "skills_search"` in the wrapper so this
 * inventory can read it -- would put the name in two files, which is the drift
 * this guard exists to catch.
 *
 * The returned call is preferred over any other call in the body, so a wrapper
 * that logs or validates before delegating still resolves to the right factory.
 * An `import { x as y }` is followed by its ORIGINAL name, since that is what
 * the target module declares.
 */
function delegatedFactory(
  sourceFile: ts.SourceFile,
  factory: ts.Node,
): { modulePath: string; name: string } | undefined {
  const returned: string[] = [];
  const called: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      called.push(node.expression.text);
      if (ts.isReturnStatement(node.parent) || ts.isArrowFunction(node.parent)) {
        returned.push(node.expression.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(factory);
  const candidates = [...returned, ...called];
  if (candidates.length === 0) return undefined;

  for (const local of candidates) {
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      if (!ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const element of bindings.elements) {
        if (element.name.text !== local) continue;
        const imported = element.propertyName?.text ?? element.name.text;
        const modulePath = resolveSourceModule(
          sourceFile.fileName,
          statement.moduleSpecifier.text,
        );
        if (modulePath) return { modulePath, name: imported };
      }
    }
  }
  return undefined;
}

function findFactoryNode(sourceFile: ts.SourceFile, factoryName: string): ts.Node | undefined {
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === factoryName) {
      return statement;
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === factoryName) {
        return declaration.initializer;
      }
    }
  }
  return undefined;
}

function staticToolNamesFromFactory(
  modulePath: string,
  factoryName: string,
  seen: ReadonlySet<string> = new Set(),
): string[] {
  const sourceFile = parseSource(modulePath);
  const factory = findFactoryNode(sourceFile, factoryName);
  if (!factory) {
    // Not declared here: follow the re-export one hop. This is the seam case,
    // and it is bounded -- a module already visited is a cycle, not a chain.
    const nextModule = seen.has(modulePath) ? undefined : reexportSource(sourceFile, factoryName);
    if (nextModule) {
      return staticToolNamesFromFactory(nextModule, factoryName, new Set([...seen, modulePath]));
    }
    throw new Error(
      `Static tool factory ${factoryName} was not found in ${path.relative(repoRoot, modulePath)}`,
    );
  }

  const initializers = topLevelInitializers(sourceFile);
  const resolve = (name: string) =>
    initializers.get(name) ?? importedStringConstant(sourceFile, name);
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node)) {
      const propertyName =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : undefined;
      if (propertyName === "name") {
        for (const name of staticStrings(node.initializer, resolve)) names.add(name);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(factory);

  if (names.size === 0) {
    // Declared here but nameless: a wrapper delegating to the real factory.
    // Same "one more hop" as the re-export above, and bounded the same way.
    const delegate = seen.has(modulePath) ? undefined : delegatedFactory(sourceFile, factory);
    if (delegate) {
      return staticToolNamesFromFactory(
        delegate.modulePath,
        delegate.name,
        new Set([...seen, modulePath]),
      );
    }
    throw new Error(
      `Static tool factory ${factoryName} in ${path.relative(repoRoot, modulePath)} has no resolvable name` +
        (seen.size > 0
          ? ` (reached through ${[...seen].map((p) => path.relative(repoRoot, p)).join(" -> ")})`
          : ""),
    );
  }
  return [...names];
}

function staticRegisteredPluginToolNames(): Set<string> {
  const names = new Set<string>();

  for (const relativePath of STATIC_REGISTRATION_FILES) {
    const registrationPath = path.join(repoRoot, relativePath);
    const sourceFile = parseSource(registrationPath);
    const imports = collectImportBindings(sourceFile);

    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "registerTool"
      ) {
        const registrationFactory = node.arguments[0];
        const creatorNames = new Set<string>();
        // Take the OUTERMOST imported create* call and stop there. What is
        // nested inside a factory's arguments is its configuration, not another
        // tool: `createJobResumeTool(async (id) => { ... createTaggedLogger() ... })`
        // registers one tool and merely builds a logger on the way. Descending
        // into it collected both and tripped the "exactly one" check, which took
        // the whole file down at collection -- so this reported ZERO tests
        // rather than a failure, and the inventory silently stopped covering
        // anything.
        const findCreator = (candidate: ts.Node): void => {
          if (
            ts.isCallExpression(candidate) &&
            ts.isIdentifier(candidate.expression) &&
            candidate.expression.text.startsWith("create") &&
            imports.has(candidate.expression.text)
          ) {
            creatorNames.add(candidate.expression.text);
            return;
          }
          ts.forEachChild(candidate, findCreator);
        };
        if (registrationFactory) findCreator(registrationFactory);

        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        if (creatorNames.size !== 1) {
          throw new Error(
            `${relativePath}:${line} must statically register exactly one imported create* factory; found ${
              [...creatorNames].join(", ") || "none"
            }`,
          );
        }

        const localFactoryName = [...creatorNames][0];
        const binding = imports.get(localFactoryName)!;
        const externalKey = `${binding.moduleSpecifier}#${binding.importedName}`;
        const externalNames = EXTERNAL_FACTORY_NAMES[externalKey];
        if (externalNames) {
          for (const name of externalNames) names.add(name);
        } else {
          const modulePath = resolveSourceModule(registrationPath, binding.moduleSpecifier);
          if (!modulePath) {
            throw new Error(
              `${relativePath}:${line} imports ${binding.importedName} from unhandled module ${binding.moduleSpecifier}`,
            );
          }
          for (const name of staticToolNamesFromFactory(modulePath, binding.importedName)) {
            names.add(name);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  return names;
}

/**
 * Where an `api.registerTool(` call site can legitimately live. It was
 * `plugin/` alone while every registration was the plugin's; the dynamic-tool
 * registrar is a runtime module now, so its home is a root too. The point of
 * the scan is to catch a registration site nobody added to the two inventories
 * above, so a root has to be added whenever registration moves -- not the file.
 */
// Registration moved home at the flip: the 163 core factories under
// agents/tools (which also contains the dynamic registrar) and the flip
// recorder under player-one-registrations. The retired plugin root has no sources.
const REGISTRATION_SCAN_ROOTS = [
  "runtime/src/agents/tools",
  "runtime/src/gateway/player-one-registrations",
] as const;

function registrationSourceFiles(): string[] {
  const candidates: string[] = [];
  const visitDirectory = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visitDirectory(entryPath);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        const source = fs.readFileSync(entryPath, "utf8");
        if (/\.\s*registerTool\s*\(/.test(source)) candidates.push(entryPath);
      }
    }
  };
  for (const root of REGISTRATION_SCAN_ROOTS) visitDirectory(path.join(repoRoot, root));

  return candidates
    .filter((filePath) => {
      const sourceFile = parseSource(filePath);
      let found = false;
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "registerTool"
        ) {
          found = true;
          return;
        }
        if (!found) ts.forEachChild(node, visit);
      };
      visit(sourceFile);
      return found;
    })
    .map((filePath) => path.relative(repoRoot, filePath).replaceAll(path.sep, "/"))
    .sort();
}

function expandedRolePolicyNames(): Set<string> {
  const names = new Set<string>();
  for (const group of ROLE_GROUPS) {
    const policy = resolveTools(group);
    for (const name of policy.allow ?? []) names.add(name);
    for (const name of policy.alsoAllow ?? []) names.add(name);
    for (const name of policy.sandbox?.tools?.allow ?? []) names.add(name);
  }
  return names;
}

function deferredRolePolicyNames(): Set<string> {
  const names = new Set<string>();
  for (const group of ROLE_GROUPS) {
    const policy = resolveTools(group);
    for (const name of policy.allow ?? []) names.add(name);
    for (const name of policy.alsoAllow ?? []) names.add(name);
  }
  return names;
}

function expectExceptionsRemainRelevant(
  exceptions: Readonly<Record<string, string>>,
  present: ReadonlySet<string>,
  reachable: ReadonlySet<string>,
): void {
  const stale = Object.keys(exceptions).filter((name) => !present.has(name) || reachable.has(name));
  expect(stale, "remove exceptions which are no longer present and unreachable").toEqual([]);
}

describe("agent tool reachability inventory", () => {
  const registeredPluginTools = staticRegisteredPluginToolNames();
  const reachableByAnyRole = expandedRolePolicyNames();

  it("keeps every non-dynamic plugin registration source in the static inventory", () => {
    expect(registrationSourceFiles()).toEqual(
      [...STATIC_REGISTRATION_FILES, ...DYNAMIC_REGISTRATION_FILES].sort(),
    );
  });

  it("keeps every statically registered plugin tool role-reachable or explicitly excepted", () => {
    expectExceptionsRemainRelevant(
      REGISTERED_NON_AGENT_EXCEPTIONS,
      registeredPluginTools,
      reachableByAnyRole,
    );
    const unreachable = [...registeredPluginTools]
      .filter(
        (name) =>
          !reachableByAnyRole.has(name) && !Object.hasOwn(REGISTERED_NON_AGENT_EXCEPTIONS, name),
      )
      .sort();
    expect(unreachable).toEqual([]);
  });

  it("registers the team tools in the core install, where a role reaches them", () => {
    // private-repo/1p/plans/teams/PLAN.md, "Tools": team_list and team_admin
    // are core factories (agents/tools/teams/), so they are deferred tools the
    // role policies name, not native mirror rows.
    for (const name of ["team_list", "team_admin"]) {
      expect(registeredPluginTools.has(name), name).toBe(true);
      expect(reachableByAnyRole.has(name), name).toBe(true);
    }
  });

  it("does not advertise a toolset member which every intended role will clamp", () => {
    const advertised = new Set(listToolsets().flatMap((toolset) => toolset.tools));
    expectExceptionsRemainRelevant(TOOLSET_REACHABILITY_EXCEPTIONS, advertised, reachableByAnyRole);
    const unreachable = [...advertised]
      .filter(
        (name) =>
          !reachableByAnyRole.has(name) && !Object.hasOwn(TOOLSET_REACHABILITY_EXCEPTIONS, name),
      )
      .sort();
    expect(unreachable).toEqual([]);
  });

  it("keeps every required-runtime floor name a registered plugin tool", () => {
    // The floor (tools_load, teammate, operator_notify, and teammate_send for
    // the agent that holds it in teammate's place) is a promise that no
    // policy can remove these. A promise about a name nothing registers is
    // worthless and invisible: the runtime would protect it, the plugin would
    // keep it visible, and the model would find nothing to call. Renaming any
    // of them without updating both layers fails here, not in a chat.
    // teammate and teammate_send are gateway-native (registered with source
    // "player-one"), the other two are plugin tools; both kinds are real, a name in neither is not.
    const nativeNames = new Set(
      listTools()
        .filter((tool) => tool.source === "player-one")
        .map((tool) => tool.name),
    );
    for (const name of [TOOLS_LOAD_NAME, TEAMMATE_TOOL_NAME, TEAMMATE_SEND_TOOL_NAME, OPERATOR_NOTIFY_TOOL_NAME]) {
      expect(
        registeredPluginTools.has(name) || nativeNames.has(name),
        `${name} is promised by the floor but registered nowhere`,
      ).toBe(true);
    }
  });

  it("keeps deferred native policy names in manual discovery unless conditional or compatible", () => {
    const deferredPolicy = deferredRolePolicyNames();
    const manualNativeNames = new Set(
      listTools()
        .filter((tool) => tool.source === "player-one")
        .map((tool) => tool.name),
    );
    const nativePolicyNames = new Set(
      [...deferredPolicy].filter((name) => !registeredPluginTools.has(name)),
    );
    expectExceptionsRemainRelevant(
      NATIVE_DISCOVERY_EXCEPTIONS,
      nativePolicyNames,
      manualNativeNames,
    );
    const undiscoverable = [...nativePolicyNames]
      .filter(
        (name) => !manualNativeNames.has(name) && !Object.hasOwn(NATIVE_DISCOVERY_EXCEPTIONS, name),
      )
      .sort();
    expect(undiscoverable).toEqual([]);
  });
});
