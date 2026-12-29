/**
 * The one line a chat gets when its agent's type has changed since the chat
 * last ran: "This agent's type was changed from Worker to Coding. ...".
 *
 * A type change takes effect at a chat's next message, with other tools and
 * skills than the messages above it were answered with. Nothing else in the
 * chat says so, and an agent asked about its tools then explained the
 * difference wrongly. The person and the agent read the same words.
 *
 * The turn decides it, not the change: the type the chat was last told
 * (`systemPromptReport.agentType` on its row, or a newer line in its
 * transcript) is compared with the type now. So a change wakes no chat and
 * writes into no idle one, a change taken back before the next message says
 * nothing, and several changes say one thing. A chat with no type on record
 * is told nothing; its record starts with that turn. A chat on a coding
 * harness does not run through here.
 */

import { isChangeableAgentType } from "../../canon/agent-types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PluginHookTranscriptSystemEntry } from "../../plugins/types.js";
import { normalizeSystemEntryMeta } from "../../sessions/system-entry.js";
import { resolveAgentProfileId } from "../agent-profiles/resolve.js";
import { readAgentProfileRow } from "../agent-profiles/store.js";
import { AGENT_PROFILES, isAgentProfileId } from "../agent-profiles/table.js";
import { listAgentTypes } from "../agent-profiles/type-lists.js";
import { resolveAgentConfig } from "../agent-scope.js";
import { isRetainedAgentToolPolicy } from "../registry/provision-tool-policy.js";
import { listGroups } from "../tools/policy/agent-groups.js";
import { getAgentToolConfig } from "../tools/registry/agent-tool-config.js";

const log = createSubsystemLogger("prompt/agent-type");

/** `data.source` of the line; the chat page draws a system notice only for a source it lists. */
export const AGENT_TYPE_NOTICE_SOURCE = "agent-type";

/** Recorded in place of a profile for an agent whose tools were written by hand: the picker has no name for it. */
export const CUSTOM_AGENT_TYPE = "custom";

/**
 * The agent's type as a chat records it: its profile, or `custom`. Undefined
 * when it cannot be read. The row is read directly first, because
 * `resolveAgentProfileId` answers an unreadable row with a guess, and a chat
 * must not be told of a change that is only a failed read.
 */
export function readAgentTypeForChat(agentId: string, config: PlayerOneConfig | undefined): string | undefined {
  try {
    readAgentProfileRow(agentId);
    const profile = resolveAgentProfileId(agentId);
    const tools = config ? resolveAgentConfig(config, agentId)?.tools : undefined;
    const handWritten =
      tools !== undefined &&
      !getAgentToolConfig(agentId) &&
      isRetainedAgentToolPolicy(tools, agentId, profile === "public");
    return handWritten ? CUSTOM_AGENT_TYPE : profile;
  } catch (error) {
    log.warn(`the type of agent ${agentId} could not be read for its chat: ${formatErrorMessage(error)}`);
    return undefined;
  }
}

/** The type this chat's last run recorded, unless that run was of an earlier transcript. */
export function recordedAgentType(entry: SessionEntry | undefined, sessionId: string): string | undefined {
  const report = entry?.systemPromptReport;
  return report?.sessionId === sessionId ? report.agentType : undefined;
}

/**
 * The type the chat's newest line names, when that line is newer than `since`.
 * A run that wrote its line and ended before its record was saved leaves only
 * the line, and the next run must not say it again.
 */
function typeToldSince(messages: readonly unknown[], since: number): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { playerOneSystem?: unknown; timestamp?: unknown } | null | undefined;
    const meta = normalizeSystemEntryMeta(message?.playerOneSystem);
    if (meta?.type !== "system-notice" || meta.data?.source !== AGENT_TYPE_NOTICE_SOURCE) {
      continue;
    }
    const newer = typeof message?.timestamp === "number" && message.timestamp >= since;
    return newer && typeof meta.data.to === "string" ? meta.data.to : undefined;
  }
  return undefined;
}

/** A recorded type as the picker on the agent's Tools page names it, or undefined when it has no name there. */
function pickerLabel(type: string): string | undefined {
  const named = listAgentTypes().find((entry) => entry.id === type);
  if (named) {
    return named.label;
  }
  if (!isAgentProfileId(type) || type === "harness") {
    return undefined;
  }
  return listGroups().find((group) => group.id === AGENT_PROFILES[type].toolGroup)?.label;
}

/**
 * The line to write ahead of this turn's input, or undefined when the chat
 * has nothing to be told. Only a change to a type an agent can be moved to is
 * said; a move to another tool group is not.
 */
export function agentTypeLineEntry(params: {
  /** The agent's type now (`readAgentTypeForChat`). */
  current: string | undefined;
  /** The type on the chat's record (`recordedAgentType`), and when that record was made. */
  recorded: string | undefined;
  recordedAt: number | undefined;
  transcriptMessages: readonly unknown[];
}): PluginHookTranscriptSystemEntry | undefined {
  const { current, recorded } = params;
  if (!recorded || !isChangeableAgentType(current)) {
    return undefined;
  }
  const from = typeToldSince(params.transcriptMessages, params.recordedAt ?? 0) ?? recorded;
  if (from === current) {
    return undefined;
  }
  const fromLabel = pickerLabel(from);
  const change = `${fromLabel ? `from ${fromLabel} ` : ""}to ${pickerLabel(current)}`;
  return {
    type: "system-notice",
    text: `This agent's type was changed ${change}. Its tools and skills are different from here on.`,
    data: { source: AGENT_TYPE_NOTICE_SOURCE, from, to: current },
    idempotencyKey: `agent-type:${from}:${current}`,
  };
}
