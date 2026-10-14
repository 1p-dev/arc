/**
 * Dynamic-tool catalogue queries.
 *
 * Callers (group resolver, provisioning sweep, UI) ask "what dynamic tools
 * should be visible to agent X / group Y". This module is the single place
 * that answers; it reads from the live in-memory map populated by the
 * registrar at boot and refreshed on tool_create / tool_retire.
 *
 * ONE catalogue per process, held on `globalThis` through
 * `resolveGlobalSingleton` and a `Symbol.for` key rather than a module `let`.
 * While this lived inside the plugin, module scope was enough: every importer
 * sat in the plugin's own graph. Reached through a plugin-sdk seam it is not,
 * because the plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and
 * compiles it with its own jiti instance, so outside a dist runtime the module
 * is evaluated a second time in a registry of its own. Module scope would then
 * be one catalogue PER GRAPH, and the failure would be silent in the worst
 * direction: the registrar fills the catalogue on one graph at boot, the
 * provisioning sweep and the prompt advertisement read the other, find it
 * empty, and every jailed agent quietly loses its dynamic tools. No error, no
 * warning. `catalogue.plugin-graph-singleton.test.ts` holds both graphs at
 * once and proves they meet.
 */

import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import type { DynamicToolDefinition } from "./schema.js";

type CatalogueState = { definitions: DynamicToolDefinition[] };

const STATE_KEY = Symbol.for("player-one.dynamic-tools.catalogue.state");
const state = resolveGlobalSingleton<CatalogueState>(STATE_KEY, () => ({ definitions: [] }));

/** Replace the entire catalogue. Called by the registrar on boot + after mutations. */
export function setCatalogue(defs: DynamicToolDefinition[]): void {
  state.definitions = defs.filter((d) => !d.retiredAt);
}

/** Read-only snapshot. */
export function listCatalogue(): DynamicToolDefinition[] {
  return [...state.definitions];
}

/**
 * A tool pending its mandatory test is not granted or advertised anywhere:
 * every consumer of the targeting queries (allowlist resolution, the
 * provisioning sweep, sandbox reprovision, prompt advertisement) flows
 * through here, so `pending` uniformly means invisible-and-unusable until
 * tool_test passes. Legacy definitions without a verification field are
 * grandfathered.
 */
function isGrantable(def: DynamicToolDefinition): boolean {
  return def.verification?.status !== "pending";
}

/** All tools visible to a specific agent. Union of per-agent and per-group targeting. */
export function listToolsForAgent(agentId: string, agentGroup: string | null): string[] {
  const out = new Set<string>();
  for (const def of state.definitions) {
    if (!isGrantable(def)) {
      continue;
    }
    if (def.availableToAgents?.includes(agentId)) {
      out.add(def.name);
    }
    if (agentGroup && def.availableToGroups?.includes(agentGroup)) {
      out.add(def.name);
    }
  }
  return Array.from(out).toSorted();
}

/** All tools visible to every agent in a given group. */
export function listToolsForGroup(group: string): string[] {
  const out = new Set<string>();
  for (const def of state.definitions) {
    if (!isGrantable(def)) {
      continue;
    }
    if (def.availableToGroups?.includes(group)) {
      out.add(def.name);
    }
  }
  return Array.from(out).toSorted();
}

/** Fetch a single tool by name (including retired ones, so audit logs resolve). */
export function getToolByName(name: string): DynamicToolDefinition | null {
  return state.definitions.find((d) => d.name === name) ?? null;
}
