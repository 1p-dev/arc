/**
 * Dynamic-tool catalogue queries.
 *
 * Callers (group resolver, provisioning sweep, UI) ask "what dynamic tools
 * should be visible to agent X / group Y". This module is the single place
 * that answers; it reads from the live in-memory map populated by the
 * registrar at boot and refreshed on tool_create / tool_retire.
 */

import type { DynamicToolDefinition } from "./schema.js";

let _catalogue: DynamicToolDefinition[] = [];

/** Replace the entire catalogue. Called by the registrar on boot + after mutations. */
export function setCatalogue(defs: DynamicToolDefinition[]): void {
  _catalogue = defs.filter((d) => !d.retiredAt);
}

/** Read-only snapshot. */
export function listCatalogue(): DynamicToolDefinition[] {
  return [..._catalogue];
}

/** All tools visible to a specific agent. Union of per-agent and per-group targeting. */
export function listToolsForAgent(agentId: string, agentGroup: string | null): string[] {
  const out = new Set<string>();
  for (const def of _catalogue) {
    if (def.availableToAgents?.includes(agentId)) out.add(def.name);
    if (agentGroup && def.availableToGroups?.includes(agentGroup)) out.add(def.name);
  }
  return Array.from(out).sort();
}

/** All tools visible to every agent in a given group. */
export function listToolsForGroup(group: string): string[] {
  const out = new Set<string>();
  for (const def of _catalogue) {
    if (def.availableToGroups?.includes(group)) out.add(def.name);
  }
  return Array.from(out).sort();
}

/** Fetch a single tool by name (including retired ones, so audit logs resolve). */
export function getToolByName(name: string): DynamicToolDefinition | null {
  return _catalogue.find((d) => d.name === name) ?? null;
}
