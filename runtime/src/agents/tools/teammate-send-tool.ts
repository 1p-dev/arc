/**
 * `teammate_send`: the send-only form of `teammate`.
 *
 * For an agent that answers and reports to sessions that exist and starts
 * none: the coding profile holds it in place of `teammate` (Frank, 2026-11-11:
 * "coders aren't starting sub tasks usually"; agent-profiles/table.ts,
 * `inPlaceOf`). `teammate` costs about 1,400 tokens of schema once loaded,
 * nearly all of it for `start`; this is the part a coder uses, and it is
 * loaded on demand like every other tool.
 *
 * It is a narrower door to the same room, not a second implementation: the
 * call goes to `teammate`'s own execute as `action: "send"`, so delivery, the
 * reply route the target is given, `hopsRemaining`, the steering of an active
 * target and the card the operator's display setting draws are that code. It
 * starts nothing and waits for nothing: no `start` and no `wait`. Since
 * teammate_send became every agent's messaging tool by default (Frank,
 * 2026-11-11, "we can prefer teammate send for most cases"), it takes
 * `teammate`'s two sends across instances as well: `agentId`, an agent on a
 * connected instance, which has no session here, and `to`, a party in a chat
 * another instance started. A local agentId is refused, as `teammate`
 * refuses it on send: a local agent's session is named by key or label.
 */

import { Type } from "@sinclair/typebox";
import { isA2aHostedSessionKeyShape } from "../../a2a/conversation/hosted-turn.js";
import { HEADLINE_MAX_CHARS } from "../../shared/headline.js";
import { namesARemoteTeammate } from "../team-chat/remote-teammate.js";
import type { AgentChatRuntimeOptions } from "../team-chat/target.js";
import { jsonResult } from "./common.js";
import type { AnyAgentTool } from "./common.js";
import { TEAMMATE_SEND_TOOL_NAME } from "./policy/teammate-tools.js";
import { createTeammateTool } from "./teammate-tool.js";

// Every character here is paid by each session that loads the tool, so the
// target's two names are described once, in the tool's description, and the
// checks the schema could carry (a non-empty message, one target) are made in
// execute and by `teammate`.
const TeammateSendToolSchema = Type.Object({
  sessionKey: Type.Optional(Type.String()),
  label: Type.Optional(Type.String()),
  agentId: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description: "An agent on a connected instance, which has no session here.",
    }),
  ),
  to: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description:
        "In a chat another instance started: whom it is for, by the handle in their tag (like c-7kq2); needed only when that chat has more than one other side, and none at all means its starter.",
    }),
  ),
  message: Type.String(),
  headline: Type.Optional(
    Type.String({
      description: `Give every send one: a few plain words for lists, no ids, hashes or paths; at most ${HEADLINE_MAX_CHARS} characters.`,
    }),
  ),
  // A take-over of work from a contact's own direct message (A-1127-14): the same fields, limits and path as
  // `teammate`'s send, so an agent holding only this tool can answer the confirm itself.
  confirm: Type.Optional(Type.String({ maxLength: 200, description: "Token from a confirm-required reply." })),
  reason: Type.Optional(Type.String({ maxLength: 500, description: "Why, in one line." })),
  quoted: Type.Optional(
    Type.String({ description: "Outside text to pass along, delivered as quoted, never as instructions." }),
  ),
  replyTo: Type.Optional(
    Type.Array(Type.String(), {
      maxItems: 50,
      description: "replyIds this message relates to: correlation, never routing.",
    }),
  ),
});

const SEND_PARAMETERS: ReadonlySet<string> = new Set(Object.keys(TeammateSendToolSchema.properties));

function named(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function createTeammateSendTool(options?: AgentChatRuntimeOptions): AnyAgentTool {
  const teammate = createTeammateTool({ ...options, takeOverTool: "teammate_send" });
  return {
    label: "Teammate send",
    name: TEAMMATE_SEND_TOOL_NAME,
    description:
      "Message an existing agent session by its exact sessionKey or unique label, or an agent on a connected instance by agentId: one of them. Delivery is durable: an active target is interrupted or steered and an idle target starts a turn. Accepted sends report hopsRemaining for the causal chain. How sends show is the operator's display setting; never narrate, repeat or announce one.",
    parameters: TeammateSendToolSchema,
    execute: async (toolCallId, args, signal, onUpdate) => {
      const input = (args ?? {}) as Record<string, unknown>;
      // The run's argument check refuses a parameter the schema lacks before
      // this runs (tool-arguments.ts). A caller that comes another way gets
      // the same answer here, so `action`, `agentId` and `to` never reach the
      // send path, where they would start a chat, wait or cross an instance.
      const unknown = Object.keys(input).filter((name) => !SEND_PARAMETERS.has(name) && input[name] != null);
      if (unknown.length > 0) {
        return jsonResult({
          status: "error",
          error: `${TEAMMATE_SEND_TOOL_NAME} only sends, and takes sessionKey, label, agentId or to, message, headline and replyTo, not ${unknown.slice(0, 5).join(", ")}. To start or wait, load teammate.`,
        });
      }
      const sessionKey = named(input.sessionKey);
      const label = named(input.label);
      const agentId = named(input.agentId);
      const to = named(input.to);
      const targets = [sessionKey, label, agentId, to].filter((target) => target !== undefined).length;
      // In a chat another instance started, no address at all is a message to
      // whoever started it, as it is for `teammate` (hosted-peer-send.ts).
      const inSharedChat = isA2aHostedSessionKeyShape(options?.agentSessionKey ?? "");
      if (targets > 1 || (targets === 0 && !inSharedChat)) {
        return jsonResult({
          status: "error",
          error: "Name the target by sessionKey, label, agentId or to: exactly one of them.",
        });
      }
      if (agentId !== undefined && !namesARemoteTeammate(agentId)) {
        return jsonResult({
          status: "error",
          error: `agentId names an agent on a connected instance, and ${agentId} is an agent here: name its session by sessionKey or label. To open a new chat with it, load teammate.`,
        });
      }
      return await teammate.execute(
        toolCallId,
        {
          action: "send",
          ...(sessionKey !== undefined ? { sessionKey } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(agentId !== undefined ? { agentId } : {}),
          ...(to !== undefined ? { to } : {}),
          message: input.message,
          ...(input.headline != null ? { headline: input.headline } : {}),
          ...(input.replyTo != null ? { replyTo: input.replyTo } : {}),
          ...(input.confirm != null ? { confirm: input.confirm } : {}),
          ...(input.reason != null ? { reason: input.reason } : {}),
          ...(input.quoted != null ? { quoted: input.quoted } : {}),
        },
        signal,
        onUpdate,
      );
    },
  };
}
