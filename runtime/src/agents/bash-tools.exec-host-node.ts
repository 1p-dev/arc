import crypto from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { expectExecApprovalFollowupTurn } from "../infra/exec-approval-chat-typing.js";
import {
  type ExecApprovalsFile,
  type ExecAsk,
  type ExecHost,
  type ExecSecurity,
  evaluateShellAllowlist,
  requiresExecApproval,
  resolveExecApprovalsFromFile,
} from "../infra/exec-approvals.js";
import { describeInterpreterInlineEval, detectInterpreterInlineEvalArgv } from "../infra/exec-inline-eval.js";
import { detectCommandObfuscation } from "../infra/exec-obfuscation-detect.js";
import { awaitNodeRunAnswer } from "../infra/node-run-reports.js";
import { buildNodeShellCommand } from "../infra/node-shell.js";
import { parsePreparedSystemRunPayload } from "../infra/system-run-approval-context.js";
import { logInfo } from "../logger.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { type ExecApprovalGrant, renderApprovedRunOutput } from "./bash-tools.exec-approval-followup.js";
import {
  buildExecApprovalRequesterContext,
  buildExecApprovalTurnSourceContext,
  registerExecApprovalRequestForHostOrThrow,
} from "./bash-tools.exec-approval-request.js";
import { executeNodeShellCommand, shellSessionKeyFor } from "./bash-tools.exec-host-node-shell.js";
import { nodeHostUnavailableRefusal } from "./bash-tools.exec-host-routing.js";
import * as execHostShared from "./bash-tools.exec-host-shared.js";
import type { NodeOutputConfig } from "./bash-tools.exec-node-output.js";
import { isSidekickShellNode, resolveExecNodeSelection } from "./bash-tools.exec-node-select.js";
import { lastSeenNodeShell } from "./bash-tools.exec-node-shell-busy.js";
import { normalizeNodeShellName } from "./bash-tools.exec-node-shell-contract.js";
import { untilStopped } from "./bash-tools.exec-node-shell-stop.js";
import { createApprovalSlug } from "./bash-tools.exec-runtime.js";
import type { ExecToolDetails } from "./bash-tools.exec-types.js";
import { runRemoteDeleteGate } from "./exec-confirm/remote-delete.js";
import { buildConfirmRequiredResult } from "./exec-confirm/result.js";
import { maskableSecrets } from "./tool-result-mask/secrets.js";
import { callGatewayTool } from "./tools/gateway.js";
import { listNodes } from "./tools/nodes-utils.js";
import { PlatformRefusalError } from "./tools/tool-refusal.js";

const INVOKE_TIMEOUT_MARGIN_MS = 5_000;
/** The longest a timer runs, less the margin the gateway call adds. */
const MAX_INVOKE_TIMEOUT_MS = 2_147_483_647 - INVOKE_TIMEOUT_MARGIN_MS;

export type ExecuteNodeHostCommandParams = {
  command: string;
  workdir: string;
  /** The workdir the model asked for, if any; the gateway default is not one. */
  requestedWorkdir?: string;
  /** The gateway-side workspace a Vault grant check is scoped to. */
  vaultWorkspaceRoot: string;
  env: Record<string, string>;
  requestedEnv?: Record<string, string>;
  requestedShell?: string;
  requestedNode?: string;
  boundNode?: string;
  maxOutputBytes: number;
  /** The `maxOutput` the model asked for, if it asked; host=node shell path only. */
  requestedOutputChars?: number;
  /** `tools.exec.nodeOutput`: shown, retained and wire limits for a Sidekick computer. */
  nodeOutput?: NodeOutputConfig;
  startRequested: boolean;
  /**
   * The clamped `yieldMs` window, for the Sidekick shell path that waits it
   * out before backgrounding. Zero or absent is `background: true`.
   */
  yieldWindowMs?: number | null;
  notifyOnExit: boolean;
  origin?: MessageOrigin;
  scopeKey?: string;
  /** Set when the env parameter carries a Vault reference; only a Sidekick node may. */
  envVaultRefusal?: string | null;
  /** Set when the env parameter carries a run_notice reference; only a Sidekick node may. */
  envRunNoticeRefusal?: string | null;
  sessionKey?: string;
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  turnSourceOwner?: boolean;
  agentId?: string;
  security: ExecSecurity;
  ask: ExecAsk;
  strictInlineEval?: boolean;
  timeoutSec?: number;
  defaultTimeoutSec: number;
  approvalRunningNoticeMs: number;
  warnings: string[];
  notifySessionKey?: string;
  trustedSafeBinDirs?: ReadonlySet<string>;
  /**
   * Somebody can answer an approval prompt for this run. Absent means nobody
   * can, and a gate that would have asked refuses by name instead of raising a
   * card that expires unanswered (`ExecToolDefaults.attended`).
   */
  attended?: boolean;
  /** The run a confirm token is bound to, and the agent's confirmation of a recursive forced delete. */
  runId?: string;
  confirm?: { token: string; reason: string };
  /** Host the policy resolves to, named in a refusal as the way to run anyway. */
  configuredHost: ExecHost;
  /** The tool call's own signal: a Stop ends the wait for the computer. */
  signal?: AbortSignal;
};

/**
 * Whether a failed `node.invoke` is the computer's own answer, such as a refusal to run the command. The gateway passes
 * that on as `nodeError`; `TIMEOUT` there is its own word for an answer that never came.
 */
function isComputersAnswer(error: unknown): boolean {
  const nodeError = (error as { details?: { nodeError?: { code?: unknown } | null } } | null)?.details?.nodeError;
  return nodeError ? nodeError.code !== "TIMEOUT" : false;
}

export async function executeNodeHostCommand(
  params: ExecuteNodeHostCommandParams,
): Promise<AgentToolResult<ExecToolDetails>> {
  const { hostSecurity, hostAsk, askFallback } = execHostShared.resolveExecHostApprovalContext({
    agentId: params.agentId,
    security: params.security,
    ask: params.ask,
    host: "node",
  });
  if (params.boundNode && params.requestedNode && params.boundNode !== params.requestedNode) {
    throw new Error(`exec node not allowed (bound to ${params.boundNode})`);
  }
  const nodeQuery = params.boundNode || params.requestedNode;
  const nodes = await listNodes({});
  if (nodes.length === 0) {
    // No attached node can run commands. Its own sentence says "this is not a
    // policy refusal", meaning the command did not silently run elsewhere -- but
    // the agent can do nothing about it and the sentence ends
    // `nextAction: escalate_to_operator`, which is the test the conversion
    // states. 0.3.213 probe, abnormality 2.
    throw new PlatformRefusalError(nodeHostUnavailableRefusal({ configuredHost: params.configuredHost }).message);
  }
  const selection = resolveExecNodeSelection({ nodes, query: nodeQuery });
  if (!selection.ok) {
    // Nodes are paired but the request cannot be served by any of them. The
    // selector's own sentence says which (named, ambiguous, or none capable);
    // the refusal wraps it so the caller still learns the policy let it through
    // and the command did not quietly run somewhere else.
    throw new PlatformRefusalError(
      nodeHostUnavailableRefusal({ configuredHost: params.configuredHost, detail: selection.message }).message,
    );
  }
  const nodeInfo = selection.node;
  const nodeId = nodeInfo.nodeId;
  // A recursive forced delete asks the agent to confirm once, as on Arc's own machine. This is after the computer is
  // found, so one that is offline answers as before, and the token holds this computer's id.
  const sidekick = isSidekickShellNode(nodeInfo);
  const seen = sidekick ? lastSeenNodeShell(nodeId, shellSessionKeyFor(params)) : undefined;
  const deleteGate = runRemoteDeleteGate({
    command: params.command,
    computer: nodeId,
    shell: sidekick ? (normalizeNodeShellName(params.requestedShell) ?? seen?.shell) : undefined,
    platform: nodeInfo.platform,
    workdir: params.requestedWorkdir ?? seen?.cwd,
    sessionKey: params.sessionKey ?? "",
    runId: params.runId ?? "",
    ...(params.confirm ? { presented: params.confirm } : {}),
  });
  if (deleteGate.kind === "refused") {
    throw new PlatformRefusalError(deleteGate.message);
  }
  if (deleteGate.kind === "required") {
    return buildConfirmRequiredResult(deleteGate.payload);
  }
  if (sidekick) {
    // A Sidekick computer runs commands in a shell that lives across calls,
    // so it takes its own path end to end; `system.run` below is untouched.
    return await executeNodeShellCommand({
      node: nodeInfo,
      command: params.command,
      requestedWorkdir: params.requestedWorkdir,
      vaultWorkspaceRoot: params.vaultWorkspaceRoot,
      env: params.requestedEnv,
      requestedShell: params.requestedShell,
      startRequested: params.startRequested,
      yieldWindowMs: params.yieldWindowMs,
      timeoutSec: params.timeoutSec,
      defaultTimeoutSec: params.defaultTimeoutSec,
      requestedOutputChars: params.requestedOutputChars,
      nodeOutput: params.nodeOutput,
      sessionKey: params.sessionKey,
      scopeKey: params.scopeKey,
      agentId: params.agentId,
      notifyOnExit: params.notifyOnExit,
      ...(params.origin ? { origin: params.origin } : {}),
      storedValues: (await maskableSecrets()).map((secret) => secret.value),
      warnings: params.warnings,
      ...(params.signal ? { signal: params.signal } : {}),
    });
  }
  if (params.envVaultRefusal) {
    // Only a computer that substitutes values itself may take a reference in
    // `env`; a node host would pass the placeholder through verbatim.
    throw new PlatformRefusalError(params.envVaultRefusal);
  }
  if (params.envRunNoticeRefusal) {
    throw new PlatformRefusalError(params.envRunNoticeRefusal);
  }
  const supportsSystemRun = Array.isArray(nodeInfo?.commands) ? nodeInfo?.commands?.includes("system.run") : false;
  if (!supportsSystemRun) {
    throw new Error("exec host=node requires a node that supports system.run (companion app or node host).");
  }
  const argv = buildNodeShellCommand(params.command, nodeInfo?.platform);
  const prepareRaw = await callGatewayTool<{ payload?: unknown }>(
    "node.invoke",
    { timeoutMs: 15_000 },
    {
      nodeId,
      command: "system.run.prepare",
      timeoutMs: 15_000,
      params: {
        command: argv,
        rawCommand: params.command,
        cwd: params.workdir,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
      },
      idempotencyKey: crypto.randomUUID(),
    },
  );
  const prepared = parsePreparedSystemRunPayload(prepareRaw?.payload);
  if (!prepared) {
    throw new Error("invalid system.run.prepare response");
  }
  const runArgv = prepared.plan.argv;
  const runRawCommand = prepared.plan.commandText;
  const runCwd = prepared.plan.cwd ?? params.workdir;
  const runAgentId = prepared.plan.agentId ?? params.agentId;
  const runSessionKey = prepared.plan.sessionKey ?? params.sessionKey;

  const nodeEnv = params.requestedEnv ? { ...params.requestedEnv } : undefined;
  const baseAllowlistEval = evaluateShellAllowlist({
    command: params.command,
    allowlist: [],
    safeBins: new Set(),
    cwd: params.workdir,
    env: params.env,
    platform: nodeInfo?.platform,
    trustedSafeBinDirs: params.trustedSafeBinDirs,
  });
  let analysisOk = baseAllowlistEval.analysisOk;
  let allowlistSatisfied = false;
  const inlineEvalHit =
    params.strictInlineEval === true
      ? (baseAllowlistEval.segments
          .map((segment) => detectInterpreterInlineEvalArgv(segment.resolution?.effectiveArgv ?? segment.argv))
          .find((entry) => entry !== null) ?? null)
      : null;
  if (inlineEvalHit) {
    params.warnings.push(
      `Warning: strict inline-eval mode requires explicit approval for ${describeInterpreterInlineEval(
        inlineEvalHit,
      )}.`,
    );
  }
  if (hostAsk === "on-miss" && hostSecurity === "allowlist" && analysisOk) {
    try {
      const approvalsSnapshot = await callGatewayTool<{ file: string }>(
        "exec.approvals.node.get",
        { timeoutMs: 10_000 },
        { nodeId },
      );
      const approvalsFile =
        approvalsSnapshot && typeof approvalsSnapshot === "object" ? approvalsSnapshot.file : undefined;
      if (approvalsFile && typeof approvalsFile === "object") {
        const resolved = resolveExecApprovalsFromFile({
          file: approvalsFile as ExecApprovalsFile,
          agentId: params.agentId,
          overrides: { security: "allowlist" },
        });
        // Allowlist-only precheck; safe bins are node-local and may diverge.
        const allowlistEval = evaluateShellAllowlist({
          command: params.command,
          allowlist: resolved.allowlist,
          safeBins: new Set(),
          cwd: params.workdir,
          env: params.env,
          platform: nodeInfo?.platform,
          trustedSafeBinDirs: params.trustedSafeBinDirs,
        });
        allowlistSatisfied = allowlistEval.allowlistSatisfied;
        analysisOk = allowlistEval.analysisOk;
      }
    } catch {
      // Fall back to requiring approval if node approvals cannot be fetched.
    }
  }
  const obfuscation = detectCommandObfuscation(params.command);
  if (obfuscation.detected) {
    logInfo(`exec: obfuscation detected (node=${nodeQuery ?? "default"}): ${obfuscation.reasons.join(", ")}`);
    params.warnings.push(`⚠️ Obfuscated command detected: ${obfuscation.reasons.join("; ")}`);
  }
  const requiresAsk =
    requiresExecApproval({
      ask: hostAsk,
      security: hostSecurity,
      analysisOk,
      allowlistSatisfied,
    }) ||
    inlineEvalHit !== null ||
    obfuscation.detected;
  // Same rule as the gateway host: a run with nobody to ask is answered, not
  // asked. The user's own computer is the one host where an unanswered card is
  // even less use, since the command was going to run in front of them.
  if (requiresAsk && params.attended !== true) {
    throw new PlatformRefusalError(
      execHostShared.buildUnattendedApprovalRefusal({
        host: "node",
        gates: execHostShared.describeAskGates({
          ask: hostAsk,
          security: hostSecurity,
          analysisOk,
          allowlistSatisfied,
          inlineEval: inlineEvalHit !== null,
          obfuscated: obfuscation.detected,
        }),
      }),
    );
  }
  const limitSec = typeof params.timeoutSec === "number" ? params.timeoutSec : params.defaultTimeoutSec;
  // Whole milliseconds, which is all the gateway takes. The margin lets the computer's own timeout answer arrive.
  const invokeTimeoutMs = Math.min(
    MAX_INVOKE_TIMEOUT_MS,
    Math.max(10_000, Math.ceil(limitSec * 1000) + INVOKE_TIMEOUT_MARGIN_MS),
  );
  // A command that went through an approval card runs outside the turn, so it is waited for as long as it may run. One
  // that never asked holds the turn: only a limit the agent named, for a command it did not ask to start in the
  // background, is waited out. Without a time, the gateway waits 30 seconds (`gateway/node-registry.ts`).
  const directWaitsOutLimit = typeof params.timeoutSec === "number" && !params.startRequested;
  // The call to the gateway outlasts the gateway's own wait for the computer, so its answer still gets here.
  const gatewayCall = (waitsOutLimit: boolean) => ({
    timeoutMs: invokeTimeoutMs + (waitsOutLimit ? INVOKE_TIMEOUT_MARGIN_MS : 0),
  });
  const buildInvokeParams = (
    waitsOutLimit: boolean,
    approvedByAsk: boolean,
    approvalDecision: "allow-once" | "allow-always" | null,
    runId: string,
  ) =>
    ({
      nodeId,
      command: "system.run",
      ...(waitsOutLimit ? { timeoutMs: invokeTimeoutMs } : {}),
      params: {
        command: runArgv,
        rawCommand: runRawCommand,
        cwd: runCwd,
        env: nodeEnv,
        timeoutMs: typeof params.timeoutSec === "number" ? params.timeoutSec * 1000 : undefined,
        agentId: runAgentId,
        sessionKey: runSessionKey,
        approved: approvedByAsk,
        approvalDecision:
          approvalDecision === "allow-always" && inlineEvalHit !== null
            ? "allow-once"
            : (approvalDecision ?? undefined),
        runId,
      },
      idempotencyKey: crypto.randomUUID(),
    }) satisfies Record<string, unknown>;
  // The computer reports the run in an event as well. The gateway keeps that back while the answer is waited for, and
  // delivers it only when the answer is lost; so the computer is not asked to keep quiet, which would lose both.
  const invokeRun = async <T>(
    invoke: ReturnType<typeof buildInvokeParams>,
    waitsOutLimit: boolean,
    signal?: AbortSignal,
  ): Promise<T> => {
    const answerWaitEnded = awaitNodeRunAnswer({
      nodeId,
      // As the computer names the chat in its event: "node" when it was given none (`node-host/invoke-system-run.ts`).
      sessionKey: runSessionKey?.trim() || "node",
      runId: invoke.params.runId,
    });
    try {
      const answer = await untilStopped(callGatewayTool<T>("node.invoke", gatewayCall(waitsOutLimit), invoke), signal);
      answerWaitEnded("answered");
      return answer;
    } catch (error) {
      answerWaitEnded(isComputersAnswer(error) ? "answered" : "lost");
      throw error;
    }
  };

  if (requiresAsk) {
    const requestArgs = execHostShared.buildDefaultExecApprovalRequestArgs({
      warnings: params.warnings,
      approvalRunningNoticeMs: params.approvalRunningNoticeMs,
      createApprovalSlug,
      turnSourceChannel: params.turnSourceChannel,
      turnSourceAccountId: params.turnSourceAccountId,
      turnSourceOwner: params.turnSourceOwner,
    });
    const registerNodeApproval = async (approvalId: string) =>
      await registerExecApprovalRequestForHostOrThrow({
        approvalId,
        systemRunPlan: prepared.plan,
        env: nodeEnv,
        workdir: runCwd,
        host: "node",
        nodeId,
        security: hostSecurity,
        ask: hostAsk,
        ...buildExecApprovalRequesterContext({
          agentId: runAgentId,
          sessionKey: runSessionKey,
        }),
        ...buildExecApprovalTurnSourceContext(params),
      });
    const {
      approvalId,
      approvalSlug,
      warningText,
      expiresAtMs,
      preResolvedDecision,
      initiatingSurface,
      sentApproverDms,
      unavailableReason,
    } = await execHostShared.createAndRegisterDefaultExecApprovalRequest({
      ...requestArgs,
      register: registerNodeApproval,
    });
    await maskableSecrets();
    const followupTarget = execHostShared.buildExecApprovalFollowupTarget({
      approvalId,
      command: params.command,
      host: "node",
      origin: params.origin,
      sessionKey: params.notifySessionKey,
      turnSourceChannel: params.turnSourceChannel,
      turnSourceTo: params.turnSourceTo,
      turnSourceAccountId: params.turnSourceAccountId,
      turnSourceThreadId: params.turnSourceThreadId,
    });

    // The run is reported by a follow-up turn, so a Once or Always pressed in
    // the chat shows typing until that turn is done.
    expectExecApprovalFollowupTurn({ approvalId, sessionKey: params.notifySessionKey, expiresAtMs });
    void (async () => {
      const decision = await execHostShared.resolveApprovalDecisionOrUndefined({
        approvalId,
        preResolvedDecision,
        onFailure: () =>
          void execHostShared.sendExecApprovalFollowupResult(followupTarget, {
            status: "failed",
            reason: "approval-request-failed",
          }),
      });
      if (decision === undefined) {
        return;
      }

      const {
        baseDecision,
        approvedByAsk: initialApprovedByAsk,
        deniedReason: initialDeniedReason,
      } = execHostShared.createExecApprovalDecisionState({
        decision,
        askFallback,
        obfuscationDetected: obfuscation.detected,
      });
      let approvedByAsk = initialApprovedByAsk;
      let approvalDecision: "allow-once" | "allow-always" | null = null;
      let deniedReason = initialDeniedReason;

      if (baseDecision.timedOut && askFallback === "full" && approvedByAsk) {
        approvalDecision = "allow-once";
      } else if (decision === "allow-once") {
        approvedByAsk = true;
        approvalDecision = "allow-once";
      } else if (decision === "allow-always") {
        approvedByAsk = true;
        approvalDecision = "allow-always";
      }

      if (deniedReason) {
        // Same rule as the gateway host: nobody answering is not a decision.
        await execHostShared.sendExecApprovalFollowupResult(
          followupTarget,
          baseDecision.timedOut
            ? { status: "expired", reason: deniedReason, expiredAtMs: expiresAtMs }
            : { status: "denied", reason: deniedReason },
        );
        return;
      }
      // The operator's answer, for the follow-up to say (#793). The computer
      // keeps any Always allow itself, so there is no list to report here.
      const grant: ExecApprovalGrant | undefined =
        decision === "allow-once" || decision === "allow-always" ? { decision } : undefined;

      try {
        const raw = await invokeRun<{
          payload?: {
            stdout?: string;
            stderr?: string;
            error?: string | null;
            exitCode?: number | null;
            timedOut?: boolean;
          };
        }>(buildInvokeParams(true, approvedByAsk, approvalDecision, approvalId), true);
        const payload =
          raw?.payload && typeof raw.payload === "object"
            ? (raw.payload as {
                stdout?: string;
                stderr?: string;
                error?: string | null;
                exitCode?: number | null;
                timedOut?: boolean;
              })
            : {};
        const combined = [payload.stdout, payload.stderr, payload.error].filter(Boolean).join("\n");
        // Nothing keeps a system.run payload for paging, so a cut says the
        // rest is gone rather than naming a log that does not exist (#791).
        const exitCode = payload.exitCode ?? undefined;
        await execHostShared.sendExecApprovalFollowupResult(
          followupTarget,
          payload.timedOut || (exitCode !== undefined && exitCode !== 0)
            ? {
                status: "failed",
                reason: payload.timedOut ? "timeout" : "non-zero-exit",
                output: combined || undefined,
                exitCode,
                timedOut: payload.timedOut,
                grant,
              }
            : {
                status: "completed",
                output: combined || undefined,
                exitCode,
                grant,
              },
          (text) => renderApprovedRunOutput({ text }),
        );
      } catch {
        await execHostShared.sendExecApprovalFollowupResult(followupTarget, {
          status: "failed",
          reason: "invoke-failed",
          grant,
        });
      }
    })();

    return execHostShared.buildExecApprovalPendingToolResult({
      host: "node",
      command: params.command,
      cwd: params.workdir,
      warningText,
      approvalId,
      approvalSlug,
      expiresAtMs,
      initiatingSurface,
      sentApproverDms,
      unavailableReason,
      nodeId,
    });
  }

  const startedAt = Date.now();
  // A node host has no way to end a command it runs, so a Stop ends the wait only.
  params.signal?.throwIfAborted();
  const raw = await invokeRun<Record<string, unknown>>(
    buildInvokeParams(directWaitsOutLimit, false, null, crypto.randomUUID()),
    directWaitsOutLimit,
    params.signal,
  );
  const payload = raw && typeof raw === "object" ? (raw as { payload?: unknown }).payload : undefined;
  const payloadObj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const stdout = typeof payloadObj.stdout === "string" ? payloadObj.stdout : "";
  const stderr = typeof payloadObj.stderr === "string" ? payloadObj.stderr : "";
  const errorText = typeof payloadObj.error === "string" ? payloadObj.error : "";
  const success = typeof payloadObj.success === "boolean" ? payloadObj.success : false;
  const exitCode = typeof payloadObj.exitCode === "number" ? payloadObj.exitCode : null;
  const warningText = params.warnings.join("\n").trim();
  return {
    content: [
      {
        type: "text",
        text: stdout || stderr || errorText || "",
      },
      ...(warningText ? [{ type: "text" as const, text: warningText }] : []),
    ],
    details: {
      status: success ? "completed" : "failed",
      exitCode,
      durationMs: Date.now() - startedAt,
      aggregated: [stdout, stderr, errorText].filter(Boolean).join("\n"),
      cwd: params.workdir,
    } satisfies ExecToolDetails,
  };
}
