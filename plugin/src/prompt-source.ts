/**
 * Centralised prompt-source detection.
 *
 * Determines where a prompt is coming from based on the session key pattern,
 * and maps each source to its channel-specific instruction files.
 *
 * Session key patterns:
 *   webchat   → agent:{id}:aa:{uuid}         (UI-generated, `:aa:` marker)
 *   voice     → agent:{id}:voice:{uuid}      (live voice call sessions)
 *   subagent  → agent:{id}:subagent:job-...  (job orchestration sessions)
 *   channel   → anything else with content   (Telegram, Discord, etc.)
 *   unknown   → empty / missing key
 */

import * as fs from "fs/promises";
import * as path from "path";

// ---------------------------------------------------------------------------
// Source types
// ---------------------------------------------------------------------------

export type PromptSource = "webchat" | "voice" | "subagent" | "channel" | "unknown";

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/** Detect prompt source from session key pattern. */
export function detectPromptSource(sessionKey: string): PromptSource {
  if (!sessionKey) return "unknown";
  if (sessionKey.includes(":aa:")) return "webchat";
  if (sessionKey.includes(":voice:")) return "voice";
  if (sessionKey.includes(":subagent:")) return "subagent";
  return "channel";
}

// ---------------------------------------------------------------------------
// Channel instruction files
// ---------------------------------------------------------------------------

/**
 * Channel-specific instruction files to inject when a source is detected.
 * Files are read from the agent's workspace root.
 * Add new entries here when adding support for new sources (e.g. VOICE.md).
 */
const SOURCE_INSTRUCTION_FILES: Record<PromptSource, readonly string[]> = {
  webchat: ["WEBCHAT.md"],
  voice: ["VOICE.md"],
  subagent: [],
  channel: [],
  unknown: [],
};

/** Get the list of instruction files for a given prompt source. */
export function getSourceInstructionFiles(source: PromptSource): readonly string[] {
  return SOURCE_INSTRUCTION_FILES[source] ?? [];
}

/**
 * Load channel-specific instructions from the agent's workspace.
 * Reads each instruction file for the detected source and returns
 * their concatenated content (empty string if none exist).
 */
export async function loadSourceInstructions(
  workspaceDir: string,
  sessionKey: string,
): Promise<string> {
  const source = detectPromptSource(sessionKey);
  const files = getSourceInstructionFiles(source);
  if (files.length === 0) return "";

  const parts: string[] = [];
  for (const filename of files) {
    try {
      const content = await fs.readFile(path.join(workspaceDir, filename), "utf-8");
      if (content.trim()) parts.push(content.trim());
    } catch {
      // File doesn't exist or unreadable -- skip silently.
    }
  }
  return parts.join("\n\n");
}
