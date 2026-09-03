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
import { listToolsets } from "../tools/registry/toolsets.js";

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
    'Tools you can use this session. Their schemas are not loaded by default. Attach exact tools with `tools_load({ tools: ["<name>"] })`, or use `tools_search` with `name=` to inspect a schema inline.',
    "",
    "| Tool | Description |",
    "|------|-------------|",
    ...rows,
  ].join("\n");
}

/**
 * Render the available toolsets as a markdown table. Toolsets are addressable
 * groups of related tools (e.g. `job-admin`, `workspace-use`) -- the agent
 * promotes a whole group with one `tools_load` call.
 */
export function buildToolsetsSection(): string {
  // Temporary experiment: catalogue tables off, discovery via search only.
  if (arePromptCataloguesHidden()) {
    return "";
  }
  const sets = listToolsets();
  if (sets.length === 0) {
    return "";
  }

  const rows = sets.map((s) => {
    const desc = (s.description || "").replace(/\s+/g, " ").trim() || "—";
    return `| ${s.id} | ${s.tools.length} | ${desc} |`;
  });

  return [
    "## Available Toolsets",
    "",
    'Named groups of related tools. Load a whole group only when the task genuinely needs several of its tools: `tools_load({ toolsets: ["<id>"] })`. To persist a group, use `tools_manage({ action: "hint", toolset: "<id>" })`.',
    "",
    "| Toolset | Tools | Description |",
    "|---------|-------|-------------|",
    ...rows,
  ].join("\n");
}
