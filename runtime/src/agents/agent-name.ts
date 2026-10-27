/**
 * An agent's name, for every reader: the roster, the prompt's Runtime footer,
 * notices, approvals, channel prefixes and shares (operator ruling,
 * 2026-10-27).
 *
 * WHERE IT LIVES. A local agent's name is its contact card's
 * (`flowdown/runtime/agent-card-names.ts`). The registration's `name` and
 * `identity.name` are no longer read for one: they were two copies of the
 * same fact, and a rename that wrote only one of them left the UI saying one
 * name and the agent believing another. An imported A2A agent has no card
 * yet; its name is still the copy of the other side's share card kept in its
 * registration's `name`.
 *
 * WHEN THERE IS NONE. The default name (an unnamed `main` is Ready), else the
 * id. Every agent has a name to show, so readers never branch on its absence.
 */

import { resolveAgentExecutionKind } from "../canon/agent-execution-kind.js";
import { defaultAgentName } from "../canon/default-names.js";
import { type AgentCardName, readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { normalizeAgentId } from "../routing/session-key.js";

/** What naming reads of an agent's registration. */
type NamedEntry = { id?: string; name?: string; runtime?: { type?: unknown } | null };

/** Any config that carries the roster: the runtime's own, or a narrower view of it. */
type RosterConfig = { agents?: { list?: ReadonlyArray<NamedEntry | null | undefined> } };

function findEntry(cfg: RosterConfig, agentId: string): NamedEntry | undefined {
  const list = cfg.agents?.list;
  return Array.isArray(list)
    ? (list.find((entry) => entry && normalizeAgentId(entry.id) === agentId) ?? undefined)
    : undefined;
}

/** True for an agent another instance shares with this one: its name is not on a card here. */
export function isImportedAgentEntry(entry: Pick<NamedEntry, "runtime"> | undefined): boolean {
  return Boolean(entry) && resolveAgentExecutionKind(entry?.runtime) === "a2a";
}

type NameSources = {
  agentId: string;
  entry?: Pick<NamedEntry, "name" | "runtime">;
  card?: AgentCardName;
};

/**
 * A name the agent has, never its id: its card's, an imported agent's share
 * card copy, or the default (Ready for main). Undefined for an agent with none,
 * for the readers that must not show an id as a name (a message sent to
 * another instance, a share notice).
 */
export function ownAgentNameFrom(params: NameSources): string | undefined {
  const agentId = normalizeAgentId(params.agentId);
  if (isImportedAgentEntry(params.entry)) {
    return params.entry?.name?.trim() || undefined;
  }
  return params.card?.name ?? defaultAgentName(agentId);
}

/**
 * The name from what the caller already holds: the agent's entry (if any) and
 * its card (if any), else its id. Pure, so the roster can read every card in
 * one query and answer each agent without another.
 */
export function agentNameFrom(params: NameSources): string {
  return ownAgentNameFrom(params) ?? normalizeAgentId(params.agentId);
}

function sourcesFor(cfg: RosterConfig, agentId: string): NameSources {
  const id = normalizeAgentId(agentId);
  const entry = findEntry(cfg, id);
  return { agentId: id, entry, card: isImportedAgentEntry(entry) ? undefined : readAgentCardName(id) };
}

/** The agent's name: its card's, an imported agent's share card copy, else the default or the id. */
export function resolveAgentName(cfg: RosterConfig, agentId: string): string {
  return agentNameFrom(sourcesFor(cfg, agentId));
}

/**
 * A name somebody gave the agent: its card's, or an imported agent's share
 * card copy. No default and no id, for a channel's `auto` response prefix
 * and its mention patterns, which an agent nobody named does not get.
 */
export function resolveGivenAgentName(cfg: RosterConfig, agentId: string): string | undefined {
  const sources = sourcesFor(cfg, agentId);
  return isImportedAgentEntry(sources.entry) ? sources.entry?.name?.trim() || undefined : sources.card?.name;
}

/** `resolveAgentName` without the id fallback: undefined for an agent with no name. */
export function resolveOwnAgentName(cfg: RosterConfig, agentId: string): string | undefined {
  return ownAgentNameFrom(sourcesFor(cfg, agentId));
}
