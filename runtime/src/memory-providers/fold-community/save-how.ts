/**
 * The save entry of this instance's Memory Spaces: the one line that says how
 * to save to them, which `save_memory`'s answer lists once, and one Space's
 * own guide (`save_memory({ target_slug })`): its READ.md, WRITE.md and
 * guarded Workspace target. The agent then writes the note itself with the
 * guarded workspace tools, and Engram files it during sleep.
 */

import { readFileSync } from "fs";
import { createHash } from "node:crypto";
import * as path from "path";
import { writeContractRequiresEngramCleanup } from "../../knowledge/memory-system-scaffold.js";
import type { MemorySystemRow } from "../../knowledge/memory-systems.js";
import { spaceDescription } from "../../memory-save/route.js";
import { attachSearchIndexStep } from "../../memory-space-registry/search-index-step.js";
import type { MemoryWorkspaceTarget } from "./save-target.js";

type MemoryGuideCacheEntry = {
  fingerprint: string;
};

interface MemoryGuideCache {
  entries: Map<string, MemoryGuideCacheEntry>;
}

const MEMORY_GUIDE_CACHE_MAX_ENTRIES = 1_000;
// On globalThis, so it outlives the per-turn recreation of the tool.
const cacheHolder = globalThis as { __saveMemoryGuideCache?: MemoryGuideCache };
const memoryGuideCache: MemoryGuideCache = (cacheHolder.__saveMemoryGuideCache ??= { entries: new Map() });

function pruneMemoryGuideCache(): void {
  while (memoryGuideCache.entries.size > MEMORY_GUIDE_CACHE_MAX_ENTRIES) {
    const oldest = memoryGuideCache.entries.keys().next().value;
    if (!oldest) {
      break;
    }
    memoryGuideCache.entries.delete(oldest);
  }
}

/** Read WRITE.md for a system; fallback writer guidance uses the inbox path
 * already resolved from the registered physical layout. */
function readWriteMd(systemRoot: string, inboxPath: string): string {
  const writePath = path.join(systemRoot, "WRITE.md");
  try {
    return readFileSync(writePath, "utf8");
  } catch {
    return `_(WRITE.md is missing. Put ordinary content in \`${inboxPath}/\` with a dated filename such as \`YYYY-MM-DD-short-slug.md\`. Make the note self-contained and searchable: name its subject, context, provenance and uncertainty in plain language. Do not invent a taxonomy. Sleep cannot run until an operator repairs this contract.)_`;
  }
}

/** Read READ.md for the Space's purpose and save/recall boundary. Missing
 *  guidance never justifies inferring scope from its folder layout. */
function readReadMd(systemRoot: string): string {
  const readPath = path.join(systemRoot, "READ.md");
  try {
    return readFileSync(readPath, "utf8");
  } catch {
    return "_(READ.md is missing. Use the Space's stated purpose to decide whether this knowledge belongs here; do not infer its scope from the folder layout. Sleep cannot run until an operator repairs this contract.)_";
  }
}

// ---------------------------------------------------------------------------
// Markdown guide renderers
// ---------------------------------------------------------------------------

const GUIDE_LINE =
  "> Read `READ.md` to confirm that this Space fits, then follow `WRITE.md` for the intake path and note content.";

export const PUBLIC_NOTE =
  "_**Public audience**: this system is readable by external users (customer-facing bots, support endpoints, etc.). Do not save credentials, internal hostnames, customer PII, unreleased product details, security info, or anything embarrassing if leaked. If unsure, pick an `internal` system instead._";

function renderWorkspaceTarget(target: MemoryWorkspaceTarget): string[] {
  const parameters = {
    workspaceId: target.workspaceId,
    ...(target.basePath ? { basePath: target.basePath } : {}),
    path: target.pathTemplate,
  };
  return [
    "- **Guarded Workspace target**:",
    "```json",
    JSON.stringify(parameters, null, 2),
    "```",
    target.basePath
      ? `  Use this exact \`workspaceId\` and \`basePath\`. Replace the dated filename for an ordinary inbox note.${target.libraryPath ? ` Use \`${target.libraryPath}/\` only for an intact source or reference file.` : " This Space has no established library route; admit an intact source through the inbox and do not create a library folder."}`
      : `  This Memory root is the Workspace root, so omit \`basePath\`. Replace the dated filename for an ordinary inbox note.${target.libraryPath ? ` Use \`${target.libraryPath}/\` only for an intact source or reference file.` : " This Space has no established library route; admit an intact source through the inbox and do not create a library folder."}`,
  ];
}

/**
 * What a guide says about the space beyond its row (Frank, 2026-11-20): the
 * ref every output names it by, and whether search reaches it here, which is
 * the same mapping search reads (`memory-space-registry/space-sources.ts`).
 */
export type GuideSpace = {
  /** Its ref; null when it has none here (no public origin), and the slug names it. */
  ref: string | null;
  /** Whether it has a search index here. */
  searchable: boolean;
};

/**
 * Where its notes are found by search: said only for a space with an index
 * here; one with none is told plainly it is not searchable yet, and how to
 * change that.
 */
function searchLine(row: MemorySystemRow, space: GuideSpace): string {
  // Legacy engrams index the whole system root (root-level inbox/, engram/concepts/);
  // modern two-zone systems only index the `memory/` subtree. Branch on the flag so
  // agents don't file into a non-indexed `memory/` subdir on legacy engrams.
  const zone = row.is_legacy_engram ? row.system_root : `${row.system_root}/memory`;
  if (!space.searchable) {
    return `- **Not searchable yet**: this Space has no search index here, so nothing saved to it is found by search until one is attached: ${attachSearchIndexStep(row.slug)}. Then everything under \`${zone}\` is indexed.`;
  }
  return row.is_legacy_engram
    ? `- **Fold-indexed zone**: this legacy Space's registered root, \`${row.system_root}\`, is indexed for semantic search.`
    : `- **Fold-indexed zone**: everything under \`${zone}\` is indexed for semantic search. Root contracts, \`system/\` and other root-level siblings are not indexed.`;
}

function appendQuotedDescription(lines: string[], description: string): void {
  for (const line of description.split(/\r?\n/)) {
    lines.push(line ? `> ${line}` : ">");
  }
}

function renderSingleSystemGuide(
  row: MemorySystemRow,
  target: MemoryWorkspaceTarget,
  writeScopeLabel: string,
  space: GuideSpace,
): string {
  const lines: string[] = [];
  const description = spaceDescription(row);
  const writeMd = readWriteMd(row.system_root, target.inboxPath);
  const isNewEngramSpace = writeContractRequiresEngramCleanup(writeMd);
  lines.push(`# Memory System: \`${space.ref ?? row.slug}\``);
  if (description) {
    lines.push("");
    appendQuotedDescription(lines, description);
  }
  lines.push("");
  lines.push(GUIDE_LINE);
  lines.push("");
  lines.push(`- **Writable through**: ${writeScopeLabel}`);
  lines.push(`- **Root**: \`${row.system_root}\``);
  lines.push(...renderWorkspaceTarget(target));
  lines.push(`- **Audience**: ${row.audience}`);
  lines.push(searchLine(row, space));
  if (row.audience === "public") {
    lines.push("");
    lines.push(PUBLIC_NOTE);
  }
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## READ.md (when this Space applies)");
  lines.push("");
  lines.push(readReadMd(row.system_root));
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## WRITE.md (where and how to write)");
  lines.push("");
  lines.push(writeMd);
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## How to save");
  lines.push("");
  const destGuidance = target.libraryPath
    ? `Create ordinary durable notes only in \`${target.inboxPath}/\`. Put intact retained source or reference files only in \`${target.libraryPath}/\`.`
    : `Create ordinary durable notes only in \`${target.inboxPath}/\`. This Space has no established library route, so admit an intact source through that inbox and let Engram file it; do not invent a library folder.`;
  if (isNewEngramSpace) {
    lines.push(
      "This Space has not slept yet. Use the inbox for every ordinary note and do not create folders or edit root contracts; Engram will establish the shape during sleep.",
    );
    lines.push("");
  }
  lines.push(
    "1. Use READ.md to confirm that the knowledge belongs in this Space. Use WRITE.md for the permitted intake path and what the note must contain; neither file authorises another destination for new files.",
  );
  lines.push(`2. ${destGuidance}`);
  lines.push(
    "3. Use guarded `workspace_write_file` to create the file. Use a dated, kebab-case filename such as `YYYY-MM-DD-short-slug.md` for an ordinary note.",
  );
  lines.push(
    "4. Use `workspace_edit_file` only for a small, clear correction to an existing durable memory file. If the target is uncertain, create an inbox note instead.",
  );
  lines.push(
    "5. Do not create files elsewhere, move or delete files, edit SUMMARY/RECALL/READ/WRITE/NOTES/system, or reshape the Space. Engram owns that maintenance during sleep.",
  );
  lines.push("");
  lines.push(
    "If this isn't the right system after all, call `save_memory({})` (no args) to see every system you can write to.",
  );
  return lines.join("\n");
}

export function renderSingleSystemGuideForConversation(
  row: MemorySystemRow,
  target: MemoryWorkspaceTarget,
  writeScopeLabel: string,
  space: GuideSpace,
  context: { agentId?: string; sessionId?: string; refresh: boolean },
): string | Record<string, unknown> {
  const guide = renderSingleSystemGuide(row, target, writeScopeLabel, space);
  const sessionId = context.sessionId?.trim();
  if (!sessionId) {
    return guide;
  }

  pruneMemoryGuideCache();
  const key = JSON.stringify([sessionId, context.agentId ?? "", row.slug]);
  const fingerprint = createHash("sha256").update(guide, "utf8").digest("hex");
  const previous = memoryGuideCache.entries.get(key);

  if (!context.refresh && previous?.fingerprint === fingerprint) {
    return {
      status: "unchanged",
      target_slug: row.slug,
      message: `The complete guide for ${space.ref ?? `'${row.slug}'`} was already returned in this conversation and is unchanged. Reuse its READ.md, WRITE.md and guarded Workspace target. If it is no longer in context, call save_memory({ target_slug: "${row.slug}", refresh: true }).`,
    };
  }

  memoryGuideCache.entries.delete(key);
  memoryGuideCache.entries.set(key, { fingerprint });
  pruneMemoryGuideCache();
  return guide;
}
