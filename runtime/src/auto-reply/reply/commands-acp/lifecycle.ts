import { withHarnessTurnOrigin } from "../../../acp/control-plane/harness-turn-origin.js";
import { getAcpSessionManager } from "../../../acp/control-plane/manager.js";
import { resolveAcpSessionResolutionError } from "../../../acp/control-plane/manager.utils.js";
import { harnessTargetRefusal, resolveAcpDispatchPolicyError } from "../../../agents/harness-permissions/index.js";
import { readTurnOrigin } from "../../../agents/turn-origin.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import { getSessionBindingService } from "../../../infra/outbound/session-binding-service.js";
import type { CommandHandlerResult, HandleCommandsParams } from "../commands-types.js";
import {
  ACP_STEER_OUTPUT_LIMIT,
  collectAcpErrorText,
  parseSteerInput,
  resolveCommandRequestId,
  stopWithText,
  withAcpCommandErrorBoundary,
} from "./shared.js";
import { resolveAcpTargetSessionKey } from "./targets.js";

function resolveAcpSessionForCommandOrStop(params: {
  acpManager: ReturnType<typeof getAcpSessionManager>;
  cfg: PlayerOneConfig;
  sessionKey: string;
}): CommandHandlerResult | null {
  const resolved = params.acpManager.resolveSession({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
  });
  const error = resolveAcpSessionResolutionError(resolved);
  if (error) {
    return stopWithText(
      collectAcpErrorText({
        error,
        fallbackCode: "ACP_SESSION_INIT_FAILED",
        fallbackMessage: error.message,
      }),
    );
  }
  return null;
}

async function resolveAcpTokenTargetSessionKeyOrStop(params: {
  commandParams: HandleCommandsParams;
  restTokens: string[];
}): Promise<string | CommandHandlerResult> {
  const token = params.restTokens.join(" ").trim() || undefined;
  const target = await resolveAcpTargetSessionKey({
    commandParams: params.commandParams,
    token,
  });
  if (!target.ok) {
    return stopWithText(`⚠️ ${target.error}`);
  }
  return target.sessionKey;
}

async function withResolvedAcpSessionTarget(params: {
  commandParams: HandleCommandsParams;
  restTokens: string[];
  run: (ctx: {
    acpManager: ReturnType<typeof getAcpSessionManager>;
    sessionKey: string;
  }) => Promise<CommandHandlerResult>;
}): Promise<CommandHandlerResult> {
  const acpManager = getAcpSessionManager();
  const targetSessionKey = await resolveAcpTokenTargetSessionKeyOrStop({
    commandParams: params.commandParams,
    restTokens: params.restTokens,
  });
  if (typeof targetSessionKey !== "string") {
    return targetSessionKey;
  }
  const guardFailure = resolveAcpSessionForCommandOrStop({
    acpManager,
    cfg: params.commandParams.cfg,
    sessionKey: targetSessionKey,
  });
  if (guardFailure) {
    return guardFailure;
  }
  return await params.run({
    acpManager,
    sessionKey: targetSessionKey,
  });
}

export async function handleAcpCancelAction(
  params: HandleCommandsParams,
  restTokens: string[],
): Promise<CommandHandlerResult> {
  return await withResolvedAcpSessionTarget({
    commandParams: params,
    restTokens,
    run: async ({ acpManager, sessionKey }) =>
      await withAcpCommandErrorBoundary({
        run: async () =>
          await acpManager.cancelSession({
            cfg: params.cfg,
            sessionKey,
            reason: "manual-cancel",
          }),
        fallbackCode: "ACP_TURN_FAILED",
        fallbackMessage: "ACP cancel failed before completion.",
        onSuccess: () => stopWithText(`✅ Cancel requested for ACP session ${sessionKey}.`),
      }),
  });
}

/**
 * Why the turn that sent this steer may not drive the harness, or undefined when it may: the check a message to a
 * harness meets at the send (`agents/harness-permissions/drive.ts`, `harnessTargetRefusal`), which asks the floor
 * (`harnessTurnOutsideRefusal`) and the scheduled-job rule on the turn as the harness will read it, the harness
 * session's own recorded origin and jobs included. The sender's origin is read as `dispatch-acp.ts` reads a message's.
 */
async function acpSteerRefusal(command: HandleCommandsParams, targetSessionKey: string): Promise<string | undefined> {
  const origin = readTurnOrigin({
    sessionKey: command.sessionKey,
    inputProvenance: command.ctx.InputProvenance,
    senderIsOwner: command.command.senderIsOwner,
    ownerAuthoritySource: command.command.ownerAuthoritySource,
    messageChannel: command.ctx.OriginatingChannel ?? command.ctx.Surface ?? command.ctx.Provider,
  });
  return await harnessTargetRefusal({
    cfg: command.cfg,
    targetSessionKey,
    // Whether the sending session is sandboxed is read inside, from its key.
    sender: { sessionKey: command.sessionKey, sandboxed: false, origin },
  });
}

async function runAcpSteer(params: {
  command: HandleCommandsParams;
  cfg: PlayerOneConfig;
  sessionKey: string;
  instruction: string;
  requestId: string;
}): Promise<{ refused: string } | { output: string }> {
  const refused = await acpSteerRefusal(params.command, params.sessionKey);
  if (refused) {
    return { refused };
  }
  const acpManager = getAcpSessionManager();
  let output = "";

  // A steer's turn is held as one nothing stamped, outside, as the other doors hold theirs
  // (`acp/control-plane/harness-turn-origin.ts`): a report the harness sends in it is outside, and the turn, once
  // settled, is the one a later report speaks from, never an earlier operator turn (review of PR #176, F2).
  await acpManager.runTurn(
    withHarnessTurnOrigin(
      {
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        text: params.instruction,
        mode: "steer",
        requestId: params.requestId,
        onEvent: (event) => {
          if (event.type !== "text_delta") {
            return;
          }
          if (event.stream && event.stream !== "output") {
            return;
          }
          if (event.text) {
            output += event.text;
            if (output.length > ACP_STEER_OUTPUT_LIMIT) {
              output = `${output.slice(0, ACP_STEER_OUTPUT_LIMIT)}…`;
            }
          }
        },
      },
      { passedOn: true },
    ),
  );
  return { output: output.trim() };
}

export async function handleAcpSteerAction(
  params: HandleCommandsParams,
  restTokens: string[],
): Promise<CommandHandlerResult> {
  const dispatchPolicyError = resolveAcpDispatchPolicyError(params.cfg);
  if (dispatchPolicyError) {
    return stopWithText(
      collectAcpErrorText({
        error: dispatchPolicyError,
        fallbackCode: "ACP_DISPATCH_DISABLED",
        fallbackMessage: dispatchPolicyError.message,
      }),
    );
  }

  const parsed = parseSteerInput(restTokens);
  if (!parsed.ok) {
    return stopWithText(`⚠️ ${parsed.error}`);
  }
  const acpManager = getAcpSessionManager();

  const target = await resolveAcpTargetSessionKey({
    commandParams: params,
    token: parsed.value.sessionToken,
  });
  if (!target.ok) {
    return stopWithText(`⚠️ ${target.error}`);
  }

  const guardFailure = resolveAcpSessionForCommandOrStop({
    acpManager,
    cfg: params.cfg,
    sessionKey: target.sessionKey,
  });
  if (guardFailure) {
    return guardFailure;
  }

  return await withAcpCommandErrorBoundary({
    run: async () =>
      await runAcpSteer({
        command: params,
        cfg: params.cfg,
        sessionKey: target.sessionKey,
        instruction: parsed.value.instruction,
        requestId: `${resolveCommandRequestId(params)}:steer`,
      }),
    fallbackCode: "ACP_TURN_FAILED",
    fallbackMessage: "ACP steer failed before completion.",
    onSuccess: (steered) => {
      if ("refused" in steered) {
        return stopWithText(`⚠️ ${steered.refused}`);
      }
      const steerOutput = steered.output;
      if (!steerOutput) {
        return stopWithText(`✅ ACP steer sent to ${target.sessionKey}.`);
      }
      return stopWithText(`✅ ACP steer sent to ${target.sessionKey}.\n${steerOutput}`);
    },
  });
}

export async function handleAcpCloseAction(
  params: HandleCommandsParams,
  restTokens: string[],
): Promise<CommandHandlerResult> {
  return await withResolvedAcpSessionTarget({
    commandParams: params,
    restTokens,
    run: async ({ acpManager, sessionKey }) => {
      let runtimeNotice = "";
      try {
        const closed = await acpManager.closeSession({
          cfg: params.cfg,
          sessionKey,
          reason: "manual-close",
          allowBackendUnavailable: true,
          clearMeta: true,
        });
        runtimeNotice = closed.runtimeNotice ? ` (${closed.runtimeNotice})` : "";
      } catch (error) {
        return stopWithText(
          collectAcpErrorText({
            error,
            fallbackCode: "ACP_TURN_FAILED",
            fallbackMessage: "ACP close failed before completion.",
          }),
        );
      }

      const removedBindings = await getSessionBindingService().unbind({
        targetSessionKey: sessionKey,
        reason: "manual",
      });

      return stopWithText(
        `✅ Closed ACP session ${sessionKey}${runtimeNotice}. Removed ${removedBindings.length} binding${removedBindings.length === 1 ? "" : "s"}.`,
      );
    },
  });
}
