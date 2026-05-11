/**
 * Build the `## Available Tools` section for the system prompt.
 *
 * Mirrors plugin/src/skills-prompt-builder.ts. The hinted set is rendered as
 * a compact `name -- description` markdown table. The agent sees the
 * surface area without paying for each schema in the API tools field; when
 * it wants to actually call one, it runs `tools_promote` (or `tools_search`
 * with `name=` to inspect the schema first).
 *
 * Force-loaded tools are NOT rendered here -- their full schema is on the
 * API tools field, the LLM does not need a second representation in the
 * prompt.
 */

import type { ResolvedToolVisibility } from "./tools-visibility.js";
import { listToolsets } from "./toolsets.js";

/**
 * Render the hinted tools as a markdown table. Returns "" when the list
 * is empty so callers can `.filter(Boolean).join(...)` cleanly.
 */
export function buildHintedToolsSection(
  tools: ResolvedToolVisibility["hinted"],
): string {
  if (tools.length === 0) return "";

  const rows = tools
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => {
      const desc = (t.description || "").replace(/\s+/g, " ").trim() || "—";
      return `| ${t.name} | ${desc} |`;
    });

  return [
    "## Available Tools",
    "",
    "Tools you can use this session. Their schemas are not loaded by default -- call `tools_promote` with the name to attach the full schema for the rest of the session, or `tools_search` with `name=` to inspect the schema inline.",
    "",
    "| Tool | Description |",
    "|------|-------------|",
    ...rows,
  ].join("\n");
}

/**
 * Render the available toolsets as a markdown table. Toolsets are addressable
 * groups of related tools (e.g. `job-admin`, `workspace-use`) -- the agent
 * promotes a whole group with one `tools_promote` call.
 */
export function buildToolsetsSection(): string {
  const sets = listToolsets();
  if (sets.length === 0) return "";

  const rows = sets.map((s) => {
    const desc = (s.description || "").replace(/\s+/g, " ").trim() || "—";
    return `| ${s.id} | ${s.tools.length} | ${desc} |`;
  });

  return [
    "## Available Toolsets",
    "",
    "Named groups of related tools you can pull in with one call. Use `tools_promote` with `toolset=<id>` for a session-only change, or `tools_manage` with `action=force|hint` and `toolset=<id>` to persist it.",
    "",
    "| Toolset | Tools | Description |",
    "|---------|-------|-------------|",
    ...rows,
  ].join("\n");
}
