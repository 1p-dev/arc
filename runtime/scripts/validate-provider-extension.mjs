#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { readPluginSdkEntrypointNames } from "./lib/plugin-sdk-entries.mjs";

const MAX_DEPTH = 6;
const MAX_ENTRIES = 2000;
const EXTENSION_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const SEMVER_VERSION_RE = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const UNRELEASED_GATEWAY_VERSION_RE = /^v?0\.0\.0(?:[-+].*)?$/;
const PLUGIN_SDK_PREFIX = "player-one/plugin-sdk/";
const FORBIDDEN_SDK_SUBPATHS = new Set(["vault"]);
const RETIRED_PROMPT_FILE = "prompt.md";
const CODE_FILE_RE = /\.(mjs|cjs|js)$/i;
const SOURCE_TS_ENTRY_RE = /\.(ts|tsx|mts|cts)$/i;

const NODE_BUILTINS = new Set(
  builtinModules.flatMap((name) => (name.startsWith("node:") ? [name, name.slice(5)] : [name, `node:${name}`])),
);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RUNTIME_ROOT = path.resolve(SCRIPT_DIR, "..");
const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function parseComparableSemver(version) {
  if (typeof version !== "string") {
    return null;
  }
  const match = SEMVER_VERSION_RE.exec(version.trim());
  if (!match) {
    return null;
  }
  const [, major, minor, patch, prereleaseRaw] = match;
  return {
    major: Number.parseInt(major, 10),
    minor: Number.parseInt(minor, 10),
    patch: Number.parseInt(patch, 10),
    prerelease: prereleaseRaw ? prereleaseRaw.split(".").filter(Boolean) : null,
  };
}

function comparePrerelease(a, b) {
  if (!a?.length && !b?.length) {
    return 0;
  }
  if (!a?.length) {
    return 1;
  }
  if (!b?.length) {
    return -1;
  }
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i += 1) {
    const ai = a[i];
    const bi = b[i];
    if (ai == null && bi == null) {
      return 0;
    }
    if (ai == null) {
      return -1;
    }
    if (bi == null) {
      return 1;
    }
    const aNum = /^[0-9]+$/.test(ai) ? Number.parseInt(ai, 10) : null;
    const bNum = /^[0-9]+$/.test(bi) ? Number.parseInt(bi, 10) : null;
    if (aNum != null && bNum != null) {
      if (aNum !== bNum) {
        return aNum < bNum ? -1 : 1;
      }
      continue;
    }
    if (aNum != null) {
      return -1;
    }
    if (bNum != null) {
      return 1;
    }
    if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

function compareSemver(left, right) {
  const a = parseComparableSemver(left);
  const b = parseComparableSemver(right);
  if (!a || !b) {
    return null;
  }
  if (a.major !== b.major) {
    return a.major < b.major ? -1 : 1;
  }
  if (a.minor !== b.minor) {
    return a.minor < b.minor ? -1 : 1;
  }
  if (a.patch !== b.patch) {
    return a.patch < b.patch ? -1 : 1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

function upperBoundForCaret(version) {
  const parsed = parseComparableSemver(version);
  if (!parsed) {
    return null;
  }
  if (parsed.major > 0) {
    return `${parsed.major + 1}.0.0`;
  }
  if (parsed.minor > 0) {
    return `0.${parsed.minor + 1}.0`;
  }
  return `0.0.${parsed.patch + 1}`;
}

function isSemverVersion(version) {
  return parseComparableSemver(version) !== null;
}

function isSemverRange(range) {
  if (typeof range !== "string") {
    return false;
  }
  const comparators = range.trim().split(/\s+/).filter(Boolean);
  return (
    comparators.length > 0 &&
    comparators.every((token) => {
      const match = /^(\^|>=|<=|>|<|=)?\s*(.+)$/.exec(token.trim());
      return match !== null && isSemverVersion(match[2] ?? "");
    })
  );
}

function satisfiesComparator(version, token) {
  const trimmed = token.trim();
  if (!trimmed) {
    return true;
  }
  if (trimmed.startsWith("^")) {
    const base = trimmed.slice(1).trim();
    const upperBound = upperBoundForCaret(base);
    const lowerCmp = compareSemver(version, base);
    const upperCmp = upperBound ? compareSemver(version, upperBound) : null;
    return lowerCmp != null && upperCmp != null && lowerCmp >= 0 && upperCmp < 0;
  }
  const match = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(trimmed);
  if (!match) {
    return false;
  }
  const operator = match[1] ?? "=";
  const target = match[2]?.trim();
  if (!target) {
    return false;
  }
  const cmp = compareSemver(version, target);
  if (cmp == null) {
    return false;
  }
  switch (operator) {
    case ">=":
      return cmp >= 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case "<":
      return cmp < 0;
    case "=":
    default:
      return cmp === 0;
  }
}

function satisfiesSemverRange(version, range) {
  const comparators = range.trim().split(/\s+/).filter(Boolean);
  if (comparators.length === 0) {
    return false;
  }
  return comparators.every((token) => satisfiesComparator(version, token));
}

function loadAllowedSdkSubpaths() {
  try {
    const entries = readPluginSdkEntrypointNames();
    return new Set(entries.filter((entry) => entry !== "index" && !FORBIDDEN_SDK_SUBPATHS.has(entry)));
  } catch {
    return null;
  }
}

function isPathInside(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function unscopedPackageName(name) {
  const trimmed = name.trim();
  const slashIdx = trimmed.lastIndexOf("/");
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
}

function checkModeAndOwnership(stat, relPath, kind, strictRoot, errors) {
  if (process.platform === "win32") {
    return;
  }
  if (strictRoot && (stat.uid !== 0 || stat.gid !== 0)) {
    errors.push(`${relPath}: owned by ${stat.uid}:${stat.gid}, expected root 0:0 (--strict-root)`);
  }
  const perms = stat.mode & 0o7777;
  if ((perms & 0o7000) !== 0) {
    errors.push(`${relPath}: mode 0${perms.toString(8)} has forbidden special bits (setuid/setgid/sticky)`);
  } else if ((perms & 0o022) !== 0) {
    errors.push(`${relPath}: mode 0${perms.toString(8)} is writable by group or others`);
  } else if (kind === "dir" && perms !== 0o755) {
    errors.push(`${relPath}: directory mode is 0${perms.toString(8)}, expected 0755`);
  } else if (kind === "file" && perms !== 0o644) {
    errors.push(`${relPath}: file mode is 0${perms.toString(8)}, expected 0644`);
  }
}

function walkPackageTree(rootDir, strictRoot, errors) {
  const files = [];
  let seen = 0;

  let rootStat;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (err) {
    errors.push(`package directory unreadable: ${err instanceof Error ? err.message : String(err)}`);
    return { files, entryCount: 0, maxDepth: 0 };
  }
  if (rootStat.isSymbolicLink()) {
    errors.push(".: package root is a symlink");
    return { files, entryCount: 0, maxDepth: 0 };
  }
  if (!rootStat.isDirectory()) {
    errors.push(".: package root is not a plain directory");
    return { files, entryCount: 0, maxDepth: 0 };
  }
  checkModeAndOwnership(rootStat, ".", "dir", strictRoot, errors);

  let maxDepth = 0;
  const walk = (dir, depth) => {
    let names;
    try {
      names = fs.readdirSync(dir).toSorted(compareStrings);
    } catch (err) {
      errors.push(
        `${path.relative(rootDir, dir) || "."}: unreadable (${err instanceof Error ? err.message : String(err)})`,
      );
      return;
    }
    for (const name of names) {
      seen += 1;
      if (seen > MAX_ENTRIES) {
        errors.push(`package exceeds maximum entry count (${MAX_ENTRIES})`);
        return;
      }
      const full = path.join(dir, name);
      const rel = path.relative(rootDir, full).split(path.sep).join("/");
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        errors.push(`${rel}: symlink is forbidden in operator extension packages`);
        continue;
      }
      if (stat.isDirectory()) {
        const nextDepth = depth + 1;
        if (nextDepth > maxDepth) {
          maxDepth = nextDepth;
        }
        if (nextDepth > MAX_DEPTH) {
          errors.push(`${rel}: directory nested deeper than max depth ${MAX_DEPTH}`);
          continue;
        }
        checkModeAndOwnership(stat, rel, "dir", strictRoot, errors);
        walk(full, nextDepth);
        continue;
      }
      if (!stat.isFile()) {
        errors.push(`${rel}: not a regular file`);
        continue;
      }
      if (stat.nlink > 1) {
        errors.push(`${rel}: hard-linked file (nlink=${stat.nlink}) is forbidden`);
      }
      checkModeAndOwnership(stat, rel, "file", strictRoot, errors);
      files.push(rel);
    }
  };

  walk(rootDir, 0);
  return { files, entryCount: seen, maxDepth };
}

function scanCodeImports(rootDir, codeFiles, allFilesSet, allowedSdkSubpaths, errors) {
  const externalImports = new Set();
  const importedBindingsBySpecifier = new Map();

  const recordBinding = (specifier, name) => {
    let set = importedBindingsBySpecifier.get(specifier);
    if (!set) {
      set = new Set();
      importedBindingsBySpecifier.set(specifier, set);
    }
    if (name) {
      set.add(name);
    }
  };

  for (const rel of codeFiles) {
    const full = path.join(rootDir, rel);
    const source = fs.readFileSync(full, "utf8");
    const sourceFile = ts.createSourceFile(full, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

    const checkSpecifier = (kind, node, specifier) => {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      const loc = `${rel}:${line}`;

      if (specifier === "player-one/plugin-sdk") {
        errors.push(
          `${loc}: [${kind}] monolithic "player-one/plugin-sdk" root import is forbidden; use a specific subpath`,
        );
        return;
      }
      if (specifier.startsWith(PLUGIN_SDK_PREFIX)) {
        const subpath = specifier.slice(PLUGIN_SDK_PREFIX.length);
        if (FORBIDDEN_SDK_SUBPATHS.has(subpath)) {
          errors.push(`${loc}: [${kind}] "${specifier}" is forbidden in provider extensions (vault graph budget)`);
          return;
        }
        if (subpath.includes("..") || subpath.includes("/") || subpath.includes("plugin-sdk-internal")) {
          errors.push(`${loc}: [${kind}] invalid plugin-sdk subpath "${specifier}"`);
          return;
        }
        if (allowedSdkSubpaths && !allowedSdkSubpaths.has(subpath)) {
          errors.push(`${loc}: [${kind}] unexported or unknown plugin-sdk subpath "${specifier}"`);
          return;
        }
        externalImports.add(specifier);
        return;
      }
      if (specifier.startsWith("node:")) {
        if (!NODE_BUILTINS.has(specifier)) {
          errors.push(`${loc}: [${kind}] unknown Node builtin "${specifier}"`);
          return;
        }
        externalImports.add(specifier);
        return;
      }
      if (specifier.startsWith(".")) {
        const resolved = path.resolve(path.dirname(full), specifier);
        if (!isPathInside(rootDir, resolved)) {
          errors.push(`${loc}: [${kind}] relative import "${specifier}" escapes extension package root`);
          return;
        }
        const targetRel = path.relative(rootDir, resolved).split(path.sep).join("/");
        if (!allFilesSet.has(targetRel)) {
          errors.push(`${loc}: [${kind}] relative import "${specifier}" targets missing file "${targetRel}"`);
        }
        return;
      }
      if (specifier.includes("plugin-sdk-internal")) {
        errors.push(`${loc}: [${kind}] forbidden plugin-sdk-internal import "${specifier}"`);
        return;
      }
      if (specifier.startsWith("src/") || specifier.includes("/src/") || specifier.startsWith("extensions/")) {
        errors.push(`${loc}: [${kind}] forbidden core/extension import "${specifier}"`);
        return;
      }
      if (NODE_BUILTINS.has(specifier)) {
        errors.push(`${loc}: [${kind}] bare Node builtin "${specifier}" must use "node:${specifier}"`);
        return;
      }
      errors.push(
        `${loc}: [${kind}] disallowed bare import "${specifier}" (only "player-one/plugin-sdk/<subpath>" and "node:*" are allowed)`,
      );
    };

    const visit = (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        checkSpecifier("import", node.moduleSpecifier, spec);
        if (spec.startsWith(PLUGIN_SDK_PREFIX)) {
          const clause = node.importClause;
          if (clause?.name) {
            recordBinding(spec, "default");
          }
          if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const element of clause.namedBindings.elements) {
              recordBinding(spec, (element.propertyName ?? element.name).text);
            }
          }
          if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
            recordBinding(spec, "*");
          }
        }
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        checkSpecifier("export", node.moduleSpecifier, spec);
        if (spec.startsWith(PLUGIN_SDK_PREFIX) && node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const element of node.exportClause.elements) {
            recordBinding(spec, (element.propertyName ?? element.name).text);
          }
        }
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
          checkSpecifier("dynamic-import", node.arguments[0], node.arguments[0].text);
        } else {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          errors.push(`${rel}:${line}: [dynamic-import] non-literal dynamic import cannot be statically verified`);
        }
      } else if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length >= 1
      ) {
        if (ts.isStringLiteral(node.arguments[0])) {
          checkSpecifier("require", node.arguments[0], node.arguments[0].text);
        } else {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          errors.push(`${rel}:${line}: [require] non-literal require() cannot be statically verified`);
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  const serializedBindings = Object.fromEntries(
    [...importedBindingsBySpecifier.entries()].map(([spec, names]) => [spec, [...names].toSorted(compareStrings)]),
  );
  return {
    externalImports: [...externalImports].toSorted(compareStrings),
    importedBindingsBySpecifier: serializedBindings,
  };
}

function buildRuntimeProbeScript() {
  return `
import fs from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const payload = JSON.parse(process.env.PROVIDER_EXT_PROBE_PAYLOAD || "{}");
const { entryPaths, sdkDistDir, importedBindingsBySpecifier } = payload;
const PLUGIN_SDK_PREFIX = "player-one/plugin-sdk/";
const STUB_PROTOCOL = "sdk-stub:";

let usedRealDist = false;
let usedStub = false;

function buildStubModuleSource(subpath, bindings) {
  const names = Array.from(new Set(bindings || [])).filter((n) => n && n !== "*" && n !== "default");
  const lines = [
    "function makeCallableStub(name) {",
    "  const fn = (..._args) => undefined;",
    "  return new Proxy(fn, {",
    "    get(_target, prop) {",
    "      if (prop === Symbol.toPrimitive) return () => name;",
    "      if (prop === 'then') return undefined;",
    "      return makeCallableStub(name + '.' + String(prop));",
    "    },",
    "  });",
    "}",
    "const KNOWN = {",
    "  definePluginEntry: (entry) => entry,",
    "  emptyPluginConfigSchema: () => ({ safeParse: () => ({ success: true, data: {} }), jsonSchema: { type: 'object', additionalProperties: false, properties: {} } }),",
    "  normalizeProviderId: (id) => String(id ?? '').trim().toLowerCase(),",
    "  createProviderApiKeyAuthMethod: (opts) => ({ id: opts?.methodId ?? 'api-key', label: opts?.label ?? 'API key', kind: 'api_key', run: async () => ({ profiles: [] }) }),",
    "  createSubsystemLogger: () => ({ info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child() { return this; } }),",
    "  GOOGLE_ANTIGRAVITY_PROVIDER: 'google-antigravity',",
    "  CLAUDE_CLI_PROFILE_ID: 'anthropic:claude-cli',",
    "  curatedImageModelIdsForProvider: () => [],",
    "  curatedRowsForProvider: () => [],",
    "  recommendedModelForProvider: () => undefined,",
    "  SIGN_IN_CLIENT_VERSION: /^([0-9]+)\\.([0-9]+)\\.([0-9]+)$/,",
    "};",
    "const resolveExport = (name) => (Object.prototype.hasOwnProperty.call(KNOWN, name) ? KNOWN[name] : makeCallableStub(name));",
  ];
  const VALID_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  for (const name of names) {
    if (!VALID_IDENT.test(name)) {
      continue;
    }
    lines.push("export const " + name + " = resolveExport(" + JSON.stringify(name) + ");");
  }
  lines.push("export default new Proxy({}, { get(_t, prop) { return resolveExport(String(prop)); } });");
  return lines.join("\\n");
}

if (typeof nodeModule.registerHooks === "function") {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!specifier.startsWith(PLUGIN_SDK_PREFIX)) {
        return nextResolve(specifier, context);
      }
      const subpath = specifier.slice(PLUGIN_SDK_PREFIX.length);
      if (sdkDistDir) {
        const candidate = path.join(sdkDistDir, subpath + ".js");
        if (fs.existsSync(candidate)) {
          usedRealDist = true;
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      usedStub = true;
      return { url: STUB_PROTOCOL + subpath, shortCircuit: true };
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(STUB_PROTOCOL)) {
        return nextLoad(url, context);
      }
      const subpath = url.slice(STUB_PROTOCOL.length);
      const spec = PLUGIN_SDK_PREFIX + subpath;
      const bindings = importedBindingsBySpecifier?.[spec] ?? [];
      return {
        format: "module",
        source: buildStubModuleSource(subpath, bindings),
        shortCircuit: true,
      };
    },
  });
}

const nativeRequire = nodeModule.createRequire(import.meta.url);
const captured = {
  pluginIds: [],
  providers: [],
  providerReplaces: [],
  providerAttachments: [],
  runtimeMode: "unknown",
};

const api = {
  id: "",
  name: "",
  source: "",
  config: {},
  pluginConfig: {},
  runtime: {},
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  registerProvider(provider, opts) {
    const cliProjectionList = provider?.cliProjection
      ? (Array.isArray(provider.cliProjection) ? provider.cliProjection : [provider.cliProjection])
          .map((e) => String(e?.harness ?? "").trim().toLowerCase())
          .filter(Boolean)
      : [];
    const signIn = {
      ...(provider?.webOAuth ? { webOAuth: true } : {}),
      ...(provider?.deviceSignIn ? { deviceSignIn: true } : {}),
      ...(typeof provider?.fetchAccountIdentity === "function" ? { accountIdentity: true } : {}),
      ...(typeof provider?.refreshOAuth === "function" ? { refreshOAuth: true } : {}),
      ...(provider?.harnessSignIn?.harness ? { harnessSignIn: provider.harnessSignIn.harness } : {}),
      ...(cliProjectionList.length > 0 ? { cliProjection: cliProjectionList } : {}),
    };
    const agentUse = provider?.agentUseSwitch ?? provider?.harnessSignIn?.agentUseSwitch;
    const summary = {
      id: provider?.id,
      label: provider?.label,
      methods: (provider?.auth ?? []).map((m) => ({ id: m?.id, kind: m?.kind })),
      usage: provider?.usage,
      hasUsageSnapshot: typeof provider?.fetchUsageSnapshot === "function",
      hasMessagesForward: provider?.messagesForward !== undefined,
      hasResponsesForward: provider?.responsesForward !== undefined,
      hasMissingAuthMessage: typeof provider?.buildMissingAuthMessage === "function",
      hasConnectChecks:
        typeof provider?.validateConnectionWrite === "function" ||
        typeof provider?.validateCredential === "function",
      ...(Object.keys(signIn).length > 0 ? { signIn } : {}),
      ...(agentUse ? { agentUse } : {}),
    };
    if (opts?.replace === true) {
      captured.providerReplaces.push(summary);
    } else {
      captured.providers.push(summary);
    }
  },
  registerProviderAttachment(attachment) {
    const cliProjectionList = attachment?.cliProjection
      ? (Array.isArray(attachment.cliProjection) ? attachment.cliProjection : [attachment.cliProjection])
          .map((e) => String(e?.harness ?? "").trim().toLowerCase())
          .filter(Boolean)
      : [];
    const signIn = {
      ...(attachment?.webOAuth ? { webOAuth: true } : {}),
      ...(attachment?.deviceSignIn ? { deviceSignIn: true } : {}),
      ...(typeof attachment?.fetchAccountIdentity === "function" ? { accountIdentity: true } : {}),
      ...(typeof attachment?.refreshOAuth === "function" ? { refreshOAuth: true } : {}),
      ...(cliProjectionList.length > 0 ? { cliProjection: cliProjectionList } : {}),
    };
    captured.providerAttachments.push({
      providerId: attachment?.providerId,
      methods: (attachment?.auth ?? []).map((m) => ({ id: m?.id, kind: m?.kind })),
      usage: attachment?.usage,
      hasUsageSnapshot: typeof attachment?.fetchUsageSnapshot === "function",
      hasMessagesForward: attachment?.messagesForward !== undefined,
      hasResponsesForward: attachment?.responsesForward !== undefined,
      hasMissingAuthMessage: typeof attachment?.buildMissingAuthMessage === "function",
      hasConnectChecks:
        typeof attachment?.validateConnectionWrite === "function" ||
        typeof attachment?.validateCredential === "function",
      ...(Object.keys(signIn).length > 0 ? { signIn } : {}),
      ...(attachment?.agentUseSwitch ? { agentUse: attachment.agentUseSwitch } : {}),
    });
  },
  registerSpeechProvider() {},
  registerMediaUnderstandingProvider() {},
  registerImageGenerationProvider() {},
  registerWebSearchProvider() {},
  registerTool() {},
  registerHook() {},
  registerHttpRoute() {},
  registerChannel() {},
  registerGatewayMethod() {},
  registerCli() {},
  registerService() {},
  registerCommand() {},
  registerContextEngine() {},
  registerMemoryPromptSection() {},
  resolvePath: (input) => input,
  on() {},
};

for (const entryPath of entryPaths) {
  const mod = nativeRequire(entryPath);
  const plugin = mod?.default ?? mod;
  if (plugin && typeof plugin === "object" && typeof plugin.id === "string") {
    captured.pluginIds.push(plugin.id);
  }
  const register = typeof plugin === "function" ? plugin : plugin?.register;
  if (typeof register !== "function") {
    throw new Error("Extension entry " + entryPath + " does not export a plugin with register()");
  }
  const maybePromise = register(api);
  if (maybePromise && typeof maybePromise.then === "function") {
    throw new Error("Extension register() returned a Promise; provider extension registration must be synchronous");
  }
}

captured.runtimeMode = usedRealDist && !usedStub ? "dist-sdk" : usedStub ? "sdk-stub" : "no-sdk-imports";
process.stdout.write(JSON.stringify({ ok: true, captured }) + "\\n");
`;
}

function deepEqualJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function normalizeMethodList(methods) {
  return [...new Set((methods ?? []).map((m) => `${m.id}:${m.kind ?? "(no kind)"}`))].toSorted(compareStrings);
}

function checkRuntimeParity(manifest, entryPaths, sdkDistDir, importedBindingsBySpecifier, errors) {
  const probe = spawnSync(process.execPath, ["--input-type=module", "-e", buildRuntimeProbeScript()], {
    encoding: "utf8",
    env: {
      ...process.env,
      PROVIDER_EXT_PROBE_PAYLOAD: JSON.stringify({
        entryPaths,
        sdkDistDir,
        importedBindingsBySpecifier,
      }),
    },
    timeout: 15_000,
  });

  if (probe.status !== 0) {
    const detail = (probe.stderr || probe.stdout || `exit code ${probe.status}`).trim();
    errors.push(`runtime load/registration failed: ${detail}`);
    return null;
  }

  let parsed;
  try {
    const lastLine = probe.stdout.trim().split("\n").at(-1) ?? "";
    parsed = JSON.parse(lastLine);
  } catch (err) {
    errors.push(`failed to parse runtime probe output: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }

  const captured = parsed.captured;
  if (!captured.pluginIds.includes(manifest.id)) {
    errors.push(
      `runtime plugin id mismatch: manifest declares "${manifest.id}", entry exported ${JSON.stringify(captured.pluginIds)}`,
    );
  }

  const allRegisteredProviders = [...captured.providers, ...captured.providerReplaces];
  const manifestProviders = Array.isArray(manifest.providers) ? [...manifest.providers].toSorted(compareStrings) : [];
  // registry.ts requires `registerProvider(provider, { replace: true })` to declare
  // its provider ID in both `manifest.providers` and `manifest.providerReplaces`.
  const runtimeProviders = allRegisteredProviders.map((p) => p.id).toSorted(compareStrings);
  if (!deepEqualJson(manifestProviders, runtimeProviders)) {
    errors.push(
      `providers parity mismatch: manifest=${JSON.stringify(manifestProviders)} vs runtime=${JSON.stringify(runtimeProviders)}`,
    );
  }

  const manifestReplaces = Array.isArray(manifest.providerReplaces)
    ? [...manifest.providerReplaces].toSorted(compareStrings)
    : [];
  const runtimeReplaces = captured.providerReplaces.map((p) => p.id).toSorted(compareStrings);
  if (!deepEqualJson(manifestReplaces, runtimeReplaces)) {
    errors.push(
      `providerReplaces parity mismatch: manifest=${JSON.stringify(manifestReplaces)} vs runtime=${JSON.stringify(runtimeReplaces)}`,
    );
  }

  const manifestAttachments = Array.isArray(manifest.providerAttachments)
    ? [...manifest.providerAttachments].toSorted(compareStrings)
    : [];
  const runtimeAttachments = captured.providerAttachments.map((a) => a.providerId).toSorted(compareStrings);
  if (!deepEqualJson(manifestAttachments, runtimeAttachments)) {
    errors.push(
      `providerAttachments parity mismatch: manifest=${JSON.stringify(manifestAttachments)} vs runtime=${JSON.stringify(runtimeAttachments)}`,
    );
  }

  const allTargets = [
    ...allRegisteredProviders.map((p) => ({ targetId: p.id, isAttachment: false, entry: p })),
    ...captured.providerAttachments.map((a) => ({ targetId: a.providerId, isAttachment: true, entry: a })),
  ];
  const registeredProviderIds = new Set(allRegisteredProviders.map((p) => p.id));
  const allTargetIds = new Set(allTargets.map((t) => t.targetId));

  // Forward / capability boolean flags
  const runtimeMessagesForward = allTargets.some((t) => t.entry.hasMessagesForward);
  if ((manifest.providerMessagesForward === true) !== runtimeMessagesForward) {
    errors.push(
      `providerMessagesForward parity mismatch: manifest=${Boolean(manifest.providerMessagesForward)} vs runtime=${runtimeMessagesForward}`,
    );
  }
  const runtimeResponsesForward = allTargets.some((t) => t.entry.hasResponsesForward);
  if ((manifest.providerResponsesForward === true) !== runtimeResponsesForward) {
    errors.push(
      `providerResponsesForward parity mismatch: manifest=${Boolean(manifest.providerResponsesForward)} vs runtime=${runtimeResponsesForward}`,
    );
  }
  const runtimeMissingAuthMessage = allTargets.some((t) => t.entry.hasMissingAuthMessage);
  if ((manifest.providerMissingAuthMessage === true) !== runtimeMissingAuthMessage) {
    errors.push(
      `providerMissingAuthMessage parity mismatch: manifest=${Boolean(manifest.providerMissingAuthMessage)} vs runtime=${runtimeMissingAuthMessage}`,
    );
  }
  const runtimeConnectChecks = allTargets.some((t) => t.entry.hasConnectChecks);
  if ((manifest.providerConnectChecks === true) !== runtimeConnectChecks) {
    errors.push(
      `providerConnectChecks parity mismatch: manifest=${Boolean(manifest.providerConnectChecks)} vs runtime=${runtimeConnectChecks}`,
    );
  }

  // Labels for standalone / replaced providers
  const manifestLabels = manifest.providerLabels ?? {};
  for (const provider of allRegisteredProviders) {
    if (manifestLabels[provider.id] !== provider.label) {
      errors.push(
        `providerLabels["${provider.id}"] parity mismatch: manifest=${JSON.stringify(manifestLabels[provider.id])} vs runtime=${JSON.stringify(provider.label)}`,
      );
    }
  }
  for (const labelKey of Object.keys(manifestLabels)) {
    if (!registeredProviderIds.has(labelKey)) {
      errors.push(`providerLabels["${labelKey}"] declared in manifest for undeclared provider`);
    }
  }

  // Auth choices, usage, signIn, agentUse per target
  const choices = Array.isArray(manifest.providerAuthChoices) ? manifest.providerAuthChoices : [];
  const manifestUsage = manifest.providerUsage ?? {};
  const manifestSignIn = manifest.providerSignIn ?? {};
  const manifestAgentUse = manifest.providerAgentUse ?? {};

  for (const choice of choices) {
    if (choice && typeof choice.provider === "string" && !allTargetIds.has(choice.provider)) {
      errors.push(`providerAuthChoices references undeclared provider "${choice.provider}"`);
    }
  }
  for (const key of Object.keys(manifestUsage)) {
    if (!allTargetIds.has(key)) {
      errors.push(`providerUsage["${key}"] declared in manifest for undeclared provider`);
    }
  }
  for (const key of Object.keys(manifestSignIn)) {
    if (!allTargetIds.has(key)) {
      errors.push(`providerSignIn["${key}"] declared in manifest for undeclared provider`);
    }
  }
  for (const key of Object.keys(manifestAgentUse)) {
    if (!allTargetIds.has(key)) {
      errors.push(`providerAgentUse["${key}"] declared in manifest for undeclared provider`);
    }
  }

  for (const { targetId, entry } of allTargets) {
    const runtimeMethods = normalizeMethodList(entry.methods);
    const targetChoices = choices.filter((c) => c && c.provider === targetId);
    const usesCanonicalMethods = targetChoices.every((c) => typeof c.method === "string");
    if (usesCanonicalMethods) {
      const manifestMethods = [...new Set(targetChoices.map((c) => `${c.method}:${c.kind ?? "(no kind)"}`))].toSorted(
        compareStrings,
      );
      if (!deepEqualJson(manifestMethods, runtimeMethods)) {
        errors.push(
          `providerAuthChoices parity mismatch for "${targetId}": manifest=${JSON.stringify(manifestMethods)} vs runtime=${JSON.stringify(runtimeMethods)}`,
        );
      }
    } else {
      const manifestKinds = [...new Set(targetChoices.map((c) => c.authKind ?? c.kind).filter(Boolean))].toSorted(
        compareStrings,
      );
      const runtimeKinds = [...new Set((entry.methods ?? []).map((m) => m.kind).filter(Boolean))].toSorted(
        compareStrings,
      );
      if (!deepEqualJson(manifestKinds, runtimeKinds)) {
        errors.push(
          `providerAuthChoices kinds parity mismatch for "${targetId}": manifest=${JSON.stringify(manifestKinds)} vs runtime=${JSON.stringify(runtimeKinds)}`,
        );
      }
    }

    if (entry.hasUsageSnapshot || entry.usage) {
      if (!deepEqualJson(manifestUsage[targetId], entry.usage)) {
        errors.push(
          `providerUsage["${targetId}"] parity mismatch: manifest=${JSON.stringify(manifestUsage[targetId])} vs runtime=${JSON.stringify(entry.usage)}`,
        );
      }
    } else if (manifestUsage[targetId] !== undefined) {
      errors.push(`providerUsage["${targetId}"] declared in manifest but not registered at runtime`);
    }

    if (entry.signIn) {
      if (!deepEqualJson(manifestSignIn[targetId], entry.signIn)) {
        errors.push(
          `providerSignIn["${targetId}"] parity mismatch: manifest=${JSON.stringify(manifestSignIn[targetId])} vs runtime=${JSON.stringify(entry.signIn)}`,
        );
      }
    } else if (manifestSignIn[targetId] !== undefined) {
      errors.push(`providerSignIn["${targetId}"] declared in manifest but not registered at runtime`);
    }

    if (entry.agentUse) {
      if (!deepEqualJson(manifestAgentUse[targetId], entry.agentUse)) {
        errors.push(
          `providerAgentUse["${targetId}"] parity mismatch: manifest=${JSON.stringify(manifestAgentUse[targetId])} vs runtime=${JSON.stringify(entry.agentUse)}`,
        );
      }
    } else if (manifestAgentUse[targetId] !== undefined) {
      errors.push(`providerAgentUse["${targetId}"] declared in manifest but not registered at runtime`);
    }
  }

  return captured;
}

/**
 * Validate a pre-built standalone provider extension directory against the
 * operator-extension trust, manifest, package.json, static import allowlist,
 * and manifest-vs-runtime parity contracts.
 */
export function validateProviderExtension(options) {
  if (!options?.pkgDir) {
    throw new Error("validateProviderExtension requires pkgDir");
  }
  const pkgDir = path.resolve(options.pkgDir);
  const strictRoot = Boolean(options.strictRoot);
  const gatewayVersion = typeof options.gatewayVersion === "string" ? options.gatewayVersion.trim() : null;
  const skipRuntime = Boolean(options.skipRuntime);
  const defaultDistDir = path.join(DEFAULT_RUNTIME_ROOT, "dist", "plugin-sdk");
  const sdkDistDir =
    options.sdkDistDir !== undefined ? options.sdkDistDir : fs.existsSync(defaultDistDir) ? defaultDistDir : null;

  const errors = [];
  const warnings = [];

  // 1. Filesystem trust walk
  const tree = walkPackageTree(pkgDir, strictRoot, errors);
  const filesSet = new Set(tree.files);

  if (filesSet.has(RETIRED_PROMPT_FILE)) {
    errors.push(`${RETIRED_PROMPT_FILE}: retired prompt file is forbidden in operator extensions`);
  }

  // 2. Manifest checks
  let manifest = null;
  if (!filesSet.has("1p.plugin.json")) {
    errors.push("missing required 1p.plugin.json manifest");
  } else {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(pkgDir, "1p.plugin.json"), "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        errors.push("1p.plugin.json must be a JSON object");
      } else {
        manifest = raw;
      }
    } catch (err) {
      errors.push(`1p.plugin.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let manifestId = null;
  if (manifest) {
    manifestId = typeof manifest.id === "string" ? manifest.id.trim() : "";
    if (!manifestId || !EXTENSION_ID_RE.test(manifestId)) {
      errors.push(
        `1p.plugin.json id must be lowercase letters, digits and inner hyphens (1-64); got ${JSON.stringify(manifest.id)}`,
      );
    }
    if (typeof manifest.version !== "string" || !isSemverVersion(manifest.version)) {
      errors.push(`1p.plugin.json version must be a strict semver version; got ${JSON.stringify(manifest.version)}`);
    }
    if (typeof manifest.gateway !== "string" || !isSemverRange(manifest.gateway)) {
      errors.push(`1p.plugin.json gateway must be a valid semver range; got ${JSON.stringify(manifest.gateway)}`);
    } else if (
      gatewayVersion &&
      !UNRELEASED_GATEWAY_VERSION_RE.test(gatewayVersion) &&
      !satisfiesSemverRange(gatewayVersion, manifest.gateway)
    ) {
      errors.push(
        `1p.plugin.json gateway range "${manifest.gateway}" does not match gateway version "${gatewayVersion}"`,
      );
    }
    if (!manifest.configSchema || typeof manifest.configSchema !== "object" || Array.isArray(manifest.configSchema)) {
      errors.push("1p.plugin.json configSchema must be a JSON object");
    }

    const providers = Array.isArray(manifest.providers) ? manifest.providers : [];
    const attachments = Array.isArray(manifest.providerAttachments) ? manifest.providerAttachments : [];
    const replaces = Array.isArray(manifest.providerReplaces) ? manifest.providerReplaces : [];
    if (providers.length === 0 && attachments.length === 0 && replaces.length === 0) {
      errors.push(
        "1p.plugin.json must declare at least one target in providers, providerAttachments, or providerReplaces",
      );
    }
    const targetSets = {
      providers: new Set(),
      providerAttachments: new Set(),
      providerReplaces: new Set(),
    };
    for (const [field, list] of [
      ["providers", providers],
      ["providerAttachments", attachments],
      ["providerReplaces", replaces],
    ]) {
      const seen = targetSets[field];
      for (const item of list) {
        if (typeof item !== "string" || item.trim().length === 0) {
          errors.push(`1p.plugin.json ${field} contains invalid provider id: ${JSON.stringify(item)}`);
          continue;
        }
        if (seen.has(item)) {
          errors.push(`1p.plugin.json ${field} declares provider "${item}" more than once`);
          continue;
        }
        seen.add(item);
      }
    }
    for (const id of targetSets.providerReplaces) {
      if (!targetSets.providers.has(id)) {
        errors.push(`1p.plugin.json providerReplaces "${String(id)}" must also be listed in providers`);
      }
    }
    for (const id of targetSets.providerAttachments) {
      if (targetSets.providers.has(id) || targetSets.providerReplaces.has(id)) {
        errors.push(
          `1p.plugin.json declares provider "${String(id)}" in both providerAttachments and providers/providerReplaces`,
        );
      }
    }
  }

  // 3. package.json checks
  let pkgJson = null;
  const entryPaths = [];
  if (!filesSet.has("package.json")) {
    errors.push("missing required package.json");
  } else {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        errors.push("package.json must be a JSON object");
      } else {
        pkgJson = raw;
      }
    } catch (err) {
      errors.push(`package.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (pkgJson) {
    if (typeof pkgJson.name !== "string" || pkgJson.name.trim().length === 0) {
      errors.push("package.json name must be a non-empty string");
    } else if (manifestId) {
      const unscoped = unscopedPackageName(pkgJson.name);
      if (unscoped !== manifestId) {
        errors.push(
          `package.json unscoped name "${unscoped}" (from "${pkgJson.name}") must strictly equal 1p.plugin.json id "${manifestId}"`,
        );
      }
    }
    if (pkgJson.type !== "module") {
      errors.push(`package.json type must be "module" for pre-built ESM bundles; got ${JSON.stringify(pkgJson.type)}`);
    }
    const rawEntries = pkgJson?.["player-one"]?.extensions;
    if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
      errors.push('package.json must declare non-empty "player-one": { "extensions": ["./index.mjs"] }');
    } else {
      for (const entry of rawEntries) {
        if (typeof entry !== "string" || entry.trim().length === 0) {
          errors.push(`package.json player-one.extensions contains invalid entry: ${JSON.stringify(entry)}`);
          continue;
        }
        if (SOURCE_TS_ENTRY_RE.test(entry)) {
          errors.push(
            `package.json entry "${entry}" is TypeScript source; pre-built operator extensions must ship compiled ESM (.mjs)`,
          );
          continue;
        }
        const resolved = path.resolve(pkgDir, entry);
        if (!isPathInside(pkgDir, resolved)) {
          errors.push(`package.json entry "${entry}" escapes extension package root`);
          continue;
        }
        const rel = path.relative(pkgDir, resolved).split(path.sep).join("/");
        if (!filesSet.has(rel)) {
          errors.push(`package.json entry "${entry}" does not exist in package`);
          continue;
        }
        if (!rel.endsWith(".mjs")) {
          warnings.push(`package.json entry "${entry}" does not use .mjs extension`);
        }
        entryPaths.push(resolved);
      }
    }
  }

  // 4. Static import allowlist scan across all JS/MJS/CJS files in package
  const codeFiles = tree.files.filter((rel) => CODE_FILE_RE.test(rel));
  const allowedSdkSubpaths = loadAllowedSdkSubpaths();
  const importScan = scanCodeImports(pkgDir, codeFiles, filesSet, allowedSdkSubpaths, errors);

  // 5. Manifest-vs-runtime registration parity check (native synchronous require, 0 Jiti)
  let runtime = null;
  if (!skipRuntime && manifest && entryPaths.length > 0 && errors.length === 0) {
    runtime = checkRuntimeParity(manifest, entryPaths, sdkDistDir, importScan.importedBindingsBySpecifier, errors);
  }

  return {
    ok: errors.length === 0,
    pkgDir,
    id: manifestId,
    version: typeof manifest?.version === "string" ? manifest.version : null,
    gateway: typeof manifest?.gateway === "string" ? manifest.gateway : null,
    files: tree.files,
    externalImports: importScan.externalImports,
    runtimeMode: runtime?.runtimeMode ?? (skipRuntime ? "skipped" : "not-run"),
    errors,
    warnings,
  };
}

function parseCliArgs(argv) {
  let pkgDir = null;
  let strictRoot = false;
  let gatewayVersion = null;
  let sdkDistDir;
  let skipRuntime = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--strict-root") {
      strictRoot = true;
    } else if (arg === "--skip-runtime") {
      skipRuntime = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--gateway-version") {
      gatewayVersion = argv[++i] ?? null;
    } else if (arg.startsWith("--gateway-version=")) {
      gatewayVersion = arg.slice("--gateway-version=".length);
    } else if (arg === "--sdk-dist") {
      sdkDistDir = argv[++i] ?? null;
    } else if (arg.startsWith("--sdk-dist=")) {
      sdkDistDir = arg.slice("--sdk-dist=".length);
    } else if (arg === "--help" || arg === "-h") {
      return { help: true };
    } else if (!arg.startsWith("-") && !pkgDir) {
      pkgDir = arg;
    } else {
      throw new Error(`Unknown or unexpected argument: ${arg}`);
    }
  }

  if (!pkgDir) {
    throw new Error(
      "Usage: validate-provider-extension.mjs <pkg-dir> [--strict-root] [--gateway-version <semver>] [--sdk-dist <dir>] [--skip-runtime] [--json]",
    );
  }

  return { pkgDir, strictRoot, gatewayVersion, sdkDistDir, skipRuntime, json, help: false };
}

export function main(argv = process.argv.slice(2), io) {
  const streams = io ?? { stdout: process.stdout, stderr: process.stderr };
  try {
    const parsed = parseCliArgs(argv);
    if (parsed.help) {
      streams.stdout.write(
        "Usage: node scripts/validate-provider-extension.mjs <pkg-dir> [--strict-root] [--gateway-version <semver>] [--sdk-dist <dir>] [--skip-runtime] [--json]\n",
      );
      return 0;
    }
    const result = validateProviderExtension(parsed);
    if (parsed.json) {
      streams.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.ok) {
      streams.stdout.write(
        `PASS ${result.id} v${result.version} (${result.gateway}) — ${result.files.length} files, ${result.externalImports.length} external imports, runtime=${result.runtimeMode}\n`,
      );
      for (const warn of result.warnings) {
        streams.stdout.write(`  warn: ${warn}\n`);
      }
    } else {
      streams.stderr.write(`FAIL ${result.id ?? result.pkgDir} (${result.errors.length} error(s)):\n`);
      for (const err of result.errors) {
        streams.stderr.write(`  - ${err}\n`);
      }
    }
    return result.ok ? 0 : 1;
  } catch (err) {
    streams.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const exitCode = main();
  process.exitCode = exitCode;
}
