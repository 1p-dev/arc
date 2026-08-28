/**
 * Owner-only tool names: the name-level half of the owner-only decision.
 *
 * One owner for the fact "this NAME is dispatchable only in an owner
 * session". `applyOwnerOnlyToolPolicy` (../../tool-policy.ts) combines this
 * with the per-tool `ownerOnly: true` construction metadata to strip tools
 * for non-owner senders; the plugin's `tools_load` consults the same set
 * through `openclaw/plugin-sdk/tool-policy` so a load can refuse up-front
 * what dispatch would drop, instead of persisting a name that returns
 * "Tool not found" forever (the 2026-06-30 oc_cron loop).
 *
 * Registered name or canonical name both match: normalization strips the
 * historical `oc_` prefix and applies the alias table, which is what let the
 * oc_ rename silently disable a voice deny entry once -- do not compare raw
 * names against this set.
 */

import { normalizeToolName } from "../../tool-policy-shared.js";

export const OWNER_ONLY_TOOL_NAME_FALLBACKS: ReadonlySet<string> = new Set<string>([
  "whatsapp_login",
  "cron",
  "gateway",
  "nodes",
]);

export function isOwnerOnlyToolName(name: string): boolean {
  return OWNER_ONLY_TOOL_NAME_FALLBACKS.has(normalizeToolName(name));
}
