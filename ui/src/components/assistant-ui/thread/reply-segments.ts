// What a reply puts on screen, as segments: its words, media and cards, in order. Pure: the card draws them
// (`AssistantMessage.tsx`), and the thread layout asks the same function whether a reply has anything to read
// (`thread-layout-rows.ts`), so the two cannot disagree about which replies are empty.

import type { MessageState } from "@assistant-ui/react";
import { extractTeammateReplyFromToolResult } from "@/components/chat/TeamChatMessageCard";
import { a2aCopyBoxesFromToolResult, type A2aToolCopyBox } from "@/lib/a2a-copy-box";
import { readTodoCallList } from "@/components/chat/todo-state";
import { todoCallRenderKey } from "@/components/chat/todo-visibility";
import { isConsoleTool, splitProgressNotes } from "@/lib/progress-entries";
import { readUiId } from "@/components/ui-cards/chat/UiCardEntry";
import { readShownTeamId, TEAM_LIST_TOOL } from "@/components/team-view/team-show-result";
import { makeMediaKeyer, type UserContentPart } from "./message-helpers";

export type Segment =
  | { kind: "text"; key: string; text: string }
  /** A light rule between two messages of the same reply (operator, 2026-09-05). */
  | { kind: "divider"; key: string }
  | { kind: "media"; key: string; parts: UserContentPart[] }
  /** A todo list, with its name where it has one. A list the person is not shown is no segment. */
  | { kind: "todo"; key: string; renderKey: string; toolCallId?: string; list?: string; result: unknown; isRunning: boolean }
  /** An old `user_prompt` call from history, drawn read-only. */
  | { kind: "user-prompt"; key: string; args: Record<string, unknown>; result: unknown }
  /** An agent card (`ui_show`), drawn by the ui-cards mount (private-repo/1p/plans/ui-cards/details/build-seams.md S7). */
  | { kind: "ui-card"; key: string; toolCallId?: string; args: Record<string, unknown>; result: unknown; isRunning: boolean }
  /** A team `team_list` showed in the chat (`show: "chat"`), drawn live under the call. */
  | { kind: "team-view"; key: string; teamId: string }
  | { kind: "console"; key: string; command: string; result: unknown; isRunning: boolean }
  | { kind: "team-reply"; key: string; sessionKey: string; reply: string }
  /** A link, code or address the connections tool handed the person to copy. */
  | { kind: "a2a-copy"; key: string; box: A2aToolCopyBox }
  | { kind: "subagent"; key: string; sessionKey: string; agentId?: string; isRunning: boolean };

/**
 * The spawned helper's `sessionKey` + `agentId`, from the spawn call's args
 * (the canonical key passed in by the parent) or, failing that, from the
 * `childSessionKey` in its JSON result.
 */
function readSpawnedSubagent(
  args: Record<string, unknown>,
  result: unknown,
): { sessionKey: string; agentId?: string } | null {
  let sessionKey = typeof args.sessionKey === "string" ? args.sessionKey : undefined;
  const agentId = typeof args.agentId === "string" ? args.agentId : undefined;
  if (!sessionKey && result) {
    try {
      const parsed =
        typeof result === "string" ? JSON.parse(result) : (result as { childSessionKey?: string });
      if (parsed && typeof parsed.childSessionKey === "string") sessionKey = parsed.childSessionKey;
    } catch {
      /* ignore */
    }
  }
  return sessionKey ? { sessionKey, agentId } : null;
}

/** What a part of a reply is read for. The thread's own part types are a union; this is what the loop below asks of each. */
type ReplyPart = {
  type: string;
  text: string;
  image?: unknown;
  data?: unknown;
  mimeType?: unknown;
  url?: unknown;
  toolName: string;
  toolCallId?: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
  messageStart?: true;
};

/**
 * The segments of a reply, from its content. `isRunning` only marks the cards that are still working (a todo list, a
 * helper); it never changes whether a segment exists.
 */
export function buildReplySegments(
  content: MessageState["content"],
  { messageId, isRunning }: { messageId: string; isRunning: boolean },
): Segment[] {
  const segments: Segment[] = [];
  let proseTextIndex = 0;
  let mediaIndex = 0;
  let todoIndex = 0;
  let promptIndex = 0;
  let cardIndex = 0;
  let dividerIndex = 0;
  const audioSourceOccurrences = new Map<string, number>();
  const mediaSegmentKey = makeMediaKeyer();
  // A further message of the same reply is separated from what is already
  // on screen by a light rule, drawn before its first visible content (a
  // message of steps alone puts nothing on screen and draws none). After a
  // card the words run on with no rule: the card is part of the reply
  // (private-repo/1p/plans/ui-cards/decisions/2026-oct/01-scope-and-standard.md 47).
  let dividerPending = false;
  const push = (segment: Segment) => {
    if (dividerPending) {
      const last = segments[segments.length - 1]?.kind;
      if (last !== "ui-card" && last !== "team-view") segments.push({ kind: "divider", key: `divider:${dividerIndex}` });
      dividerIndex += 1;
      dividerPending = false;
    }
    segments.push(segment);
  };

  for (const part of content as unknown as readonly ReplyPart[]) {
    if ((part as { messageStart?: true }).messageStart && segments.length > 0) dividerPending = true;
    if (part.type === "text" && part.text.length > 0) {
      // Progress notes ("[*] Checking your calendar") are steps, not prose:
      // they show on the progress line and in the log, never in the answer.
      const text = splitProgressNotes(part.text).text;
      if (!text) continue;
      const audioSource = audioSayResultSource(text);
      if (audioSource) {
        const occurrence = audioSourceOccurrences.get(audioSource) ?? 0;
        audioSourceOccurrences.set(audioSource, occurrence + 1);
        push({
          kind: "text",
          key: `audio-say:${audioSource}:${occurrence}`,
          text,
        });
      } else {
        // Key prose independently from generated player markup. The live
        // overlay can present text before a tool while the durable transcript
        // later presents tool, player, then the same text. A visual-position
        // key remounts that text on every hand-off; its prose ordinal does not.
        push({ kind: "text", key: `text:${proseTextIndex}`, text });
        proseTextIndex += 1;
      }
    } else if (
      (part.type === "image" && typeof part.image === "string") ||
      (part.type === "file" && typeof part.data === "string" && typeof part.mimeType === "string") ||
      (part.type === "audio" && typeof part.url === "string")
    ) {
      const last = segments[segments.length - 1];
      if (last?.kind === "media" && !dividerPending) {
        last.parts.push(part as unknown as UserContentPart);
      } else {
        // Keyed on what the media OWNS, never on its ordinal. A browser-driving
        // reply grows a row per step, and anything added, dropped or regrouped
        // ahead of a settled screenshot moves every ordinal after it; the
        // pictures then remounted and replayed their fade-in on every step
        // (operator, 2026-09-17). The ordinal survives only as the fallback for
        // media with no source of its own.
        push({
          kind: "media",
          key: `media:${mediaSegmentKey(part as unknown as UserContentPart, String(mediaIndex))}`,
          parts: [part as unknown as UserContentPart],
        });
        mediaIndex += 1;
      }
    } else if (part.type === "tool-call" && part.toolName === "user_prompt") {
      // A user_prompt call in history (the tool is retired): drawn as the form it asked, read-only.
      push({
        kind: "user-prompt",
        key: `user-prompt:${part.toolCallId ?? promptIndex}`,
        args: (part.args ?? {}) as Record<string, unknown>,
        result: part.result,
      });
      promptIndex += 1;
    } else if (part.type === "tool-call" && part.toolName === "ui_show") {
      // An agent card gets its own segment, drawn by the card mount, once the
      // call's result names the card. A call still running, a recipe fetched
      // to start from (`ui_show` with only `recipe` answers with the recipe
      // and shows nothing, DECISIONS 60) and a refused call show nothing, so
      // they are no segment: they hold no place in the reply and ask for no
      // rule. As segments they drew a 96 px placeholder while running that
      // vanished when the answer came back, and a rule apiece over nothing
      // once settled: three such calls were three empty bands in the reply
      // and the chat stepped up and back three times (2026-10-08).
      if (!readUiId(part.result)) continue;
      push({
        kind: "ui-card",
        key: `ui-card:${part.toolCallId ?? cardIndex}`,
        toolCallId: part.toolCallId,
        args: (part.args ?? {}) as Record<string, unknown>,
        result: part.result,
        isRunning: false,
      });
      cardIndex += 1;
    } else if (part.type === "tool-call" && part.toolName === "todo") {
      const key = `todo:${part.toolCallId ?? todoIndex}`;
      const renderKey = todoCallRenderKey(messageId, part.toolCallId, todoIndex);
      todoIndex += 1;
      // A hidden list, and a named one whose result is not in yet, hold no place in the reply and ask for no rule.
      const list = readTodoCallList(part.args, part.result);
      if (list.kind === "hidden" || list.kind === "unknown") continue;
      push({
        kind: "todo",
        key,
        renderKey,
        toolCallId: part.toolCallId,
        ...(list.kind === "shown" ? { list: list.name } : {}),
        result: part.result,
        isRunning: part.result === undefined && !part.isError && isRunning,
      });
    } else if (part.type === "tool-call") {
      const args = (part.args ?? {}) as Record<string, unknown>;
      const toolRunning = part.result === undefined && !part.isError && isRunning;
      const key = part.toolCallId ?? `tool:${segments.length}`;
      // cli_mirror runs keep their always-open carbon console in the body,
      // where the operator can watch it, rather than behind the log.
      if (isConsoleTool(part.toolName)) {
        push({
          kind: "console",
          key: `console:${key}`,
          command:
            (typeof args.command === "string" ? args.command : "") ||
            (typeof args.tailFile === "string" ? args.tailFile : ""),
          result: part.result,
          isRunning: toolRunning,
        });
      }
      // A team the agent showed in the chat draws live under its call, once the result says so: a call still running,
      // a list, a team shown in a tab and a refused call draw nothing extra.
      if (part.toolName === TEAM_LIST_TOOL && args.show === "chat") {
        const teamId = readShownTeamId(part.result);
        if (teamId) push({ kind: "team-view", key: `team-view:${key}`, teamId });
      }
      // A coding harness's own subagent is a helper session of this chat (`harness_subagent`, its Arc session in
      // `sessionKey`): drawn as Arc's own spawned helpers are.
      if (part.toolName === "harness_subagent" && typeof args.sessionKey === "string") {
        push({
          kind: "subagent",
          key: `subagent:${key}`,
          sessionKey: args.sessionKey,
          agentId: args.sessionKey.split(":")[1],
          isRunning: toolRunning,
        });
      }
      if (part.toolName === "oc_sessions_spawn") {
        const spawned = readSpawnedSubagent(args, part.result);
        if (spawned) {
          push({
            kind: "subagent",
            key: `subagent:${key}`,
            sessionKey: spawned.sessionKey,
            agentId: spawned.agentId,
            isRunning: toolRunning,
          });
        }
      }
      // Teammate replies that came back inside sessions_send tool results
      // exist ONLY in that JSON -- surface each as a team-chat message so the
      // operator sees the reply even when the agent never quotes it (e.g. the
      // relay turn died in a runtime restart).
      const reply = extractTeammateReplyFromToolResult(part.toolName, part.result);
      if (reply) {
        push({
          kind: "team-reply",
          key: `team-reply:${key}`,
          sessionKey: reply.sessionKey,
          reply: reply.reply,
        });
      }
      // A share link, a pairing code or a public address goes in a copy box
      // beside the step that produced it, from the typed line in the tool's
      // answer and never from the prose around it.
      a2aCopyBoxesFromToolResult(part.toolName, part.result).forEach((box, index) => {
        push({ kind: "a2a-copy", key: `a2a-copy:${key}:${index}`, box });
      });
    }
  }
  return segments;
}

const AUDIO_SAY_RESULT_TAG_RE = /<audio\b[^>]*\sdata-audio-say-result(?:\s*=|(?=[\s/>]))/i;
const AUDIO_SOURCE_ATTRIBUTE_RE = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

function audioSayResultSource(text: string): string | null {
  if (!AUDIO_SAY_RESULT_TAG_RE.test(text)) return null;
  const match = AUDIO_SOURCE_ATTRIBUTE_RE.exec(text);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "pending";
}

/** A rule only ever sits between two visible things: one left at the end, or
 *  before another rule, by a segment filtered out after it goes. */
function withoutDanglingDividers(segments: Segment[]): Segment[] {
  return segments.filter(
    (segment, index) =>
      segment.kind !== "divider" ||
      (index < segments.length - 1 && segments[index + 1].kind !== "divider"),
  );
}

/** Two todo lists stand one under the other by their own spacing, with no rule between them. */
function withoutRulesBetweenLists(segments: Segment[]): Segment[] {
  return segments.filter(
    (segment, index) =>
      segment.kind !== "divider" || segments[index - 1]?.kind !== "todo" || segments[index + 1]?.kind !== "todo",
  );
}

/**
 * The segments that draw: of each todo list only the latest call shows (`latestTodoCallKeys`; null draws every call),
 * and one that confirmed itself empty does not. A rule only ever sits between two visible things.
 */
export function visibleReplySegments(
  segments: Segment[],
  latestTodoCallKeys: ReadonlySet<string> | null,
  confirmedEmptyTodoCallKeys?: ReadonlySet<string>,
): Segment[] {
  const drawn = segments.filter(
    (segment) =>
      segment.kind !== "todo" ||
      ((latestTodoCallKeys?.has(segment.renderKey) ?? true) && !confirmedEmptyTodoCallKeys?.has(segment.renderKey)),
  );
  return withoutRulesBetweenLists(withoutDanglingDividers(drawn));
}
