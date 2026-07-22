import * as fs from "fs/promises";
import * as path from "path";

import type { MemoryZone } from "./memory-systems.js";

export const NEW_ENGRAM_SPACE_WRITE_MARKER = "new engram space, not slept yet";

/** Keep creation/save detection identical to the gateway cleanup trigger. */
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

export async function ensureNewMemorySpaceDirectories(systemRoot: string): Promise<void> {
  await fs.mkdir(path.join(systemRoot, "system"), { recursive: true });
  await fs.mkdir(path.join(systemRoot, "memory", "inbox"), { recursive: true });
  await fs.mkdir(path.join(systemRoot, "memory", "library"), { recursive: true });
}

export function newMemorySpaceReadContract(purpose?: string): string {
  const cleanPurpose = purpose?.trim();
  return (
    "# New Memory Space\n\n" +
    "This is a new Memory Space. Engram sleep has not run yet.\n" +
    (cleanPurpose ? `\n**Purpose:** ${cleanPurpose}\n` : "")
  );
}

export function repairedMemorySpaceReadContract(purpose?: string): string {
  const cleanPurpose = purpose?.trim();
  return (
    "# Memory Space recall\n\n" +
    "This recall guide was restored because `READ.md` was missing. Use `context_search` for durable knowledge. Engram will rebuild accurate route guidance during the next admitted cleanup pass.\n" +
    (cleanPurpose ? `\n**Purpose:** ${cleanPurpose}\n` : "")
  );
}

export function newMemorySpaceSummary(summary: string): string {
  const cleanSummary = summary.trim();
  if (!cleanSummary) throw new Error("memory_space_summary_required");
  return `${cleanSummary}\n`;
}

export function newMemorySpaceWriteContract(): string {
  return (
    `${NEW_ENGRAM_SPACE_WRITE_MARKER}\n\n` +
    "# Writing to this Memory Space\n\n" +
    "Put ordinary durable notes in `memory/inbox/`, using dated, descriptive filenames. Put source or reference files that should remain intact in `memory/library/`.\n\n" +
    "Engram will classify the admitted material, establish only the structure it needs, and replace this provisional contract during the first successful sleep.\n"
  );
}

export function repairedMemorySpaceWriteContract(params: {
  inboxPath: string;
  libraryPath?: string;
}): string {
  const libraryGuidance = params.libraryPath
    ? `Put source or reference files that should remain intact in \`${params.libraryPath}/\`.\n\n`
    : "This Space has no established library route. Admit an intact source through the inbox and do not create a new folder for it.\n\n";
  return (
    `${NEW_ENGRAM_SPACE_WRITE_MARKER}\n\n` +
    "# Provisional writing guidance\n\n" +
    `Put ordinary durable notes in \`${params.inboxPath}/\`, using dated, descriptive filenames.\n\n` +
    libraryGuidance +
    "This contract was restored because `WRITE.md` was missing. Engram will rebuild accurate filing guidance during the next admitted cleanup pass.\n"
  );
}
