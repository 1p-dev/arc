import type { AgentTool } from "@earendil-works/pi-agent-core";

export function buildToolSummaryMap(tools: AgentTool[]): Record<string, string> {
  const summaries: Record<string, string> = {};
  for (const tool of tools) {
    // Label only. The full description already travels with the tool schema in
    // the request's tools array; repeating it in the prompt's Tooling list paid
    // for the same tokens twice on every request. Tools without a short label
    // render as a bare name (the schema still carries their description).
    const summary = tool.label?.trim();
    if (!summary) {
      continue;
    }
    summaries[tool.name.toLowerCase()] = summary;
  }
  return summaries;
}
