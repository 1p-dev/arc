/**
 * Owner-only tool names: THE owner of "is this NAME dispatchable only in an
 * owner session".
 *
 * Two inputs, one answer:
 *
 *  - the static seed below: the names the runtime itself declares owner-only
 *    at construction (`ownerOnly: true` on its constructors) plus the
 *    WhatsApp extension's login tool. Seeded so the answer is right before
 *    any run has constructed them (a non-default agent never constructs
 *    `channel_pairing`, for instance);
 *  - the learned set: every name any constructed or registered tool declares
 *    with `ownerOnly: true`. Taught where the flag is already read --
 *    `applyOwnerOnlyToolPolicy` at dispatch (../../tool-policy.ts) and the
 *    boot probe that records plugin tools (../registry/catalog.ts
 *    `recordPluginTool`). The flag stays the declaration channel for a tool;
 *    this set is where the NAME-level question is answered.
 *
 * Consumers: dispatch (strip for a non-owner sender, wrap for the owner), the
 * plugin's `tools_load` (refuse up-front what dispatch would drop, instead of
 * persisting a name that returns "Tool not found" forever -- the 2026-06-30
 * oc_cron loop), the not-found classifier (`owner_only`, terminal) and the
 * alias-target check (never an alias target), all through
 * `player-one/plugin-sdk/tool-policy` where they are plugin code.
 *
 * The learned set lives on `resolveGlobalSingleton`: the plugin loader
 * evaluates every module behind a seam a second time, and a module-scoped Set
 * taught by the boot probe (plugin graph) would be invisible to dispatch (core
 * graph). owner-only.plugin-graph-singleton.test.ts proves the two share it.
 *
 * Registered name or canonical name both match: normalization strips the
 * historical `oc_` prefix and applies the alias table, which is what let the
 * oc_ rename silently disable a voice deny entry once -- do not compare raw
 * names against this set.
 */

import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { normalizeToolName } from "../../tool-policy-shared.js";

export const OWNER_ONLY_TOOL_NAME_FALLBACKS: ReadonlySet<string> = new Set<string>([
  "whatsapp_login",
  "cron",
  "gateway",
  "nodes",
  "connections",
  "channel_pairing",
  "channel_inbound",
  "webhook",
  // The operator's own display setting, on every agent including sandboxed
  // ones: only a turn the operator is driving may read or change it.
  "team_chat_display",
  // Links a Vault key to a memory account's address and raises billing cards:
  // the operator's own setup, from a turn the operator is driving.
  "memory_accounts",
  // Which accounts a coding harness may use, and the billing card to add one that
  // bills: the operator's own setup, from a turn the operator is driving.
  "harness_pools",
  // Lists or withdraws ordinary-agent paired-computer unsandboxed harness consent:
  // owner-only, strictly read-only or access-reducing.
  "harness_computer_consent",
  // Readies a coding harness: installs its CLI for good, writes the acp config and reads the accounts its list could
  // hold, the same reads harness_pools guards: the operator's own setup, from a turn the operator is driving.
  "harness_setup",
  // Every agent's deleted chats in every project, their restore, and the card to
  // empty them: the operator's own, from a turn the operator is driving.
  "trash",
  // The old session-recovery tools that trash, restore, delete or rewire chats, as `trash` does (`trash-turn-gate.ts`).
  // Normalised names: `oc_sessions_delete` and the rest register with the prefix.
  "sessions_delete",
  "sessions_restore_from_trash",
  "sessions_batch",
  "sessions_recover_all",
  "sessions_repoint",
  "sessions_adopt",
]);

const learnedOwnerOnlyToolNames = resolveGlobalSingleton(
  Symbol.for("player-one.tool-policy.owner-only-names"),
  () => new Set<string>(),
);

/**
 * Record that a tool declared itself owner-only (`ownerOnly: true`). Called
 * from the two sites that read the flag; idempotent.
 */
export function teachOwnerOnlyToolName(name: string): void {
  const normalized = normalizeToolName(name);
  if (normalized) {
    learnedOwnerOnlyToolNames.add(normalized);
  }
}

export function isOwnerOnlyToolName(name: string): boolean {
  const normalized = normalizeToolName(name);
  return OWNER_ONLY_TOOL_NAME_FALLBACKS.has(normalized) || learnedOwnerOnlyToolNames.has(normalized);
}
