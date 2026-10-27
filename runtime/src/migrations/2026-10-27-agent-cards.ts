/**
 * Give every local agent its own contact card, once (operator ruling,
 * 2026-10-27).
 *
 * WHY. An agent's name lived twice in its registration, `name` and
 * `identity.name`. The Agent page's rename wrote only `name`, so the UI showed
 * the new name while the prompt's Runtime footer, which preferred
 * `identity.name`, kept telling the agent the old one. The name now lives on
 * the agent's card (`flowdown/runtime/agent-card.ts`), and every reader reads
 * it there (`agents/agent-name.ts`).
 *
 * WHAT IT DOES. For each registered agent that is not an imported A2A agent
 * (whose name is still its share card's copy) and has no card, one card named
 * from the registration: `name`, else `identity.name`, else the default name
 * (an unnamed `main` is Ready), else the id. `name` wins when the two differ
 * because the Agent page rename, the one writer that set a single field, wrote
 * `name`: it is the newer of the two.
 *
 * ONCE. From here on every path that registers an agent makes its card, so
 * nothing checks again. The registration's two old fields stay on disk, unread,
 * so the build before this one still finds a name after a rollback.
 *
 * IDEMPOTENT. The contacts live in the orchestration store, outside the
 * runner's `1p.db` transaction, so each card is made in its own transaction
 * (`insertAgentCard`), which keeps an earlier card: a pass after an
 * interrupted one makes only the cards still missing.
 */

import { isImportedAgentEntry } from "../agents/agent-name.js";
import { defaultAgentName } from "../canon/default-names.js";
import { loadConfig as loadRuntimeConfig, type PlayerOneConfig } from "../config/config.js";
import { agentCardNameFromText, readAgentCardNames } from "../flowdown/runtime/agent-card-names.js";
import { ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { PlayerOneMigration } from "./types.js";

export const AGENT_CARDS_ID = "2026-10-27-agent-cards";

type AgentEntry = NonNullable<NonNullable<PlayerOneConfig["agents"]>["list"]>[number];

/** The name a card starts with, from what the registration held. */
export function legacyAgentName(entry: AgentEntry): string {
  const agentId = normalizeAgentId(entry.id);
  // `identity.name` is no longer in the config's types; this is its last reader.
  const identityName = (entry.identity as { name?: unknown } | undefined)?.name;
  return (
    agentCardNameFromText(entry.name) ??
    agentCardNameFromText(typeof identityName === "string" ? identityName : undefined) ??
    defaultAgentName(agentId) ??
    agentId
  );
}

/** The local agents with no card yet. */
function agentsWithoutCards(config: PlayerOneConfig): AgentEntry[] {
  const cards = readAgentCardNames();
  const seen = new Set<string>();
  const missing: AgentEntry[] = [];
  for (const entry of config.agents?.list ?? []) {
    const agentId = entry && typeof entry.id === "string" ? normalizeAgentId(entry.id) : "";
    if (!agentId || seen.has(agentId) || isImportedAgentEntry(entry)) {
      continue;
    }
    seen.add(agentId);
    if (!cards.has(agentId)) {
      missing.push(entry);
    }
  }
  return missing;
}

export function createAgentCardsMigration(deps: { loadConfig?: () => PlayerOneConfig } = {}): PlayerOneMigration {
  const load = deps.loadConfig ?? loadRuntimeConfig;
  return {
    id: AGENT_CARDS_ID,
    introducedIn: "4.0.14",
    kind: "boot-once",
    run: ({ log }) => {
      const made: string[] = [];
      for (const entry of agentsWithoutCards(load())) {
        const card = ensureAgentCard({ agentId: entry.id, name: legacyAgentName(entry) });
        made.push(`${normalizeAgentId(entry.id)}=${card.handle}`);
      }
      // The one journal line this move leaves: ids and handles, never names.
      log.info(`${AGENT_CARDS_ID}: ${made.length} agent card(s) made${made.length ? `: ${made.join(", ")}` : ""}`);
    },
    verify: () => agentsWithoutCards(load()).length === 0,
  };
}

export const migration: PlayerOneMigration = createAgentCardsMigration();
