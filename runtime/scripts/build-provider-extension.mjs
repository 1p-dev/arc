#!/usr/bin/env node

import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { readPluginSdkEntrypointNames } from "./lib/plugin-sdk-entries.mjs";

const EXTENSION_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const SEMVER_VERSION_RE = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const DEFAULT_GATEWAY_RANGE = ">=4.0.51 <5.0.0";
const PLUGIN_SDK_PREFIX = "player-one/plugin-sdk/";
const FORBIDDEN_SDK_SUBPATHS = new Set(["vault"]);

const NODE_BUILTINS = new Set(
  builtinModules.flatMap((name) => (name.startsWith("node:") ? [name, name.slice(5)] : [name, `node:${name}`])),
);

function isSemverVersion(value) {
  return typeof value === "string" && SEMVER_VERSION_RE.test(value.trim());
}

function isSemverRange(value) {
  if (typeof value !== "string") {
    return false;
  }
  const comparators = value.trim().split(/\s+/).filter(Boolean);
  return (
    comparators.length > 0 &&
    comparators.every((token) => {
      const match = /^(\^|>=|<=|>|<|=)?\s*(.+)$/.exec(token.trim());
      return match !== null && isSemverVersion(match[2] ?? "");
    })
  );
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

function isValidPluginSdkSubpath(subpath) {
  return (
    typeof subpath === "string" &&
    subpath.length > 0 &&
    !subpath.includes("..") &&
    !subpath.includes("/") &&
    !subpath.includes("\\") &&
    !subpath.includes("plugin-sdk-internal") &&
    !FORBIDDEN_SDK_SUBPATHS.has(subpath)
  );
}

function readJsonFile(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`Failed to read ${label} (${filePath}): ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected a JSON object");
    }
    return parsed;
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} (${filePath}): ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
}

function resolveSourceEntry(extDir, packageJson) {
  const declared = Array.isArray(packageJson?.["player-one"]?.extensions)
    ? packageJson["player-one"].extensions.filter((entry) => typeof entry === "string" && entry.trim().length > 0)
    : [];
  const rawEntry = declared[0] ?? "./index.ts";
  const resolvedEntry = path.resolve(extDir, rawEntry);
  if (!isPathInside(extDir, resolvedEntry)) {
    throw new Error(`Extension entry "${rawEntry}" escapes extension root "${extDir}"`);
  }
  if (!fs.existsSync(resolvedEntry) || !fs.statSync(resolvedEntry).isFile()) {
    throw new Error(`Extension entry file does not exist: ${resolvedEntry}`);
  }
  return resolvedEntry;
}

/**
 * Build a standalone, location-agnostic pre-compiled ESM provider extension package:
 *   <outDir>/
 *     1p.plugin.json  (0644)
 *     package.json    (0644, unscoped name === 1p.plugin.json id)
 *     index.mjs       (0644, standalone ESM bundle; only player-one/plugin-sdk/* & node:* external)
 */
export async function buildProviderExtension(options) {
  if (!options?.extDir || !options?.outDir) {
    throw new Error("buildProviderExtension requires both extDir and outDir");
  }
  const resolvedExtDir = fs.realpathSync(path.resolve(options.extDir));
  const resolvedOutDir = path.resolve(options.outDir);
  const effectiveOutDir = fs.existsSync(resolvedOutDir) ? fs.realpathSync(resolvedOutDir) : resolvedOutDir;

  if (resolvedOutDir === path.parse(resolvedOutDir).root || effectiveOutDir === path.parse(effectiveOutDir).root) {
    throw new Error(`Refusing to write build output to filesystem root: ${resolvedOutDir}`);
  }
  if (isPathInside(resolvedOutDir, resolvedExtDir) || isPathInside(effectiveOutDir, resolvedExtDir)) {
    throw new Error(`Refusing to overwrite source extension directory or its ancestor: ${resolvedOutDir}`);
  }

  const manifestPath = path.join(resolvedExtDir, "1p.plugin.json");
  const manifest = readJsonFile(manifestPath, "1p.plugin.json");

  const id = typeof manifest.id === "string" ? manifest.id.trim() : "";
  if (!id || !EXTENSION_ID_RE.test(id)) {
    throw new Error(`1p.plugin.json id must match ${EXTENSION_ID_RE} (got ${JSON.stringify(manifest.id)})`);
  }

  const pkgPath = path.join(resolvedExtDir, "package.json");
  const sourcePkg = fs.existsSync(pkgPath) ? readJsonFile(pkgPath, "package.json") : null;

  const version = String(options.version ?? manifest.version ?? sourcePkg?.version ?? "").trim();
  if (!isSemverVersion(version)) {
    throw new Error(
      `Extension "${id}" requires a valid semver version (manifest.version, package.json version, or --version); got ${JSON.stringify(version)}`,
    );
  }

  const gateway = String(options.gateway ?? manifest.gateway ?? DEFAULT_GATEWAY_RANGE).trim();
  if (!isSemverRange(gateway)) {
    throw new Error(`Extension "${id}" has invalid gateway semver range: ${JSON.stringify(gateway)}`);
  }

  const entryPath = resolveSourceEntry(resolvedExtDir, sourcePkg);
  const allowedSdkSubpaths = loadAllowedSdkSubpaths();

  fs.rmSync(resolvedOutDir, { recursive: true, force: true });
  fs.mkdirSync(resolvedOutDir, { recursive: true });

  const outFile = path.join(resolvedOutDir, "index.mjs");
  const externalImports = new Set();

  const boundaryPlugin = {
    name: "player-one-provider-extension-boundary",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === "entry-point") {
          return null;
        }
        const specifier = args.path;
        if (specifier === "player-one/plugin-sdk") {
          return {
            errors: [
              {
                text: 'Monolithic "player-one/plugin-sdk" root import is forbidden in provider extensions; use a specific "player-one/plugin-sdk/<subpath>" import.',
              },
            ],
          };
        }
        if (specifier.startsWith(PLUGIN_SDK_PREFIX)) {
          const subpath = specifier.slice(PLUGIN_SDK_PREFIX.length);
          if (FORBIDDEN_SDK_SUBPATHS.has(subpath)) {
            return {
              errors: [
                {
                  text: `"${specifier}" is forbidden in provider extensions (pulls vault graph / 0 slack).`,
                },
              ],
            };
          }
          if (!isValidPluginSdkSubpath(subpath)) {
            return {
              errors: [
                {
                  text: `Invalid or forbidden plugin-sdk subpath: "${specifier}".`,
                },
              ],
            };
          }
          if (allowedSdkSubpaths && !allowedSdkSubpaths.has(subpath)) {
            return {
              errors: [
                {
                  text: `Unknown or unexported plugin-sdk subpath: "${specifier}".`,
                },
              ],
            };
          }
          externalImports.add(specifier);
          return { path: specifier, external: true };
        }
        if (specifier.startsWith("node:")) {
          if (!NODE_BUILTINS.has(specifier)) {
            return {
              errors: [{ text: `Unknown Node builtin module: "${specifier}".` }],
            };
          }
          externalImports.add(specifier);
          return { path: specifier, external: true };
        }
        if (specifier.startsWith(".") || path.isAbsolute(specifier)) {
          const resolved = path.resolve(args.resolveDir, specifier);
          if (!isPathInside(resolvedExtDir, resolved)) {
            return {
              errors: [
                {
                  text: `Relative import "${specifier}" from "${path.relative(resolvedExtDir, args.importer)}" escapes extension package root.`,
                },
              ],
            };
          }
          return null;
        }
        if (NODE_BUILTINS.has(specifier)) {
          return {
            errors: [{ text: `Use explicit "node:${specifier}" instead of bare Node builtin "${specifier}".` }],
          };
        }
        return {
          errors: [
            {
              text: `Disallowed runtime bare import "${specifier}": standalone provider extensions may only import "player-one/plugin-sdk/<subpath>" and "node:*".`,
            },
          ],
        };
      });
    },
  };

  const result = await esbuild({
    entryPoints: [entryPath],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: Boolean(options.minify),
    metafile: true,
    logLevel: "silent",
    plugins: [boundaryPlugin],
  });

  // Verify metafile imports contain only allowed external specifiers.
  const outputEntries = Object.values(result.metafile?.outputs ?? {});
  for (const output of outputEntries) {
    for (const imp of output.imports ?? []) {
      if (!imp.external) {
        continue;
      }
      const spec = imp.path;
      const sdkSubpath = spec.startsWith(PLUGIN_SDK_PREFIX) ? spec.slice(PLUGIN_SDK_PREFIX.length) : "";
      const okSdk =
        spec.startsWith(PLUGIN_SDK_PREFIX) &&
        isValidPluginSdkSubpath(sdkSubpath) &&
        (!allowedSdkSubpaths || allowedSdkSubpaths.has(sdkSubpath));
      const okNode = spec.startsWith("node:") && NODE_BUILTINS.has(spec);
      if (!okSdk && !okNode) {
        throw new Error(`Emitted bundle contains disallowed external import: "${spec}"`);
      }
      externalImports.add(spec);
    }
  }

  const outManifest = {
    ...manifest,
    id,
    version,
    gateway,
  };
  const outPackageJson = {
    name: `@1p-ext/${id}`,
    version,
    private: true,
    type: "module",
    "player-one": {
      extensions: ["./index.mjs"],
    },
  };

  const outManifestPath = path.join(resolvedOutDir, "1p.plugin.json");
  const outPackageJsonPath = path.join(resolvedOutDir, "package.json");
  fs.writeFileSync(outManifestPath, `${JSON.stringify(outManifest, null, 2)}\n`, "utf8");
  fs.writeFileSync(outPackageJsonPath, `${JSON.stringify(outPackageJson, null, 2)}\n`, "utf8");

  if (process.platform !== "win32") {
    fs.chmodSync(resolvedOutDir, 0o755);
    for (const file of [outManifestPath, outPackageJsonPath, outFile]) {
      fs.chmodSync(file, 0o644);
    }
  }

  const bytes = fs.statSync(outFile).size;
  return {
    id,
    version,
    gateway,
    outDir: resolvedOutDir,
    files: ["1p.plugin.json", "index.mjs", "package.json"],
    externalImports: [...externalImports].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    bundleBytes: bytes,
  };
}

function parseCliArgs(argv) {
  let extDir = null;
  let outDir = null;
  let gateway;
  let version;
  let minify = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out" || arg === "-o") {
      outDir = argv[++i] ?? null;
    } else if (arg.startsWith("--out=")) {
      outDir = arg.slice("--out=".length);
    } else if (arg === "--gateway") {
      gateway = argv[++i];
    } else if (arg.startsWith("--gateway=")) {
      gateway = arg.slice("--gateway=".length);
    } else if (arg === "--version") {
      version = argv[++i];
    } else if (arg.startsWith("--version=")) {
      version = arg.slice("--version=".length);
    } else if (arg === "--minify") {
      minify = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      return { help: true };
    } else if (!arg.startsWith("-") && !extDir) {
      extDir = arg;
    } else {
      throw new Error(`Unknown or unexpected argument: ${arg}`);
    }
  }

  if (!extDir || !outDir) {
    throw new Error(
      "Usage: build-provider-extension.mjs <ext-dir> --out <out-dir> [--gateway <range>] [--version <semver>] [--minify] [--json]",
    );
  }

  return { extDir, outDir, gateway, version, minify, json, help: false };
}

export async function main(argv = process.argv.slice(2), io) {
  const streams = io ?? { stdout: process.stdout, stderr: process.stderr };
  try {
    const parsed = parseCliArgs(argv);
    if (parsed.help) {
      streams.stdout.write(
        "Usage: node scripts/build-provider-extension.mjs <ext-dir> --out <out-dir> [--gateway <range>] [--version <semver>] [--minify] [--json]\n",
      );
      return 0;
    }
    const summary = await buildProviderExtension(parsed);
    if (parsed.json) {
      streams.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      streams.stdout.write(
        `Built provider extension "${summary.id}" v${summary.version} (${summary.gateway}) -> ${summary.outDir} (${summary.bundleBytes} bytes, ${summary.externalImports.length} external imports)\n`,
      );
    }
    return 0;
  } catch (err) {
    streams.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const exitCode = await main();
  process.exitCode = exitCode;
}
