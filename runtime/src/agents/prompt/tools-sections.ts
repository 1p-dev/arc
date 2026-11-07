/**
 * Build the `## Available Tools` section for the system prompt.
 *
 * Mirrors skills-sections.ts beside it. Moved out of `plugin/src/tools-prompt-builder.ts` by
 * plugin-migration chunk 22, body verbatim. The hinted set is rendered as
 * a compact `name -- description` markdown table. The agent sees the
 * surface area without paying for each schema in the API tools field; when
 * it wants to actually call one, it runs `tools_load` (or `tools_search`
 * with `name=` to inspect the schema first).
 *
 * Force-loaded tools are NOT rendered here -- their full schema is on the
 * API tools field, the LLM does not need a second representation in the
 * prompt.
 */

import { arePromptCataloguesHidden } from "../prompt-config/config.js";
import type { ResolvedToolVisibility } from "../tools/policy/visibility.js";

/**
 * Render the hinted tools as a markdown table. Returns "" when the list
 * is empty so callers can `.filter(Boolean).join(...)` cleanly.
 */
export function buildHintedToolsSection(tools: ResolvedToolVisibility["hinted"]): string {
  // Temporary experiment: catalogue tables off, discovery via search only.
  if (arePromptCataloguesHidden()) {
    return "";
  }
  if (tools.length === 0) {
    return "";
  }

  const rows = tools
    .slice()
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map((t) => {
      const desc = (t.description || "").replace(/\s+/g, " ").trim() || "—";
      return `| ${t.name} | ${desc} |`;
    });

  return [
    "## Available Tools",
    "",
    'Tools you can use this session. Their schemas are not loaded by default. Attach exact tools with `tools_load({ tools: ["<name>"] })`; to find one by what it does, use `context_search` with `attach: ["tools"]`.',
    "",
    "| Tool | Description |",
    "|------|-------------|",
    ...rows,
  ].join("\n");
}

/**
 * The toolsets table no longer renders into the prompt (operator ruling,
 * 2026-09-16). A table of named bundles in every prompt taught agents to
 * attach a whole group to reach one tool: "make a new job" loaded the
 * thirteen-tool `job-admin` set for `job_create`, and those schemas then rode
 * every later turn. Toolsets stay addressable: `tools_load({ toolsets })`
 * still accepts them and `context_search` returns matching groups with the
 * one-tool caveat on the row.
 */
export function buildToolsetsSection(): string {
  return "";
}
