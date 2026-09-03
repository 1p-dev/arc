import * as nodePath from "node:path";
// Moved out of `plugin/src/primary-memory-prompt.ts` by plugin-migration chunk 22, body verbatim.
import { readFileCached } from "../../infra/file-cache.js";
import { getPrimaryAgentMemorySystem, type MemorySystemRow } from "../../knowledge/memory-systems.js";

export const PRIMARY_MEMORY_READ_NOTE =
  "This is a copy of the READ.md from your primary memory system. " +
  "Consider this when searching for things and when being asked to remember things.";

type PrimaryMemoryPromptDependencies = {
  getPrimaryMemorySystem: (
    agentId: string,
  ) => Pick<MemorySystemRow, "system_root" | "title" | "slug" | "memory_id"> | null;
  readFile: (path: string) => Promise<string | null>;
  warn: (message: string) => void;
};

const DEFAULT_DEPENDENCIES: PrimaryMemoryPromptDependencies = {
  getPrimaryMemorySystem: getPrimaryAgentMemorySystem,
  readFile: readFileCached,
  warn: (message) => console.warn(message),
};

/** Load the registered primary Memory Space's consumer contract for one agent. */
export async function buildPrimaryMemoryReadSection(
  agentId: string,
  dependencies: PrimaryMemoryPromptDependencies = DEFAULT_DEPENDENCIES,
): Promise<string> {
  try {
    const primaryMemory = dependencies.getPrimaryMemorySystem(agentId);
    if (!primaryMemory) {
      return "";
    }

    const content = await dependencies.readFile(nodePath.join(primaryMemory.system_root, "READ.md"));
    const trimmed = content?.trim();
    if (!trimmed) {
      return "";
    }

    return [
      "## Primary memory READ.md",
      "",
      "Primary Memory Space identity:",
      `- Name: ${primaryMemory.title ?? primaryMemory.slug}`,
      `- Slug: \`${primaryMemory.slug}\``,
      `- ID: \`${primaryMemory.memory_id}\``,
      "",
      PRIMARY_MEMORY_READ_NOTE,
      "",
      trimmed,
    ].join("\n");
  } catch (error) {
    dependencies.warn(
      `[prompt-builder] failed to load primary memory READ.md for ${agentId}: ${(error as Error).message}`,
    );
    return "";
  }
}
