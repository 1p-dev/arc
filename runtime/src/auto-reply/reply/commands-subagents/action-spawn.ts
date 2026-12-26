import { spawnSubagentDirect } from "../../../agents/subagent-spawn.js";
import { withSessionPassOnMark } from "../../../agents/tools/policy/inside-session.js";
import { readTurnOrigin } from "../../../agents/turn-origin.js";
import { runtimeNoticeInputProvenance, SUBAGENTS_COMMAND_SOURCE_TOOL } from "../../../sessions/input-provenance.js";
import type { CommandHandlerResult } from "../commands-types.js";
import { isOperatorsOwnMessage } from "../operators-own-message.js";
import { type SubagentsCommandContext, stopWithText } from "./shared.js";

export async function handleSubagentsSpawnAction(ctx: SubagentsCommandContext): Promise<CommandHandlerResult> {
  const { params, requesterKey, restTokens } = ctx;
  const agentId = restTokens[0];

  const taskParts: string[] = [];
  let model: string | undefined;
  let thinking: string | undefined;
  for (let i = 1; i < restTokens.length; i++) {
    if (restTokens[i] === "--model" && i + 1 < restTokens.length) {
      i += 1;
      model = restTokens[i];
    } else if (restTokens[i] === "--thinking" && i + 1 < restTokens.length) {
      i += 1;
      thinking = restTokens[i];
    } else {
      taskParts.push(restTokens[i]);
    }
  }
  const task = taskParts.join(" ").trim();
  if (!agentId || !task) {
    return stopWithText("Usage: /subagents spawn <agentId> <task> [--model <model>] [--thinking <level>]");
  }

  const commandTo = typeof params.command.to === "string" ? params.command.to.trim() : "";
  const originatingTo = typeof params.ctx.OriginatingTo === "string" ? params.ctx.OriginatingTo.trim() : "";
  const fallbackTo = typeof params.ctx.To === "string" ? params.ctx.To.trim() : "";
  const normalizedTo = originatingTo || commandTo || fallbackTo || undefined;

  const result = await spawnSubagentDirect(
    {
      task,
      agentId,
      model,
      thinking,
      mode: "run",
      cleanup: "keep",
      expectsCompletionMessage: true,
      inputProvenance: runtimeNoticeInputProvenance(SUBAGENTS_COMMAND_SOURCE_TOOL, requesterKey),
    },
    {
      agentSessionKey: requesterKey,
      ...(model &&
      isOperatorsOwnMessage({
        senderIsOwner: params.command.senderIsOwner,
        ownerAuthoritySource: params.command.ownerAuthoritySource,
        ...(params.ctx.InputProvenance ? { inputProvenance: params.ctx.InputProvenance } : {}),
      })
        ? { modelNamedByOperator: true as const }
        : {}),
      // The command is a message entering here: the helper is started with
      // the origin it gives this turn, read as a run reads its own
      // (`agents/turn-origin.ts`).
      operatorDeviceTurn: {
        sessionKey: requesterKey,
        // Marked when its chat may not pass an inside origin on (a group, a contact's chat): `withSessionPassOnMark`.
        origin: withSessionPassOnMark(
          readTurnOrigin({
            sessionKey: requesterKey,
            senderIsOwner: params.command.senderIsOwner,
            ownerAuthoritySource: params.command.ownerAuthoritySource,
            messageChannel: params.ctx.OriginatingChannel ?? params.command.channel,
          }),
          requesterKey,
        ),
      },
      agentChannel: params.ctx.OriginatingChannel ?? params.command.channel,
      agentAccountId: params.ctx.AccountId,
      agentTo: normalizedTo,
      agentThreadId: params.ctx.MessageThreadId,
      agentGroupId: params.sessionEntry?.groupId ?? null,
      agentGroupChannel: params.sessionEntry?.groupChannel ?? null,
      agentGroupSpace: params.sessionEntry?.space ?? null,
    },
  );
  if (result.status === "accepted") {
    return stopWithText(
      `Spawned subagent ${agentId} (session ${result.childSessionKey}, run ${result.runId?.slice(0, 8)}).`,
    );
  }
  return stopWithText(`Spawn failed: ${result.error ?? result.status}`);
}
