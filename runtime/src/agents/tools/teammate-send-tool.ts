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
 * takes a local target and nothing else: no `start`, no `wait`, no `agentId`
 * (so no agent on a connected instance) and no `to`.
 */

import { Type } from "@sinclair/typebox";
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
  message: Type.String(),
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
  const teammate = createTeammateTool(options);
  return {
    label: "Teammate send",
    name: TEAMMATE_SEND_TOOL_NAME,
    description:
      "Message an existing agent session by its exact sessionKey or unique label, one of the two. Delivery is durable: an active target is interrupted or steered and an idle target starts a turn. Accepted sends report hopsRemaining for the causal chain. How sends show is the operator's display setting; never narrate, repeat or announce one.",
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
          error: `${TEAMMATE_SEND_TOOL_NAME} only sends to an existing session and takes sessionKey or label, message and replyTo, not ${unknown.slice(0, 5).join(", ")}.`,
        });
      }
      const sessionKey = named(input.sessionKey);
      const label = named(input.label);
      if ((sessionKey === undefined) === (label === undefined)) {
        return jsonResult({
          status: "error",
          error: "Name the target by sessionKey or by label: exactly one of them.",
        });
      }
      return await teammate.execute(
        toolCallId,
        {
          action: "send",
          ...(sessionKey !== undefined ? { sessionKey } : { label }),
          message: input.message,
          ...(input.replyTo != null ? { replyTo: input.replyTo } : {}),
        },
        signal,
        onUpdate,
      );
    },
  };
}
