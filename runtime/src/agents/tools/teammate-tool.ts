import { Type } from "@sinclair/typebox";
import { isA2aHostedSessionKeyShape } from "../../a2a/conversation/hosted-turn.js";
import { namesARemoteTeammate } from "../team-chat/remote-teammate.js";
import { createAgentChatRuntime } from "../team-chat/runtime.js";
import type { AgentChatRuntimeOptions } from "../team-chat/target.js";
import { jsonResult, textResult } from "./common.js";
import type { AnyAgentTool } from "./common.js";

const TeammateToolSchema = Type.Object({
  action: Type.Union([Type.Literal("start"), Type.Literal("send"), Type.Literal("wait")]),
  agentId: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description:
        "Target agent for action=start. A new chat session is created. An agent that runs on a connected instance is named by agentId for action=send and action=wait as well, because it has no session or label on this one; its answer arrives in this chat.",
    }),
  ),
  sessionKey: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Exact existing target for action=send, or an optional new canonical key to create for action=start.",
    }),
  ),
  to: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description:
        "action=send in a chat another Player One instance started: whom it is for, by the handle in their tag (like c-7kq2). Needed only when the chat has more than one other side. There, sessionKey is not needed: absent means this chat.",
    }),
  ),
  label: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 512,
      description:
        "action=send: targets an EXISTING session by its unique label (e.g. an ACP coding-harness session spawned with a label) when the exact sessionKey is not at hand. action=start: optional, the unique label the new session takes, its position in a team; refused while another session holds it, unless that one is below you and has ended, when its label moves to <label>~<id>.",
    }),
  ),
  title: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        'action=start only. Required. A few words naming the job, like "Working on UI" or "Chasing the login bug" -- what you would call this chat in a list. Under 48 characters; longer titles are trimmed at a word boundary.',
    }),
  ),
  description: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "action=start only. Optional. One sentence saying what this chat is for, shown under the title. Under 200 characters.",
    }),
  ),
  pinnedFiles: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description:
        "action=start only. Optional. Files pinned to the new session, as paths in its workspace, such as its directive and the shared one for its level. It gets their full text before its first model call and again after each compaction. Files and texts together up to 20. To change a file's text, edit it and tell the session; on a live session, use the pins tool.",
    }),
  ),
  pinnedText: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "action=start only. Optional. Texts pinned to the new session, given like pinnedFiles.",
    }),
  ),
  skills: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "action=start only. Optional. Skills the new session keeps for its life, by name. Up to 8.",
    }),
  ),
  tools: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description:
        "action=start only. Optional. Tool names or toolset ids loaded for the new session before its first turn, within its agent's tool policy. A tool named on its own that cannot be loaded fails the start; a toolset's tools the agent may not have are left out and named in the result.",
    }),
  ),
  message: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "The message to deliver. Required for action=start and action=send. For action=start, do not put a callback or return sessionKey in this text: the gateway attaches the authoritative sender route separately.",
    }),
  ),
  hours: Type.Optional(
    Type.Number({
      minimum: 0,
      maximum: 168,
      description:
        "action=wait only. How many hours from now a late answer from the agent on a connected instance may still arrive in this chat. Up to 168; 0 stops waiting. Omitted means 24.",
    }),
  ),
  replyTo: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      maxItems: 50,
      description:
        "Optional reply IDs this message relates to. Cosmetic correlation only; never used for routing or delivery.",
    }),
  ),
  model: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "action=start only. OMIT THIS unless one of two things is true: the operator asked for a particular model, or a skill, brief, AGENTS.md or team page you are following names one for this work. Absent either, leave it off and let the teammate's own routing decide -- that is the right answer for nearly every chat, and a model is not to be picked because the task feels hard or a dearer one might do better. When one of those two cases does apply: pin the new teammate's session to a named model (provider/model-id, a bare id, or an alias), exactly as an operator pinning it from the dashboard would. The pin is exact and strict -- a model this instance's catalogue does not carry is refused by name and no session is created; an unavailable one falls back down the usual chain. models(action=list) shows what this instance carries.",
    }),
  ),
  auto: Type.Optional(
    Type.Boolean({
      description:
        "action=start only. Start the new teammate's chat on Auto: before its first turn the decision model reads `message` and picks the model and effort for it, from the connected models and the operator's routing. Use it when the operator asked for Auto, or a skill, brief, AGENTS.md or team page you are following says to; otherwise leave it off and let routing decide. Never with `model` or `effort`. Refused, and no session created, when no decision model is connected.",
    }),
  ),
  effort: Type.Optional(
    Type.Union(
      [
        Type.Literal("off"),
        Type.Literal("minimal"),
        Type.Literal("low"),
        Type.Literal("medium"),
        Type.Literal("high"),
        Type.Literal("xhigh"),
        Type.Literal("max"),
        Type.Literal("adaptive"),
      ],
      {
        description:
          "action=start only. The reasoning effort the new teammate runs at. Travels with `model`, is equally strict, and is omitted on the same rule: name a level only when the operator asked for one or your instructions require it, otherwise let the model's routing entry and the instance defaults decide.",
      },
    ),
  ),
  team: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description:
        "action=start only. Optional. The id of the team the new session joins, such as \"team-a1b2\". You lead the team you add sessions to: found it by minting its id and naming it on the first start, and you lead it from then on. Left out, the new session joins the team you lead, or your own team when you lead none; if you lead more than one, name it. A replacement under an ended session's label keeps that session's team. The journal stamps every entry with it.",
    }),
  ),
  role: Type.Optional(
    Type.Union([Type.Literal("manager"), Type.Literal("worker")], {
      description:
        "action=start only. Optional. The new session's role in its team: manager or worker (a specialist is a worker). Default worker; a replacement keeps its position's.",
    }),
  ),
});

export function createTeammateTool(options?: AgentChatRuntimeOptions): AnyAgentTool {
  const executeAction = createAgentChatRuntime(options);
  return {
    label: "Teammate",
    name: "teammate",
    description:
      "Send a message to another agent session. Use action=start with agentId to create a chat, or action=send with an exact sessionKey or unique label. Delivery is durable: an active target is interrupted or steered and an idle target starts a turn. Accepted sends report hopsRemaining for the current causal chain. How sends show is the operator's team_chat_display setting; never narrate, repeat or announce one. ACP harness targets relay their final answer here. The returned replyId and optional replyTo are cosmetic correlation only. An agent that runs on a connected instance answers in this chat and may take a long time: each send lets its answer arrive for 24 hours, and action=wait with agentId and hours changes that. wait returns at once and never blocks; the answer wakes you when it comes.",
    parameters: TeammateToolSchema,
    execute: async (toolCallId, args, _signal, onUpdate) => {
      const input = args as Record<string, unknown>;
      const action = input.action;
      if ((action === "start" || action === "send") && !(typeof input.message === "string" && input.message.trim())) {
        // The schema lets `message` be absent because `wait` has none. The two
        // actions that deliver one still require it, here rather than in the
        // schema, and before anything is looked up or created.
        return jsonResult({ status: "error", error: `message is required for ${action}.` });
      }
      if (action === "start") {
        if (typeof input.agentId !== "string" || !input.agentId.trim()) {
          return jsonResult({ status: "error", error: "agentId is required for start." });
        }
        if (typeof input.title !== "string" || !input.title.trim()) {
          // Not optional (operator ruling 2026-09-16): the chat is named by the
          // agent that starts it, and a model asked nicely still skipped it.
          return jsonResult({
            status: "error",
            error:
              'title is required for start: a few words naming the job, like "Working on UI", under 48 characters.',
          });
        }
        // `label` on start names the new session (arc: a position is a label,
        // given in the call that creates it). It used to be refused here with a
        // pointer to set-label; the title still names the chat in a list.
      } else if (action === "wait" && !namesARemoteTeammate(input.agentId)) {
        // ONLY FOR AN AGENT ON ANOTHER INSTANCE. The runtime also has a wait for
        // a local run, which blocks, and this tool has never offered it: a local
        // teammate's reply wakes the sender, so there is nothing to wait on.
        return jsonResult({
          status: "error",
          error:
            "wait is for an agent that runs on a connected instance, named by agentId. A local teammate's reply wakes you without it.",
        });
      } else if (action === "send" && !namesARemoteTeammate(input.agentId)) {
        // THE REMOTE TEAMMATE IS THE ONE TARGET THESE RULES CANNOT DESCRIBE,
        // and they ran above the arm that handles it.
        //
        // Both rules below are about addressing an existing LOCAL session, and
        // they are right for one: a `sessionKey` or a `label` names it, and an
        // `agentId` does not. An agent on another instance has no session here
        // and no label here -- deliberately, because a remote conversation has
        // no local thread (`team-chat/remote-teammate.ts`) -- so `agentId` is
        // the only thing that can name it, and every continuation of a remote
        // conversation was refused before `answerRemoteTeammateAction` saw it.
        // The arm's own refusals were telling agents to come this way. Found by
        // the paired journey, `test/a2a/teammate-journey.e2e.test.ts`.
        //
        // Asked through the arm's own resolver, so the two cannot disagree
        // about which side of the boundary an agent is on, and a LOCAL agentId
        // still meets both rules unchanged.
        //
        // AND A SHARED CHAT'S OTHER SIDE IS NOT A LOCAL SESSION EITHER. There
        // `to` names a party by handle and no address at all means this chat
        // (operator, 2026-09-23); the hosted arm decides with the store
        // (`team-chat/hosted-peer-send.ts`). The shape is only a skip here.
        const hasSessionKey = typeof input.sessionKey === "string" && input.sessionKey.trim();
        const hasLabel = typeof input.label === "string" && input.label.trim();
        const hasTo = typeof input.to === "string" && input.to.trim();
        const inSharedChat = isA2aHostedSessionKeyShape(options?.agentSessionKey ?? "");
        if (!hasSessionKey && !hasLabel && !hasTo && !inSharedChat) {
          return jsonResult({
            status: "error",
            error: "sessionKey or label is required for send.",
          });
        }
        if (input.agentId !== undefined && !hasTo) {
          return jsonResult({
            status: "error",
            error:
              "send does not accept agentId. send targets an existing session by sessionKey or label; use action=start with agentId to open a new chat.",
          });
        }
      }
      const result = await executeAction(
        {
          ...input,
          __deliveryIdempotencyKey: `teammate:${toolCallId}`,
        },
        onUpdate,
      );
      const details =
        result.details && typeof result.details === "object" ? (result.details as Record<string, unknown>) : {};
      const payload = {
        status: details.status,
        replyId: details.replyId,
        sessionKey: details.sessionKey,
        hopsRemaining: details.hopsRemaining,
        // action=start: the new session's team and role (arc).
        ...(details.team !== undefined ? { team: details.team } : {}),
        ...(details.role !== undefined ? { role: details.role } : {}),
        error: details.error,
        // WHICH SHAPE THIS ANSWER IS. A remote teammate's accepted send carries
        // no `sessionKey` and no `threadId`, so without this the model reads an
        // answer with two of its usual fields missing and nothing saying why.
        // It also decides how the conversation is continued: `agentId` for a
        // remote one, the returned `sessionKey` for a local one.
        ...(details.remote === true ? { remote: true, agentId: details.agentId } : {}),
        // A send to a party of a shared chat: whom it went to, by handle and
        // name, and when it reaches them if their request had ended. Its
        // payload carries no session key, so none is shown.
        ...(details.to !== undefined ? { to: details.to } : {}),
        ...(details.delivery !== undefined ? { delivery: details.delivery } : {}),
        // action=wait for a remote agent: when the wait ends, or null once closed.
        ...(details.repliesAllowedUntil !== undefined ? { repliesAllowedUntil: details.repliesAllowedUntil } : {}),
        // action=start that took its label from an ended session below: which,
        // and the label that session keeps now.
        ...(details.replaced !== undefined ? { replaced: details.replaced } : {}),
        // action=start: the 64 KB warning on what it pinned, and a toolset's tools left out.
        ...(details.pins !== undefined ? { pins: details.pins } : {}),
      };
      const teamChatMessages = Array.isArray(details.teamChatMessages) ? details.teamChatMessages : [];
      return textResult(JSON.stringify(payload, null, 2), {
        ...payload,
        ...(teamChatMessages.length > 0 ? { teamChatMessages } : {}),
      });
    },
  };
}
