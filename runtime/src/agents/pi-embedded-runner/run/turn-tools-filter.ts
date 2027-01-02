/**
 * The per-turn tools filter at the attempt site, and what it answers when the
 * tools phase handed over nothing.
 *
 * The `tools` phase of `before_prompt_build` gathers the visibility inputs and
 * the runtime decides from them (`tools/policy/turn-allow-list.ts`). When no
 * inputs arrive the answer used to be "no filter": every tool the attempt
 * built. Three roads lead there, and none of them passes through a catch that
 * knows whose turn it is:
 *
 *   - a handler that throws is caught by the hook runner itself, which the
 *     gateway builds with `catchErrors: true`, so the runner resolves without
 *     that handler's result;
 *   - a runner that rejects is caught by `resolvePromptBuildHookResult`, which
 *     answers an object with no inputs in it;
 *   - a runner with no `before_prompt_build` hook never asks at all.
 *
 * For the operator's own chat "no filter" is a degraded turn and stays that
 * way. For a turn somebody else drives it WIDENED: a visitor on a public link
 * was handed the whole jail floor, the seven withheld tools included (the
 * public endpoint review's note N5). The tools phase's own failure arm could
 * not help, because on the first two roads it never ran or its answer was
 * dropped on the way.
 *
 * So a turn another party drives fails CLOSED here, at the one site every road
 * reaches: no tool at all, logged by the caller. That is narrower than the
 * decider would have been, on purpose: with the inputs gone nothing in hand
 * says which tools this party may have, and the reply still goes out as text.
 */

import { resolveA2aHostedAdmission } from "../../../a2a/conversation/hosted-turn.js";
import { getSessionEntry, resolveStorePath } from "../../../config/sessions.js";
import { mergeBeforePromptBuildToolsFilter } from "../../../plugins/hooks.js";
import type { PluginHookBeforePromptBuildResult } from "../../../plugins/types.js";
import { resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import type { InputProvenanceKind } from "../../../sessions/input-provenance.js";
import { turnIsInside } from "../../../sessions/message-origin.js";
import { type AgentJailStatus, readAgentJailStatus } from "../../policy/local-resource-principal.js";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../../policy/system-agents.js";
import { isSidekickVoiceTurn } from "../../prompt/sidekick-lines.js";
import { senderIsRemotePeer } from "../../session-owner-authority.js";
import { insideSessionPassesOn, storedOwnerMarkCounts } from "../../tools/policy/inside-session.js";
import { LEAN_TOOL_KERNEL } from "../../tools/policy/lean-tool-kernel.js";
import { readHeldRunTurnOrigin } from "../../turn-origin.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

export type TurnToolsFilter = PluginHookBeforePromptBuildResult["tools"];

/** Whose turn made a missing tools phase fail closed. */
export type TurnToolsFailClosed =
  | "public_link"
  | "connection_chat"
  | "remote_peer"
  | "jailed"
  | "jail_unknown"
  | "outside_turn";

/**
 * The allow list of a turn that failed closed: one name that is no tool's.
 *
 * NOT AN EMPTY LIST. An empty allow list from the decider means "no filter"
 * (`resolveTurnAllowList`), the trap `OPEN_TURN_NOT_SANDBOXED_ALLOW` names; a
 * list naming nothing real filters every tool out. Its own name, so the
 * attempt's dropped-name line says why.
 */
export const TOOLS_PHASE_FAILED_CLOSED_ALLOW: readonly string[] = ["@tools-phase:failed_closed"];

/**
 * The allow list of a turn whose decider answered with no tool at all and that
 * must not be widened: a jailed agent's, or one an outsider sent. Like the
 * sentinel above it names no tool, so it filters every tool out, and its own
 * name says why in the attempt's dropped-name line.
 */
export const EMPTY_DECISION_FAILED_CLOSED_ALLOW: readonly string[] = ["@tools-decision:empty_failed_closed"];

/**
 * What a turn gets when the tools phase handed over inputs and the decider
 * still answered with no tool at all.
 *
 * That answer used to mean "no filter": every tool the attempt built went out
 * in full, nothing deferred. An agent whose policy grants tools gets it only
 * when the policy read found nothing for it, such as an agent created on a
 * running gateway that a stale config cache did not know (mai, 2026-11-10: 91
 * schemas on every call). An agent whose policy is `deny: ["*"]` gets it on
 * every turn by design, and the inputs cannot tell it from an agent the read
 * did not find, since both read as `deny: ["*"]`; construction has built it
 * nothing, so the kernel below adds nothing to it. Construction also bounds
 * what was built to the agent's policy and the jail, so "no filter" cost
 * tokens rather than access, but on an outsider's turn it also skipped the
 * narrowing the decider applies for them.
 *
 * Who sent the turn decides, by the rule pins uses (`turnOriginIsOperator`,
 * `agents/pins/turn-origin-is-operator.ts`):
 *
 *  - `failed_closed`: a jailed agent, a chat another instance opened (a public
 *    link, a connection chat), or a turn an outsider sent (a channel contact
 *    who is not the owner, an app on the API, a remote peer that is not the
 *    operator's own harness, and a hook or cron run, which carries the owner
 *    flag with no resolver behind it). No tool and no deferred universe; the
 *    reply still goes out as text.
 *  - `unfiltered`: Engram and passthrough, whose surfaces are clamped where
 *    they are built and have no kernel to fall back to. Passthrough answers
 *    this for any sender outside a jail or a hosted chat: it is a bare relay
 *    built with no tool of its own, its callers are apps on the API, which are
 *    never inside, and its decision is empty on every request by design, so
 *    failing it closed would withhold only the LSP bundle tools that ride its
 *    turns, and warn on every call. Engram answers it only from inside.
 *  - `kernel`: an ordinary agent on a turn from inside the installation (the
 *    operator, a teammate session, a timer, a notice, a job's callback, the
 *    system). The lean kernel, so it can still search and load; the caller
 *    says so in the log.
 *
 * The jail and hosted-chat checks come first, and the sender's check before
 * Engram, so no agent id that owns tools can widen an outsider's turn.
 */
export type EmptyToolDecision = "failed_closed" | "unfiltered" | "kernel";

export function classifyEmptyToolDecision(params: {
  inputs: Pick<NonNullable<PluginHookBeforePromptBuildResult["toolVisibilityInputs"]>, "agentId" | "isSandbox">;
  failClosed: TurnToolsFailClosed | null;
  /** `turnOriginIsOperator` for this turn. */
  fromInside: boolean;
}): EmptyToolDecision {
  if (params.failClosed !== null || params.inputs.isSandbox) {
    return "failed_closed";
  }
  if (params.inputs.agentId === PASSTHROUGH_AGENT_ID) {
    return "unfiltered";
  }
  if (!params.fromInside) {
    return "failed_closed";
  }
  if (params.inputs.agentId === ENGRAM_AGENT_ID) {
    return "unfiltered";
  }
  return "kernel";
}

/**
 * The names a turn may dispatch beyond its tool list: the decider's
 * dispatchable set (its kernel and what the session has loaded), cut to what
 * this run built and to the turn's deny. None on a turn whose empty decision
 * failed closed: there the kernel is empty, but a session's earlier loads can
 * still be in the dispatchable set, and dispatching them would undo the answer.
 */
export function resolveTurnDispatchExtras(params: {
  dispatchable: readonly string[] | undefined;
  emptyToolDecision: EmptyToolDecision | undefined;
  runToolNames: readonly string[];
  deny: readonly string[] | undefined;
}): string[] {
  if (!params.dispatchable || params.emptyToolDecision === "failed_closed") {
    return [];
  }
  const built = new Set(params.runToolNames);
  const denied = new Set(params.deny ?? []);
  return params.dispatchable.filter((name) => built.has(name) && !denied.has(name));
}

/**
 * The jail status a turn's tools are built by. `unknown` (the registry cannot be
 * read and its last good read does not name the agent: `readAgentJailStatus`)
 * fails closed for every turn but the operator's own: the owner flag AND an
 * operator origin. That turn keeps the tools of a non-jailed agent, and the
 * caller logs a warning (a trusted agent's power is not a hole to close).
 */
export function jailStatusForTurn(params: {
  jailStatus: AgentJailStatus;
  senderIsOwner?: boolean;
  fromInside?: boolean;
}): AgentJailStatus {
  return params.jailStatus === "unknown" && params.senderIsOwner === true && params.fromInside === true
    ? "not_jailed"
    : params.jailStatus;
}

/**
 * Must this turn fail closed if the tools phase hands over no inputs, or the
 * decider answers with no tool? Null when neither the chat nor the peer says
 * so: with no inputs the old answer, no filter, then stands, and an empty
 * decision is left to who sent the turn (`classifyEmptyToolDecision`).
 *
 * A hosted chat answers by the chat, whoever typed this turn: the same narrow
 * reading `a2a/open/turn.ts` gives the tool list, and a store that will not
 * read counts as a public link's. A remote peer answers by the turn, wherever
 * it lands, unless the operator's own harness is acting for them.
 *
 * Asked only when the inputs are missing or the decision is empty, so the
 * other turns pay nothing.
 */
export function resolveTurnToolsFailClosed(params: {
  sessionKey?: string;
  agentId?: string;
  inputProvenanceKind?: InputProvenanceKind;
  senderIsOwner?: boolean;
  /** `readAgentJailStatus(agentId)` when already read by the caller; resolved from `agentId` / `sessionKey` otherwise. */
  jailStatus?: AgentJailStatus;
  /** `turnOriginIsOperator(runId)` for this turn; when explicitly `false`, non-passthrough outside turns fail closed. */
  fromInside?: boolean;
}): TurnToolsFailClosed | null {
  const admission = resolveA2aHostedAdmission(params.sessionKey);
  if (admission) {
    return admission.kind === "connection" ? "connection_chat" : "public_link";
  }
  if (senderIsRemotePeer(params.inputProvenanceKind) && params.senderIsOwner !== true) {
    return "remote_peer";
  }
  const agentId =
    params.agentId?.trim() || (params.sessionKey ? resolveAgentIdFromSessionKey(params.sessionKey) : undefined);
  const jailStatus = jailStatusForTurn({
    jailStatus:
      params.jailStatus ?? (agentId ? readAgentJailStatus(agentId, { sessionKey: params.sessionKey }) : "not_jailed"),
    senderIsOwner: params.senderIsOwner,
    fromInside: params.fromInside,
  });
  if (jailStatus === "unknown") {
    return "jail_unknown";
  }
  if (jailStatus === "jailed") {
    return "jailed";
  }
  if (params.fromInside === false && agentId !== PASSTHROUGH_AGENT_ID) {
    return "outside_turn";
  }
  return null;
}

/**
 * The turn's tools filter. The decider's allow list when the tools phase
 * handed over inputs, and what `classifyEmptyToolDecision` says when that list
 * is empty; otherwise the plain `tools` filters other plugins returned,
 * narrowed to nothing when `failClosed` names whose turn this is.
 *
 * Plain `tools` filters keep their contract throughout: allow intersects and
 * deny unions, through the same merge the hook runner applies.
 */
export function resolveTurnToolsFilter(params: {
  toolsPhaseResult: Pick<PluginHookBeforePromptBuildResult, "tools" | "toolVisibilityInputs"> | undefined;
  /** The decider's kernel for this turn; absent when there were no inputs. */
  decidedAllow: readonly string[] | undefined;
  failClosed: TurnToolsFailClosed | null;
  /** `turnOriginIsOperator` for this turn, read only when the decision is empty; absent counts as outside. */
  fromInside?: boolean;
}): TurnToolsFilter {
  const pluginTools = params.toolsPhaseResult?.tools;
  const inputs = params.toolsPhaseResult?.toolVisibilityInputs;
  if (!inputs) {
    return params.failClosed
      ? mergeBeforePromptBuildToolsFilter({ allow: [...TOOLS_PHASE_FAILED_CLOSED_ALLOW] }, pluginTools)
      : pluginTools;
  }
  if (params.decidedAllow && params.decidedAllow.length > 0) {
    return mergeBeforePromptBuildToolsFilter({ allow: [...params.decidedAllow] }, pluginTools);
  }
  switch (
    classifyEmptyToolDecision({
      inputs,
      failClosed: params.failClosed,
      fromInside: params.fromInside === true,
    })
  ) {
    case "failed_closed":
      return mergeBeforePromptBuildToolsFilter({ allow: [...EMPTY_DECISION_FAILED_CLOSED_ALLOW] }, pluginTools);
    case "unfiltered":
      return pluginTools;
    case "kernel":
      return mergeBeforePromptBuildToolsFilter({ allow: [...LEAN_TOOL_KERNEL] }, pluginTools);
  }
}

/**
 * Apply the turn's filter to the tools the attempt built.
 *
 * With an allow list the tools come out in ALLOW-LIST order, not registry
 * order: the list starts with the role defaults, so the base prefix stays at
 * the same positions across every session of the agent and the prompt-prefix
 * cache stays hot (tiered-tools-visibility). Names in the list with no tool
 * behind them come back in `droppedFromAllow`, for the caller to report rather
 * than drop silently.
 */
export function applyTurnToolsFilter<T extends { name: string }>(
  tools: T[],
  filter: TurnToolsFilter,
): { tools: T[]; droppedFromAllow: string[] } {
  if (!filter) {
    return { tools, droppedFromAllow: [] };
  }
  const denySet = new Set(filter.deny ?? []);
  if (!filter.allow) {
    return { tools: tools.filter((t) => !denySet.has(t.name)), droppedFromAllow: [] };
  }
  const toolByName = new Map(tools.map((t) => [t.name, t]));
  const seen = new Set<string>();
  const filtered: T[] = [];
  const droppedFromAllow: string[] = [];
  for (const name of filter.allow) {
    if (seen.has(name) || denySet.has(name)) {
      continue;
    }
    const t = toolByName.get(name);
    if (t) {
      filtered.push(t);
      seen.add(name);
    } else {
      droppedFromAllow.push(name);
    }
  }
  return { tools: filtered, droppedFromAllow };
}

export function shouldDeclareOwnerOnlyDeferred(
  params: Pick<
    EmbeddedRunAttemptParams,
    | "senderIsOwner"
    | "telephonyTurn"
    | "sessionKey"
    | "messageProvider"
    | "messageChannel"
    | "inputProvenance"
    | "runId"
  > & {
    agentId: string;
    supportsDeferredToolUniverse: boolean;
    disabled: boolean;
    sandboxed: boolean;
    configStore?: string;
    passesOn?: (sessionKey: string) => boolean;
  },
): boolean {
  try {
    if (
      params.senderIsOwner === true ||
      !params.supportsDeferredToolUniverse ||
      params.disabled ||
      params.sandboxed ||
      params.telephonyTurn === true ||
      params.inputProvenance?.kind === "external_user" ||
      Boolean(params.inputProvenance?.app) ||
      !params.sessionKey
    ) {
      return false;
    }
    if (readAgentJailStatus(params.agentId, { sessionKey: params.sessionKey }) !== "not_jailed") {
      return false;
    }
    if (
      isSidekickVoiceTurn({
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        messageProvider: params.messageProvider ?? undefined,
        channelId: params.messageChannel ?? params.messageProvider ?? undefined,
      })
    ) {
      return false;
    }
    const held = readHeldRunTurnOrigin(params.runId);
    if (!held || !turnIsInside(held) || held.sessionRefused === true) {
      return false;
    }
    const entry = getSessionEntry(resolveStorePath(params.configStore, { agentId: params.agentId }), params.sessionKey);
    return (
      storedOwnerMarkCounts(params.sessionKey, entry) && (params.passesOn ?? insideSessionPassesOn)(params.sessionKey)
    );
  } catch {
    return false;
  }
}
