import type { PromptOptions } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { EngramPromptBuildResolution } from "../../../engram/prompt-boundary.js";
import { isEngramAgentId } from "../../../engram/runtime-policy.js";
import { appendSystemEntryToSessionManager } from "../../../gateway/system-entry.js";
import { withoutOperatorDeviceEntries } from "../../../infra/sidekick-session-lines.js";
import type { PluginHookTranscriptSystemEntry } from "../../../plugins/types.js";
import { inputProvenanceAllowsCommands, type InputProvenance } from "../../../sessions/input-provenance.js";
import {
  isFailedRestartResumeMessage,
  isNonSandboxedAccountFailoverEntry,
  isOutsideTurnHiddenSystemEntry,
  redactFailedRestartResumeMessageForNonOwner,
} from "../../../sessions/owner-failure-redaction.js";
import { INBOUND_CONTEXT_CUSTOM_TYPE } from "../../../sessions/transcript-records.js";
import { prependBootstrapPromptWarning } from "../../bootstrap-budget.js";
import { operatorTimeZoneForTurn } from "../../prompt/operator-section.js";
import type { AttemptContextEngine } from "./attempt.context-engine-helpers.js";
import { installAgentReplyTimeContext } from "./reply-time-context.js";

type ReplyTimeAgent = Parameters<typeof installAgentReplyTimeContext>[0]["agent"];

type AttemptPluginObservation = {
  agentId: string | undefined;
  hasHook: () => boolean;
  invoke: () => Promise<unknown>;
  onError: (error: unknown) => void;
};

type InboundContextSession = {
  sessionManager?: { getBranch?: () => ReadonlyArray<unknown> };
  sendCustomMessage: (
    message: {
      customType: string;
      content: string;
      display: false;
      details: { source: "request_context" };
    },
    options: { triggerTurn: false },
  ) => Promise<unknown>;
};

export function resolveAttemptSystemPrompt(params: {
  engramPromptBuild: EngramPromptBuildResolution | null;
  buildOrdinary: () => string;
}): string {
  return params.engramPromptBuild?.systemPrompt ?? params.buildOrdinary();
}

export function resolveAttemptUserPrompt(params: {
  engramPromptBuild: EngramPromptBuildResolution | null;
  prompt: string;
  bootstrapWarningLines: string[];
  preserveExactPrompt?: string;
}): string {
  if (params.engramPromptBuild) {
    return params.prompt;
  }
  return prependBootstrapPromptWarning(params.prompt, params.bootstrapWarningLines, {
    preserveExactPrompt: params.preserveExactPrompt,
  });
}

/**
 * What the turn's prompt is handed to the agent library with.
 *
 * pi reads a prompt that STARTS with `/` as its own command before any model
 * sees it: an extension command, a `/skill:<name>` whose file it inlines from
 * the skill directories it discovers (`<workspace>/.agents/skills` and
 * `~/.agents/skills` among them), or a prompt template. A remote peer's text and
 * an app's text on /v1 are words (`inputProvenanceAllowsCommands`, #773 and the
 * ruling of 2026-09-24), so for their turn that layer is off and the model reads
 * exactly what they sent. Undefined, as before, for every other turn without
 * images, the operator's voice call on /v1 included.
 */
export function resolveAttemptPromptOptions(params: {
  inputProvenance: InputProvenance | undefined;
  images: NonNullable<PromptOptions["images"]>;
}): PromptOptions | undefined {
  const literal = !inputProvenanceAllowsCommands(params.inputProvenance);
  if (!literal && params.images.length === 0) {
    return undefined;
  }
  return {
    ...(params.images.length > 0 ? { images: params.images } : {}),
    ...(literal ? { expandPromptTemplates: false } : {}),
  };
}

export function resolveAttemptContextEngine(params: {
  agentId: string | undefined;
  contextEngine: AttemptContextEngine | undefined;
}): AttemptContextEngine | undefined {
  return isEngramAgentId(params.agentId) ? undefined : params.contextEngine;
}

export function shouldLoadAttemptPromptImages(params: {
  agentId: string | undefined;
  resumeFailedTurn: boolean | undefined;
  inputSystemEntry: unknown;
}): boolean {
  return !isEngramAgentId(params.agentId) && !params.resumeFailedTurn && !params.inputSystemEntry;
}

export function installAttemptReplyTimeContext(params: {
  agentId: string | undefined;
  sessionKey: string | undefined;
  telephonyTurn?: boolean;
  senderIsOwner?: boolean;
  agent: ReplyTimeAgent;
}): (() => void) | undefined {
  if (isEngramAgentId(params.agentId)) {
    return undefined;
  }
  // In the operator's zone, except where operator facts are withheld
  // (`operatorTimeZoneForTurn`).
  return installAgentReplyTimeContext({
    agent: params.agent,
    timeZone: operatorTimeZoneForTurn({
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      telephonyTurn: params.telephonyTurn,
      senderIsOwner: params.senderIsOwner,
    }),
  });
}

/**
 * Run observational plugin hooks only for ordinary agents. Engram handles
 * privileged Memory Space content, so neither hook discovery nor its payload
 * may cross this boundary.
 */
export function dispatchAttemptPluginObservation(params: AttemptPluginObservation): boolean {
  if (isEngramAgentId(params.agentId) || !params.hasHook()) {
    return false;
  }
  void params.invoke().catch(params.onError);
  return true;
}

/** Replaces failed restart-resume details with static restart copy while keeping array identity when unchanged. */
export function withoutFailedRestartResumeDetails<T>(messages: T[]): T[] {
  let changed = false;
  const next = messages.map((message) => {
    if (!isFailedRestartResumeMessage(message)) {
      return message;
    }
    const redacted = redactFailedRestartResumeMessageForNonOwner(message) as T;
    if (redacted !== message) {
      changed = true;
    }
    return redacted;
  });
  return changed ? next : messages;
}

/** Drops non-sandboxed `account-failover` rows from model history while keeping array identity when unchanged. */
export function withoutNonSandboxedAccountFailoverEntries<T>(messages: T[]): T[] {
  if (!messages.some((message) => isNonSandboxedAccountFailoverEntry(message))) {
    return messages;
  }
  return messages.filter((message) => !isNonSandboxedAccountFailoverEntry(message));
}

/** Drops outside-turn hidden system notices from model history while keeping array identity when unchanged. */
export function withoutOutsideTurnHiddenSystemEntries<T>(messages: T[]): T[] {
  if (!messages.some((message) => isOutsideTurnHiddenSystemEntry(message))) {
    return messages;
  }
  return messages.filter((message) => !isOutsideTurnHiddenSystemEntry(message));
}

/**
 * The history this turn's model starts from. For a turn that may not reach the
 * operator's paired devices (`sidekickEntriesHiddenFrom`, #810), replaces the
 * entries about them with a fixed placeholder of the same shape here, on the
 * transcript's own copy, because the sanitiser next turns them into plain
 * `[System message]` text with no type left to recognise. For non-owner or
 * sandboxed turns, also keeps failed restart-resume rows free of raw error
 * detail and omits pre-existing non-sandboxed `account-failover` rows that
 * name operator accounts directly. Otherwise the same array.
 */
export function resolveAttemptHistoryForTurn<T>(params: {
  messages: T[];
  sidekickEntriesHidden: boolean;
  sandboxed?: boolean;
  omitOutsideTurnNotices?: boolean;
}): T[] {
  const withoutDevices = params.sidekickEntriesHidden ? withoutOperatorDeviceEntries(params.messages) : params.messages;
  const withoutFailovers =
    params.sidekickEntriesHidden || params.sandboxed
      ? withoutNonSandboxedAccountFailoverEntries(withoutFailedRestartResumeDetails(withoutDevices))
      : withoutDevices;
  return params.omitOutsideTurnNotices ? withoutOutsideTurnHiddenSystemEntries(withoutFailovers) : withoutFailovers;
}

/**
 * Whether this turn is shown less than its session's whole history: entries about the operator's paired devices are
 * hidden from it (`resolveAttemptHistoryForTurn`) AND the history holds some. A compaction call reuses the whole
 * transcript's cache, so it is held back only then, never for a session whose turns may not reach the devices but
 * whose history holds no such entry: since the inside rule (#208) those sessions are written none, and they compact
 * as they did before (a hook's, a scheduled job's or an app's session, a group, a contact's chat).
 */
export function attemptHistoryHidesEntries(params: {
  messages: unknown[];
  sidekickEntriesHidden: boolean;
  sandboxed?: boolean;
  omitOutsideTurnNotices?: boolean;
}): boolean {
  return (
    (params.sidekickEntriesHidden || params.sandboxed === true || params.omitOutsideTurnNotices === true) &&
    resolveAttemptHistoryForTurn(params) !== params.messages
  );
}

type TranscriptEntryWriterParams = Parameters<typeof appendSystemEntryToSessionManager>[0];

/**
 * Write the typed system entries the prompt build asked for (the Sidekick
 * lines, `agents/prompt/sidekick-lines.ts`) ahead of the turn's own input.
 *
 * Through the LIVE session, like the request context below: `appendSystemEntry`
 * would open a second SessionManager and fork the parent chain mid-run. The
 * live agent gets the same messages, so this turn's model reads them in order,
 * [entries][context][turn], and a replay reads the same. Nothing is written for
 * a resumed turn, whose first attempt already wrote them, or for Engram, whose
 * prompt is isolated. The idempotency key is scoped to the run, so a retried
 * attempt of the same run finds its own entry and writes nothing twice.
 *
 * Returns how many were written. A failed write is logged, never thrown: a
 * missing Sidekick line is no reason to fail the operator's turn.
 */
export function persistAttemptTranscriptSystemEntries(params: {
  agentId: string | undefined;
  entries: readonly PluginHookTranscriptSystemEntry[] | undefined;
  resumeFailedTurn: boolean | undefined;
  runId: string;
  sessionManager: TranscriptEntryWriterParams["sessionManager"];
  agent: NonNullable<TranscriptEntryWriterParams["agent"]>;
  warn: (message: string) => void;
}): number {
  if (isEngramAgentId(params.agentId) || params.resumeFailedTurn || !params.entries?.length) {
    return 0;
  }
  let written = 0;
  for (const entry of params.entries) {
    const result = appendSystemEntryToSessionManager({
      sessionManager: params.sessionManager,
      agent: params.agent,
      type: entry.type,
      text: entry.text,
      ...(entry.rollupKey ? { rollupKey: entry.rollupKey } : {}),
      ...(entry.modelContextLimit !== undefined ? { modelContextLimit: entry.modelContextLimit } : {}),
      ...(entry.data ? { data: entry.data } : {}),
      idempotencyKey: `${params.runId}:${entry.idempotencyKey}`,
    });
    if (!result.ok || result.error) {
      params.warn(`transcript system entry ${entry.type} not written cleanly: ${result.error ?? "unknown error"}`);
    }
    if (result.ok) {
      written += 1;
    }
  }
  return written;
}

export async function injectAttemptInboundSystemContext(params: {
  agentId: string | undefined;
  inboundSystemContext: string | undefined;
  resumeFailedTurn: boolean | undefined;
  session: InboundContextSession;
}): Promise<boolean> {
  if (isEngramAgentId(params.agentId) || !params.inboundSystemContext || params.resumeFailedTurn) {
    return false;
  }
  const branch = (params.session.sessionManager?.getBranch?.() ?? []) as Array<Record<string, unknown>>;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const r = branch[i];
    if (
      r?.type === "custom_message" &&
      r.customType === INBOUND_CONTEXT_CUSTOM_TYPE &&
      r.content === params.inboundSystemContext
    ) {
      return false;
    }
    const m = r?.message as { role?: unknown; playerOneSystem?: unknown } | undefined;
    if (m && (m.role === "assistant" || (m.role === "user" && !m.playerOneSystem))) {
      break;
    }
  }
  await params.session.sendCustomMessage(
    {
      customType: INBOUND_CONTEXT_CUSTOM_TYPE,
      content: params.inboundSystemContext,
      display: false,
      details: { source: "request_context" },
    },
    { triggerTurn: false },
  );
  return true;
}
