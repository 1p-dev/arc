import * as fs from "fs/promises";
import { ensureSpaceFolders } from "./memory-space-contract-folder.js";
import type { MemoryZone } from "./memory-systems.js";

export const NEW_ENGRAM_SPACE_WRITE_MARKER = "new engram space, not slept yet";
export const MEMORY_SPACE_RECALL_READ_GUIDANCE = "For a quick curated overview, read [RECALL.md](RECALL.md).";

/** Keep creation/save detection identical to the runtime cleanup trigger. */
export function writeContractRequiresEngramCleanup(writeContract: string): boolean {
  const firstLine = writeContract.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0];
  return firstLine === NEW_ENGRAM_SPACE_WRITE_MARKER;
}

/**
 * A new Memory Space has no inferred taxonomy. The wildcard gives Engram
 * authority to establish one inside the indexed memory root, while the two
 * known intake areas retain their specific policies. Explicit legacy zone
 * arrays are left unchanged.
 */
export const NEW_MEMORY_SPACE_ZONES: readonly MemoryZone[] = [
  { path: "*", policy: "curated" },
  { path: "inbox", policy: "curated" },
  { path: "library", policy: "sharded" },
];

export function newMemorySpaceZones(): MemoryZone[] {
  return NEW_MEMORY_SPACE_ZONES.map((zone) => ({ ...zone }));
}

/** The folders a new Memory Space starts with, by their path in it. */
const NEW_MEMORY_SPACE_FOLDERS = ["system", "memory/inbox", "memory/library"] as const;

/**
 * A new Space's folders, made where missing. The root is made as any folder
 * is (the folders above a Space may be links); everything in it is made
 * through no link (`memory-space-contract-folder.ts`), so a link at the root,
 * or at `memory/`, refuses with `memory_space_file_unsafe` and makes nothing
 * where it points.
 */
export async function ensureNewMemorySpaceDirectories(systemRoot: string): Promise<void> {
  await fs.mkdir(systemRoot, { recursive: true });
  ensureSpaceFolders(systemRoot, NEW_MEMORY_SPACE_FOLDERS);
}

export function newMemorySpaceReadContract(summary?: string): string {
  const cleanSummary = summary?.trim();
  return (
    "# When to use this Memory Space\n\n" +
    (cleanSummary ? `${cleanSummary}\n\n` : "") +
    "This is a new Memory Space. Engram sleep has not run yet.\n" +
    `\nRemember durable information here when it fits this description. Recall this Space when that knowledge may help the current task. ${MEMORY_SPACE_RECALL_READ_GUIDANCE}\n`
  );
}

export function repairedMemorySpaceReadContract(summary?: string): string {
  const cleanSummary = summary?.trim();
  return (
    "# When to use this Memory Space\n\n" +
    (cleanSummary ? `${cleanSummary}\n\n` : "") +
    `Remember durable information here when it fits this description. Recall this Space when that knowledge may help the current task. ${MEMORY_SPACE_RECALL_READ_GUIDANCE} This provisional guide was restored because \`READ.md\` was missing; Engram will refine it during the next admitted cleanup pass.\n`
  );
}

export function newMemorySpaceSummary(summary: string): string {
  const cleanSummary = summary.trim();
  if (!cleanSummary) {
    throw new Error("memory_space_summary_required");
  }
  return `${cleanSummary}\n`;
}

/** Engram owns the contents; creation supplies only the stable four-tier shape. */
export function newMemorySpaceRecallIndex(): string {
  return "# Recall\n\n## Core\n\n## Conscious\n\n## Subconscious\n\n## Short-term\n";
}

export function newMemorySpaceWriteContract(): string {
  return (
    `${NEW_ENGRAM_SPACE_WRITE_MARKER}\n\n` +
    "# Writing to this Memory Space\n\n" +
    "Put ordinary durable notes in `memory/inbox/`, using dated, descriptive filenames. Put source or reference files that should remain intact in `memory/library/`.\n\n" +
    "Make each note self-contained and easy to retrieve: name its subject in plain language, include the relevant context, date, provenance and uncertainty, and mention related people, projects, decisions or known files when useful. Do not rely on the filename alone.\n"
  );
}

export function repairedMemorySpaceWriteContract(params: { inboxPath: string; libraryPath?: string }): string {
  const libraryGuidance = params.libraryPath
    ? `Put source or reference files that should remain intact in \`${params.libraryPath}/\`.\n\n`
    : "This Space has no established library route. Admit an intact source through the inbox and do not create a new folder for it.\n\n";
  return (
    `${NEW_ENGRAM_SPACE_WRITE_MARKER}\n\n` +
    "# Provisional writing guidance\n\n" +
    `Put ordinary durable notes in \`${params.inboxPath}/\`, using dated, descriptive filenames.\n\n` +
    libraryGuidance +
    "Make each note self-contained and easy to retrieve: name its subject in plain language, include the relevant context, date, provenance and uncertainty, and mention related people, projects, decisions or known files when useful. Do not rely on the filename alone.\n"
  );
}
