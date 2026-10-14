import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildChannelConfigSchema } from "../src/channels/plugins/config-schema.js";

function isBuiltChannelConfigSchema(
  value: unknown,
): value is { schema: Record<string, unknown>; uiHints?: Record<string, unknown> } {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as { schema?: unknown };
  return Boolean(candidate.schema && typeof candidate.schema === "object");
}

type ChannelConfigSurface = { schema: Record<string, unknown>; uiHints?: Record<string, unknown> };

function exportStem(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function pascalCase(channelId: string): string {
  return channelId
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");
}

/**
 * The channel's own schema is the export NAMED for the channel: `<id>ChannelConfigSchema`, else
 * `<id>ConfigSchema`, with the id compared case-insensitively and without its hyphens (so
 * `nextcloud-talk` matches `NextcloudTalkConfigSchema` and `msteams` matches
 * `MSTeamsChannelConfigSchema`). Either may be built (`{ schema }`) or raw zod. Every bundled
 * channel follows this. Nothing else is guessed at: a module may export any number of other
 * `*ConfigSchema`s (email exports its auth, inbound and outbound schemas, #806), and a module
 * with no export named for its channel is refused rather than read from whatever came first.
 */
function resolveConfigSchemaExport(imported: Record<string, unknown>, channelId: string): ChannelConfigSurface {
  const stem = exportStem(channelId);
  for (const suffix of ["channelconfigschema", "configschema"]) {
    const match = Object.entries(imported).find(([name]) => exportStem(name) === `${stem}${suffix}`);
    if (!match) {
      continue;
    }
    const [, value] = match;
    if (isBuiltChannelConfigSchema(value)) {
      return value;
    }
    if (value && typeof value === "object") {
      return buildChannelConfigSchema(value as never);
    }
  }

  const name = pascalCase(channelId);
  const found = Object.keys(imported).filter((key) => key.endsWith("ConfigSchema"));
  throw new Error(
    `channel ${channelId}: its config-schema module exports no ${name}ChannelConfigSchema or ${name}ConfigSchema` +
      ` (it exports: ${found.join(", ") || "no *ConfigSchema"})`,
  );
}

function resolveRepoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function resolvePackageRoot(modulePath: string): string {
  let cursor = path.dirname(path.resolve(modulePath));
  while (true) {
    if (fs.existsSync(path.join(cursor, "package.json"))) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new Error(`package root not found for ${modulePath}`);
    }
    cursor = parent;
  }
}

function shouldRetryViaIsolatedCopy(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = "code" in error ? error.code : undefined;
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  return code === "ERR_MODULE_NOT_FOUND" && message.includes(`${path.sep}node_modules${path.sep}`);
}

const SOURCE_FILE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

function resolveImportCandidates(basePath: string): string[] {
  const extension = path.extname(basePath);
  const candidates = new Set<string>([basePath]);
  if (extension) {
    const stem = basePath.slice(0, -extension.length);
    for (const sourceExtension of SOURCE_FILE_EXTENSIONS) {
      candidates.add(`${stem}${sourceExtension}`);
    }
  } else {
    for (const sourceExtension of SOURCE_FILE_EXTENSIONS) {
      candidates.add(`${basePath}${sourceExtension}`);
      candidates.add(path.join(basePath, `index${sourceExtension}`));
    }
  }
  return Array.from(candidates);
}

function resolveRelativeImportPath(fromFile: string, specifier: string): string | null {
  for (const candidate of resolveImportCandidates(path.resolve(path.dirname(fromFile), specifier))) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function collectRelativeImportGraph(entryPath: string): Set<string> {
  const discovered = new Set<string>();
  const queue = [path.resolve(entryPath)];
  const importPattern =
    /(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["'`]([^"'`]+)["'`]|import\(\s*["'`]([^"'`]+)["'`]\s*\)/g;

  while (queue.length > 0) {
    const currentPath = queue.pop();
    if (!currentPath || discovered.has(currentPath)) {
      continue;
    }
    discovered.add(currentPath);

    const source = fs.readFileSync(currentPath, "utf8");
    for (const match of source.matchAll(importPattern)) {
      const specifier = match[1] ?? match[2];
      if (!specifier?.startsWith(".")) {
        continue;
      }
      const resolved = resolveRelativeImportPath(currentPath, specifier);
      if (resolved) {
        queue.push(resolved);
      }
    }
  }

  return discovered;
}

function resolveCommonAncestor(paths: Iterable<string>): string {
  const resolvedPaths = Array.from(paths, (entry) => path.resolve(entry));
  const [first, ...rest] = resolvedPaths;
  if (!first) {
    throw new Error("cannot resolve common ancestor for empty path set");
  }
  let ancestor = first;
  for (const candidate of rest) {
    while (path.relative(ancestor, candidate).startsWith(`..${path.sep}`)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        return ancestor;
      }
      ancestor = parent;
    }
  }
  return ancestor;
}

function copyModuleImportGraphWithoutNodeModules(params: { modulePath: string; repoRoot: string }): {
  copiedModulePath: string;
  cleanup: () => void;
} {
  const packageRoot = resolvePackageRoot(params.modulePath);
  const relativeFiles = collectRelativeImportGraph(params.modulePath);
  const copyRoot = resolveCommonAncestor([packageRoot, ...relativeFiles]);
  const relativeModulePath = path.relative(copyRoot, params.modulePath);
  const tempParent = path.join(params.repoRoot, ".player-one-config-doc-cache");
  fs.mkdirSync(tempParent, { recursive: true });
  const isolatedRoot = fs.mkdtempSync(path.join(tempParent, `${path.basename(packageRoot)}-`));

  for (const sourcePath of relativeFiles) {
    const relativePath = path.relative(copyRoot, sourcePath);
    const targetPath = path.join(isolatedRoot, relativePath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(sourcePath, targetPath);
  }
  return {
    copiedModulePath: path.join(isolatedRoot, relativeModulePath),
    cleanup: () => {
      fs.rmSync(isolatedRoot, { recursive: true, force: true });
    },
  };
}

export async function loadChannelConfigSurfaceModule(
  modulePath: string,
  options: { repoRoot?: string; channelId: string },
): Promise<ChannelConfigSurface> {
  const repoRoot = options.repoRoot ?? resolveRepoRoot();

  try {
    const imported = (await import(pathToFileURL(modulePath).href)) as Record<string, unknown>;
    return resolveConfigSchemaExport(imported, options.channelId);
  } catch (error) {
    if (!shouldRetryViaIsolatedCopy(error)) {
      throw error;
    }

    const isolatedCopy = copyModuleImportGraphWithoutNodeModules({ modulePath, repoRoot });
    try {
      const imported = (await import(
        `${pathToFileURL(isolatedCopy.copiedModulePath).href}?isolated=${Date.now()}`
      )) as Record<string, unknown>;
      return resolveConfigSchemaExport(imported, options.channelId);
    } finally {
      isolatedCopy.cleanup();
    }
  }
}

// node --import tsx scripts/load-channel-config-surface.ts <config-schema module> <channel id>
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const modulePath = process.argv[2]?.trim();
  const channelId = process.argv[3]?.trim();
  if (!modulePath || !channelId) {
    process.exit(2);
  }

  process.stdout.write(JSON.stringify(await loadChannelConfigSurfaceModule(modulePath, { channelId })));
  process.exit(0);
}
