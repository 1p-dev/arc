import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
  addAllowlistEntry,
  analyzeShellCommand,
  type ExecAsk,
  type ExecSecurity,
  buildEnforcedShellCommand,
  evaluateShellAllowlist,
  recordAllowlistUse,
  resolveApprovalAuditCandidatePath,
  requiresExecApproval,
  resolveAllowAlwaysPatterns,
} from "../infra/exec-approvals.js";
import {
  describeInterpreterInlineEval,
  detectInterpreterInlineEvalArgv,
} from "../infra/exec-inline-eval.js";
import { detectCommandObfuscation } from "../infra/exec-obfuscation-detect.js";
import type { SafeBinProfile } from "../infra/exec-safe-bin-policy.js";
import { logInfo } from "../logger.js";
import { findVaultReferenceOccurrences } from "../vault/agent-exec-use.js";
import { markBackgrounded, tail } from "./bash-process-registry.js";
import {
  buildExecApprovalRequesterContext,
  buildExecApprovalTurnSourceContext,
  registerExecApprovalRequestForHostOrThrow,
} from "./bash-tools.exec-approval-request.js";
import {
  buildDefaultExecApprovalRequestArgs,
  buildExecApprovalFollowupTarget,
  buildExecApprovalPendingToolResult,
  createExecApprovalDecisionState,
  createAndRegisterDefaultExecApprovalRequest,
  resolveApprovalDecisionOrUndefined,
  resolveExecHostApprovalContext,
  sendExecApprovalFollowupResult,
} from "./bash-tools.exec-host-shared.js";
import {
  DEFAULT_NOTIFY_TAIL_CHARS,
  createApprovalSlug,
  normalizeNotifyOutput,
  runExecProcess,
} from "./bash-tools.exec-runtime.js";
import type { ExecToolDetails } from "./bash-tools.exec-types.js";

export type ProcessGatewayAllowlistParams = {
  command: string;
  platform?: NodeJS.Platform;
  workdir: string;
  env: Record<string, string>;
  requestedEnv?: Record<string, string>;
  pty: boolean;
  timeoutSec?: number;
  defaultTimeoutSec: number;
  security: ExecSecurity;
  ask: ExecAsk;
  safeBins: Set<string>;
  safeBinProfiles: Readonly<Record<string, SafeBinProfile>>;
  strictInlineEval?: boolean;
  agentId?: string;
  sessionKey?: string;
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  scopeKey?: string;
  warnings: string[];
  notifySessionKey?: string;
  approvalRunningNoticeMs: number;
  maxOutput: number;
  pendingMaxOutput: number;
  trustedSafeBinDirs?: ReadonlySet<string>;
  waitForApproval?: boolean;
  /** Prepare isolated execution after an asynchronous approval, before process spawn. */
  prepareApprovedExecution?: (input: { execCommandOverride?: string }) => Promise<{
    execCommand: string;
    env: Record<string, string>;
  }>;
  /** Immutable refs were parsed from an explicit easy-vault command. */
  vaultReferenceUse?: boolean;
  /** The command will be wrapped by easy-vault and the binding must open before spawn. */
  vaultBindingUse?: boolean;
  /** A strict connected-tool command whose Vault item access is checked before spawn. */
  vaultConnectionUse?: boolean;
};

export type ProcessGatewayAllowlistResult = {
  execCommandOverride?: string;
  pendingResult?: AgentToolResult<ExecToolDetails>;
};

function isEasyVaultExecutable(executable: string | undefined): boolean {
  return executable === "easy-vault" || executable === "/usr/local/bin/easy-vault";
}

function isAnalyzableEasyVaultReferenceCommand(
  params: ProcessGatewayAllowlistParams,
  segments: ReturnType<typeof analyzeShellCommand>["segments"],
): boolean {
  if (!params.vaultReferenceUse || segments.length === 0) {
    return false;
  }
  const commandReferenceCount = findVaultReferenceOccurrences(params.command).length;
  if (commandReferenceCount === 0) {
    return false;
  }
  const mediatedReferenceCount = segments.reduce(
    (count, segment) =>
      isEasyVaultExecutable(segment.argv[0])
        ? count + findVaultReferenceOccurrences(segment.raw).length
        : count,
    0,
  );
  return mediatedReferenceCount === commandReferenceCount;
}

export async function processGatewayAllowlist(
  params: ProcessGatewayAllowlistParams,
): Promise<ProcessGatewayAllowlistResult> {
  const platform = params.platform ?? process.platform;
  const { approvals, hostSecurity, hostAsk, askFallback } = resolveExecHostApprovalContext({
    agentId: params.agentId,
    security: params.security,
    ask: params.ask,
    host: "gateway",
  });
  const allowlistEval = evaluateShellAllowlist({
    command: params.command,
    allowlist: approvals.allowlist,
    safeBins: params.safeBins,
    safeBinProfiles: params.safeBinProfiles,
    cwd: params.workdir,
    env: params.env,
    platform,
    trustedSafeBinDirs: params.trustedSafeBinDirs,
  });
  const allowlistMatches = allowlistEval.allowlistMatches;
  const analysisOk = allowlistEval.analysisOk;
  const allowlistSatisfied =
    hostSecurity === "allowlist" && analysisOk ? allowlistEval.allowlistSatisfied : false;
  // Linux allowlist evaluation can stop after the first unsatisfied chain part,
  // so its returned segments are only a prefix. Reference ownership needs a
  // complete, independent shell-shape parse. The same parse remains the fallback
  // when allowlist analysis rejects a quoted line continuation.
  const shellShapeAnalysis =
    params.vaultReferenceUse === true || !analysisOk
      ? analyzeShellCommand({
          command: params.command,
          cwd: params.workdir,
          env: params.env,
          // easy-vault is a Linux/POSIX runtime boundary even when this source is
          // exercised by the Windows development test runner.
          platform: params.vaultReferenceUse === true ? "linux" : platform,
        })
      : null;
  const securitySegments =
    params.vaultReferenceUse === true
      ? shellShapeAnalysis?.ok
        ? shellShapeAnalysis.segments
        : []
      : analysisOk
        ? allowlistEval.segments
        : shellShapeAnalysis?.ok
          ? shellShapeAnalysis.segments
          : [];
  const vaultReferenceCommand = isAnalyzableEasyVaultReferenceCommand(params, securitySegments);
  if (params.vaultReferenceUse === true && !vaultReferenceCommand) {
    throw new Error(
      "exec denied: every Vault reference must be inside a parsed easy-vault command. Analysable chains and pipelines are supported, but references in sibling commands or unparseable shell shapes are not.",
    );
  }
  // All mediated forms fail closed before process spawn. Immutable refs and
  // connected-tool refs are checked by the trusted bridge, while structured
  // bindings are opened and registered with the destination-scoped broker.
  // Their Vault access replaces generic command approval, but the explicit
  // heredoc, inline-eval and obfuscation guards below still apply.
  const vaultMediatedCommand =
    vaultReferenceCommand || params.vaultBindingUse === true || params.vaultConnectionUse === true;
  const inlineEvalHit =
    params.strictInlineEval === true
      ? (securitySegments
          .map((segment) =>
            detectInterpreterInlineEvalArgv(segment.resolution?.effectiveArgv ?? segment.argv),
          )
          .find((entry) => entry !== null) ?? null)
      : null;
  if (inlineEvalHit) {
    params.warnings.push(
      `Warning: strict inline-eval mode requires explicit approval for ${describeInterpreterInlineEval(
        inlineEvalHit,
      )}.`,
    );
  }
  let enforcedCommand: string | undefined;
  if (hostSecurity === "allowlist" && analysisOk && allowlistSatisfied) {
    const enforced = buildEnforcedShellCommand({
      command: params.command,
      segments: allowlistEval.segments,
      platform: process.platform,
    });
    if (!enforced.ok || !enforced.command) {
      throw new Error(`exec denied: allowlist execution plan unavailable (${enforced.reason})`);
    }
    enforcedCommand = enforced.command;
  }
  const obfuscation = detectCommandObfuscation(params.command);
  if (obfuscation.detected) {
    logInfo(`exec: obfuscation detected (gateway): ${obfuscation.reasons.join(", ")}`);
    params.warnings.push(`⚠️ Obfuscated command detected: ${obfuscation.reasons.join("; ")}`);
  }
  const recordMatchedAllowlistUse = (resolvedPath?: string) => {
    if (allowlistMatches.length === 0) {
      return;
    }
    const seen = new Set<string>();
    for (const match of allowlistMatches) {
      if (seen.has(match.pattern)) {
        continue;
      }
      seen.add(match.pattern);
      recordAllowlistUse(approvals.file, params.agentId, match, params.command, resolvedPath);
    }
  };
  const hasHeredocSegment = securitySegments.some((segment) =>
    segment.argv.some((token) => token.startsWith("<<")),
  );
  const requiresHeredocApproval =
    hostSecurity === "allowlist" &&
    hasHeredocSegment &&
    (vaultMediatedCommand || (analysisOk && allowlistSatisfied));
  const requiresInlineEvalApproval = inlineEvalHit !== null;
  const requiresAsk =
    (!vaultMediatedCommand &&
      requiresExecApproval({
        ask: hostAsk,
        security: hostSecurity,
        analysisOk,
        allowlistSatisfied,
      })) ||
    requiresHeredocApproval ||
    requiresInlineEvalApproval ||
    obfuscation.detected;
  if (requiresHeredocApproval) {
    params.warnings.push(
      "Warning: heredoc execution requires explicit approval in allowlist mode.",
    );
  }

  const vaultProtectedCommandRequested =
    params.vaultReferenceUse === true ||
    params.vaultBindingUse === true ||
    params.vaultConnectionUse === true;
  if (requiresAsk && params.waitForApproval && vaultProtectedCommandRequested) {
    throw new Error(
      "exec denied: this Vault-backed command shape needs a separate command approval that is not available in this execution path. Avoid heredocs, strict inline evaluation and obfuscation; keep each Vault reference inside an easy-vault command.",
    );
  }

  if (requiresAsk) {
    const requestArgs = buildDefaultExecApprovalRequestArgs({
      warnings: params.warnings,
      approvalRunningNoticeMs: params.approvalRunningNoticeMs,
      createApprovalSlug,
      turnSourceChannel: params.turnSourceChannel,
      turnSourceAccountId: params.turnSourceAccountId,
    });
    const registerGatewayApproval = async (approvalId: string) =>
      await registerExecApprovalRequestForHostOrThrow({
        approvalId,
        command: params.command,
        env: params.requestedEnv,
        workdir: params.workdir,
        host: "gateway",
        security: hostSecurity,
        ask: hostAsk,
        ...buildExecApprovalRequesterContext({
          agentId: params.agentId,
          sessionKey: params.sessionKey,
        }),
        resolvedPath: resolveApprovalAuditCandidatePath(
          allowlistEval.segments[0]?.resolution ?? null,
          params.workdir,
        ),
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
    } = await createAndRegisterDefaultExecApprovalRequest({
      ...requestArgs,
      register: registerGatewayApproval,
    });
    const resolvedPath = resolveApprovalAuditCandidatePath(
      allowlistEval.segments[0]?.resolution ?? null,
      params.workdir,
    );
    const effectiveTimeout =
      typeof params.timeoutSec === "number" ? params.timeoutSec : params.defaultTimeoutSec;
    const followupTarget = buildExecApprovalFollowupTarget({
      approvalId,
      command: params.command,
      host: "gateway",
      sessionKey: params.notifySessionKey,
      turnSourceChannel: params.turnSourceChannel,
      turnSourceTo: params.turnSourceTo,
      turnSourceAccountId: params.turnSourceAccountId,
      turnSourceThreadId: params.turnSourceThreadId,
    });

    const resolveApprovalOutcome = async (onFailure: () => void) => {
      const decision = await resolveApprovalDecisionOrUndefined({
        approvalId,
        preResolvedDecision,
        onFailure,
      });
      if (decision === undefined) {
        return { status: "failed" } as const;
      }

      const {
        baseDecision,
        approvedByAsk: initialApprovedByAsk,
        deniedReason: initialDeniedReason,
      } = createExecApprovalDecisionState({
        decision,
        askFallback,
        obfuscationDetected: obfuscation.detected,
      });
      let approvedByAsk = initialApprovedByAsk;
      let deniedReason = initialDeniedReason;

      if (baseDecision.timedOut && askFallback === "allowlist") {
        if (!analysisOk || !allowlistSatisfied) {
          deniedReason = "approval-timeout (allowlist-miss)";
        } else {
          approvedByAsk = true;
        }
      } else if (decision === "allow-once") {
        approvedByAsk = true;
      } else if (decision === "allow-always") {
        approvedByAsk = true;
        if (hostSecurity === "allowlist" && !requiresInlineEvalApproval) {
          const patterns = resolveAllowAlwaysPatterns({
            segments: allowlistEval.segments,
            cwd: params.workdir,
            env: params.env,
            platform: process.platform,
          });
          for (const pattern of patterns) {
            if (pattern) {
              addAllowlistEntry(approvals.file, params.agentId, pattern);
            }
          }
        }
      }

      if (hostSecurity === "allowlist" && (!analysisOk || !allowlistSatisfied) && !approvedByAsk) {
        deniedReason = deniedReason ?? "allowlist-miss";
      }

      return deniedReason
        ? ({ status: "denied", reason: deniedReason } as const)
        : ({ status: "approved" } as const);
    };

    if (params.waitForApproval) {
      const outcome = await resolveApprovalOutcome(() => {});
      if (outcome.status === "failed") {
        throw new Error("Exec approval request failed.");
      }
      if (outcome.status === "denied") {
        throw new Error(`exec denied: ${outcome.reason}`);
      }
      recordMatchedAllowlistUse(resolvedPath ?? undefined);
      return { execCommandOverride: enforcedCommand };
    }

    void (async () => {
      const outcome = await resolveApprovalOutcome(
        () =>
          void sendExecApprovalFollowupResult(followupTarget, {
            status: "failed",
            reason: "approval-request-failed",
          }),
      );
      if (outcome.status === "failed") {
        return;
      }
      if (outcome.status === "denied") {
        await sendExecApprovalFollowupResult(followupTarget, {
          status: "denied",
          reason: outcome.reason,
        });
        return;
      }

      recordMatchedAllowlistUse(resolvedPath ?? undefined);

      let run: Awaited<ReturnType<typeof runExecProcess>> | null = null;
      let prepared: { execCommand: string; env: Record<string, string> } | undefined;
      try {
        prepared = params.prepareApprovedExecution
          ? await params.prepareApprovedExecution({ execCommandOverride: enforcedCommand })
          : undefined;
      } catch {
        await sendExecApprovalFollowupResult(followupTarget, {
          status: "failed",
          reason: "secure-preparation-failed",
        });
        return;
      }
      try {
        run = await runExecProcess({
          command: params.command,
          execCommand: prepared?.execCommand ?? enforcedCommand,
          workdir: params.workdir,
          env: prepared?.env ?? params.env,
          sandbox: undefined,
          containerWorkdir: null,
          usePty: params.pty,
          warnings: params.warnings,
          maxOutput: params.maxOutput,
          pendingMaxOutput: params.pendingMaxOutput,
          notifyOnExit: false,
          notifyOnExitEmptySuccess: false,
          scopeKey: params.scopeKey,
          sessionKey: params.notifySessionKey,
          timeoutSec: effectiveTimeout,
        });
      } catch {
        await sendExecApprovalFollowupResult(followupTarget, {
          status: "failed",
          reason: "spawn-failed",
        });
        return;
      }

      markBackgrounded(run.session);

      const processOutcome = await run.promise;
      const output = normalizeNotifyOutput(
        tail(processOutcome.aggregated || "", DEFAULT_NOTIFY_TAIL_CHARS),
      );
      const exitCode = processOutcome.exitCode ?? undefined;
      await sendExecApprovalFollowupResult(
        followupTarget,
        processOutcome.timedOut || (exitCode !== undefined && exitCode !== 0)
          ? {
              status: "failed",
              reason: processOutcome.timedOut ? "timeout" : "non-zero-exit",
              output: output || undefined,
              exitCode,
              timedOut: processOutcome.timedOut,
            }
          : {
              status: "completed",
              output: output || undefined,
              exitCode,
            },
      );
    })();

    return {
      pendingResult: buildExecApprovalPendingToolResult({
        host: "gateway",
        command: params.command,
        cwd: params.workdir,
        warningText,
        approvalId,
        approvalSlug,
        expiresAtMs,
        initiatingSurface,
        sentApproverDms,
        unavailableReason,
      }),
    };
  }

  if (
    !vaultMediatedCommand &&
    hostSecurity === "allowlist" &&
    (!analysisOk || !allowlistSatisfied)
  ) {
    throw new Error("exec denied: allowlist miss");
  }

  recordMatchedAllowlistUse(
    resolveApprovalAuditCandidatePath(
      allowlistEval.segments[0]?.resolution ?? null,
      params.workdir,
    ) ?? undefined,
  );

  return { execCommandOverride: enforcedCommand };
}
