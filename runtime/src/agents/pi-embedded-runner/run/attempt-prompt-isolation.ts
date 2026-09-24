import type { PromptOptions } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { EngramPromptBuildResolution } from "../../../engram/prompt-boundary.js";
import { isEngramAgentId } from "../../../engram/runtime-policy.js";
import { inputProvenanceAllowsCommands, type InputProvenance } from "../../../sessions/input-provenance.js";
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
  agent: ReplyTimeAgent;
}): (() => void) | undefined {
  if (isEngramAgentId(params.agentId)) {
    return undefined;
  }
  // In the operator's zone, except for a sandboxed agent or a chat another
  // instance started, which keep UTC (`operatorTimeZoneForTurn`).
  return installAgentReplyTimeContext({
    agent: params.agent,
    timeZone: operatorTimeZoneForTurn({ agentId: params.agentId, sessionKey: params.sessionKey }),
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

export async function injectAttemptInboundSystemContext(params: {
  agentId: string | undefined;
  inboundSystemContext: string | undefined;
  resumeFailedTurn: boolean | undefined;
  session: InboundContextSession;
}): Promise<boolean> {
  if (isEngramAgentId(params.agentId) || !params.inboundSystemContext || params.resumeFailedTurn) {
    return false;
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
