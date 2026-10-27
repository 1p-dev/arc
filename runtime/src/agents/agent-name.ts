/**
 * An agent's name, for every reader: the roster, the prompt's Runtime footer,
 * notices, approvals, channel prefixes and shares (operator rulings,
 * 2026-10-27).
 *
 * WHERE IT LIVES. Every agent's name is its contact card's
 * (`flowdown/runtime/agent-card-names.ts`), local or imported over A2A. The
 * registration's `name` and `identity.name` are no longer read for one: they
 * were two copies of the same fact, and a rename that wrote only one of them
 * left the UI saying one name and the agent believing another. An imported
 * agent's card starts with its share card's name and is renamed by Refresh
 * card (`a2a/pairing/register-imported.ts`).
 *
 * WHEN THERE IS NONE. The default name (an unnamed `main` is Ready), else the
 * id. Every agent has a name to show, so readers never branch on its absence.
 *
 * `cfg` is kept on the resolvers because the plugin runtime and every caller
 * hand it in; the card is keyed on the agent id alone.
 */

import { resolveAgentExecutionKind } from "../canon/agent-execution-kind.js";
import { defaultAgentName } from "../canon/default-names.js";
import { type AgentCard, readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { normalizeAgentId } from "../routing/session-key.js";

/** Any config that carries the roster: the runtime's own, or a narrower view of it. */
type RosterConfig = { agents?: { list?: ReadonlyArray<unknown> } };

/** True for an agent another instance shares with this one (its card is `external`). */
export function isImportedAgentEntry(entry: { runtime?: { type?: unknown } | null } | undefined): boolean {
  return Boolean(entry) && resolveAgentExecutionKind(entry?.runtime) === "a2a";
}

type NameSources = { agentId: string; card?: Pick<AgentCard, "name"> };

/**
 * A name the agent has, never its id: its card's, or the default (Ready for
 * main). Undefined for an agent with none, for the readers that must not show
 * an id as a name (a message sent to another instance, a share notice).
 */
export function ownAgentNameFrom(params: NameSources): string | undefined {
  return params.card?.name ?? defaultAgentName(normalizeAgentId(params.agentId));
}

/**
 * The name from the card the caller already holds (if any), else the default
 * or the id. Pure, so the roster can read every card in one query and answer
 * each agent without another.
 */
export function agentNameFrom(params: NameSources): string {
  return ownAgentNameFrom(params) ?? normalizeAgentId(params.agentId);
}

function sourcesFor(agentId: string): NameSources {
  const id = normalizeAgentId(agentId);
  return { agentId: id, card: readAgentCardName(id) };
}

/** The agent's name: its card's, else the default or the id. */
export function resolveAgentName(_cfg: RosterConfig, agentId: string): string {
  return agentNameFrom(sourcesFor(agentId));
}

/**
 * A name somebody gave the agent: its card's. No default and no id, for a
 * channel's `auto` response prefix and its mention patterns, which an agent
 * nobody named does not get.
 */
export function resolveGivenAgentName(_cfg: RosterConfig, agentId: string): string | undefined {
  return sourcesFor(agentId).card?.name;
}

/**
 * A name as the prompt's Runtime footer prints it, inside a code span: a
 * backtick would close the span and could fake the footer's other fields
 * (review, 2026-10-27), so it is shown as a quote.
 */
export function runtimeFooterAgentName(name: string): string {
  return name.replace(/`/gu, "'");
}

/** `resolveAgentName` without the id fallback: undefined for an agent with no name. */
export function resolveOwnAgentName(_cfg: RosterConfig, agentId: string): string | undefined {
  return ownAgentNameFrom(sourcesFor(agentId));
}
