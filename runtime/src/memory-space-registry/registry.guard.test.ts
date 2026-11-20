import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * What counts as a memory space, and the list of them, is the one registry's
 * (private-repo/1p/plans/memory-space-providers/sections/10-one-registry-of-
 * memory-spaces.md: "A check fails the build when code outside the registry
 * decides for itself what counts as a memory space"). Code outside
 * `memory-space-registry/` lists spaces through `registry.ts`, never by reading
 * the instance's Memory Space registry, the registry's table or a Fold source's
 * old memory connection for itself.
 *
 * The instance's Memory Space registry (`listMemorySystems()`) still keeps
 * what is the instance's: a space's files, guides, Fold index and sleep. The
 * files below read it for that, each with why; a new caller is either one of
 * those, and joins the list with its reason, or it lists memory spaces and
 * reads the registry instead.
 */

const REGISTRY_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.dirname(REGISTRY_DIR);

const INSTANCE_FILES_READERS: Readonly<Record<string, string>> = {
  "agents/registry/delete.ts": "an agent's own Spaces, whose files and index go with the agent",
  "agents/tools/agent-delete-tool.ts": "names the Space files an agent delete leaves behind",
  "backup/pack-knowledge.ts": "packs each Space's files",
  "backup/restore-builtins.ts": "the built-in Spaces whose files a full restore replaces",
  "context-sources/service.ts": "where each Space's indexed files are on disk, and the one-time legacy import",
  "events/workspace-watcher.ts": "watches the Spaces' files",
  "knowledge/fold-heal.ts": "heals each Space's Fold index",
  "knowledge/fold-runtime/service.ts": "each Space's index on the bundled Fold Community",
  "knowledge/memory-space-provider.ts": "opens one Space's files by its id, for Engram",
  "knowledge/memory-system-manage.ts": "rescans the Spaces' files",
  "knowledge/memory-systems.ts": "the instance's Memory Space registry itself",
  "memory-spaces/baseline.ts": "a Space's files' baseline and legacy inbox",
  "migrations/2026-09-30-memory-legacy-inbox-admission.ts": "a one-time move of Space files",
  "search/context-search-ranker.runtime.ts": "the Spaces' roots on disk, for the ranker's reads",
  "workspaces/access.ts": "which Space a file path is inside",
  "workspaces/manager.ts": "the Spaces a Workspace delete would strand",
};

/** Files outside the registry's folder that may name its table, each with why. */
const TABLE_OWNERS: Readonly<Record<string, string>> = {
  "player-one-db/memory-spaces-schema.ts": "the table's schema and the migration into it",
  "backup/census.ts": "the full backup's line for the table",
};

/** Files outside the registry's folder that may read the old memory connection on a Fold source. */
const OLD_CONNECTION_READERS: Readonly<Record<string, string>> = {
  "memory-providers/accounts/connection.ts": "its one reader",
  "player-one-db/memory-spaces-schema.ts": "the migration that moved every one into the registry",
};

function codeOf(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(full);
    }
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts")
      ? [full]
      : [];
  });
}

function outsideRegistry(): Array<{ relative: string; code: string }> {
  return sourceFiles(SRC_DIR)
    .map((file) => ({
      relative: path.relative(SRC_DIR, file).split(path.sep).join("/"),
      code: codeOf(fs.readFileSync(file, "utf8")),
    }))
    .filter(({ relative }) => !relative.startsWith("memory-space-registry/"));
}

describe("the one registry of memory spaces", () => {
  const files = outsideRegistry();

  it("is the only lister of memory spaces: the instance's Memory Space registry is read only for a space's files, index and sleep", () => {
    expect(files.length).toBeGreaterThan(1000);
    const found = files
      .filter(({ code }) => /\blistMemorySystems\s*\(/.test(code))
      .map(({ relative }) => relative)
      .filter((relative) => !(relative in INSTANCE_FILES_READERS));
    expect(found).toEqual([]);
  });

  it("is the only reader and writer of its table", () => {
    const found = files
      .filter(({ code }) => /\b(?:FROM|INTO|UPDATE|JOIN|TABLE(?:\s+IF\s+NOT\s+EXISTS)?)\s+memory_spaces\b/i.test(code))
      .map(({ relative }) => relative)
      .filter((relative) => !(relative in TABLE_OWNERS));
    expect(found).toEqual([]);
  });

  it("says which Fold sources are a connected memory: nothing reads the old connection on a source's config", () => {
    const found = files
      .filter(({ code }) => /\bmemoryConnectionOf\s*\(/.test(code))
      .map(({ relative }) => relative)
      .filter((relative) => !(relative in OLD_CONNECTION_READERS));
    expect(found).toEqual([]);
  });

  it("keeps each allowed exception to a file that still does what its reason says", () => {
    for (const relative of Object.keys(INSTANCE_FILES_READERS)) {
      const file = path.join(SRC_DIR, relative);
      expect(fs.existsSync(file), relative).toBe(true);
      expect(/\blistMemorySystems\s*\(/.test(codeOf(fs.readFileSync(file, "utf8"))), relative).toBe(true);
    }
    for (const relative of [...Object.keys(TABLE_OWNERS), ...Object.keys(OLD_CONNECTION_READERS)]) {
      expect(fs.existsSync(path.join(SRC_DIR, relative)), relative).toBe(true);
    }
  });
});
