/**
 * Whether a user row draws as the operator's own bubble, with its footer row under it (the time and the actions), where
 * the thread layout can stand a chip for the messages between agents that came after it (`lib/thread-layout`). A user
 * row is many things besides: a caller's words, a card for a runtime marker, a teammate's message, a row drawn as
 * nothing. Each of those is an early return in `UserMessage`'s cascade, and none has that footer.
 *
 * The same checks as the cascade makes before its bubbles: any one of them holding is a row with no bubble. The two
 * command echoes the cascade hides are defined here and used there. Pinned against the component itself by
 * `operator-bubble.test.tsx`.
 */
import { parseGatewayRestartMarker } from "@/components/chat/GatewayRestartCard";
import { parseInboundFlowMessageMarker } from "@/components/chat/InboundFlowMessageCard";
import { parseInternalTaskCompletionMarker } from "@/components/chat/InternalTaskCompletionCard";
import { parseJobCancelledMarker } from "@/components/chat/JobCancelledCard";
import { parseJobNeedsInputMarker } from "@/components/chat/JobNeedsInputCard";
import { parseTaskEventMarker } from "@/components/chat/TaskEventCard";
import { parseToolsLoadedMarker } from "@/components/chat/ToolsLoadedCard";
import { parseUserPromptResponse } from "@/components/chat/UserPromptResponseCard";
import { parseWebPageReplyMarker } from "@/components/chat/WebPageReplyCard";
import { parseWorkerRuntimeNotice } from "@/components/chat/WorkerRuntimeNoticeCard";
import { parseWorkerTaskInitMarker } from "@/components/chat/WorkerTaskInitCard";
import { isCompactionRequestText } from "@/components/chat/CompactionRunningIndicator";
import { cardAnswerEntry } from "@/components/ui-cards/chat/uiResponseEntry";
import { isA2AAnnounceStepText } from "./a2a-control";
import { extractMessageText, getUserContentParts } from "./message-helpers";
import { isSystemOriginatedMessage } from "./smart-text";

/** A `/model` command echo: the model switch is its own divider. */
export function isModelCommandEcho(text: string): boolean {
  return /^\s*\/model(\s+\S+)?\s*$/.test(text);
}

/**
 * The voice warm-up directive injected when a call is being prepared (it loads the voice skill before the caller
 * speaks): a runtime instruction, not the operator's words. The session-delivery layer may stamp a leading
 * `[<timestamp>] `, so the marker is matched after an optional one.
 */
export function isVoiceWarmupDirective(text: string): boolean {
  return /^\s*(?:\[[^\]]*\]\s*)?\[\[oc:voice-warmup\]\]/.test(text);
}

type UserRow = { content: unknown; metadata?: { custom?: Record<string, unknown> } | undefined };

/** The row's words as the cascade reads them. */
export function userRowText(content: unknown): string {
  return typeof content === "string" ? content : extractMessageText(getUserContentParts(content as never));
}

export function drawsOperatorBubble(row: UserRow): boolean {
  const custom = row.metadata?.custom ?? {};
  const text = userRowText(row.content);
  const marker = [
    isCompactionRequestText,
    (words: string) => cardAnswerEntry(words, custom),
    parseUserPromptResponse,
    parseWorkerTaskInitMarker,
    parseWorkerRuntimeNotice,
    isModelCommandEcho,
    isVoiceWarmupDirective,
    parseToolsLoadedMarker,
    parseTaskEventMarker,
    parseJobCancelledMarker,
    parseGatewayRestartMarker,
    parseInboundFlowMessageMarker,
    parseJobNeedsInputMarker,
    parseWebPageReplyMarker,
    parseInternalTaskCompletionMarker,
    isA2AAnnounceStepText,
  ].some((test) => Boolean(test(text)));
  if (marker) return false;
  // Someone other than the operator, whatever the words: a caller, a teammate, an agent or person from outside, another
  // session of this installation, a local source.
  if (custom.caller || custom.teamChat || custom.remotePeer || custom.interSession || custom.localSource) return false;
  return !isSystemOriginatedMessage(row.content as never);
}
