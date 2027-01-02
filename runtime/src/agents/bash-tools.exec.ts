import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { PERMISSION_MODE_POLICIES } from "../canon/exec-permission-modes.js";
import { normalizeLegacyVaultLauncherCommand } from "../canon/legacy-names.js";
import { loadConfig } from "../config/config.js";
import {
  applyGoogleWorkspaceConnectionEnvironment,
  isGoogleWorkspaceConnection,
  parseGoogleWorkspaceApiCommand,
  parseGoogleWorkspaceSchemaCommand,
} from "../connections/google-workspace-runtime.js";
import type { ConnectionRef, ConnectionRuntime } from "../connections/types.js";
import { buildAgentRuntimeBaseEnv } from "../infra/agent-runtime-env.js";
import { analyzeCompleteShellCommand } from "../infra/exec-approvals-allowlist.js";
import {
  type ExecHost,
  loadExecApprovals,
  maxAsk,
  minSecurity,
  resolveExecPermissionMode,
} from "../infra/exec-approvals.js";
import {
  type ExecMemoryClass,
  resolveExecMemoryClass,
  resolveExplicitExecMemoryMiB,
} from "../infra/exec-memory-class.js";
import { findDirectPermissionFileWrite } from "../infra/exec-permission-files.js";
import { prepareAgentExecRuntime, renderExecArgv } from "../infra/exec-runtime.js";
import { resolveExecSafeBinRuntimePolicy } from "../infra/exec-safe-bin-runtime-policy.js";
import { sanitizeHostExecEnvWithDiagnostics } from "../infra/host-env-security.js";
import { CgroupReader } from "../infra/resource-cgroup.js";
import {
  applyExecNodeHeap,
  bindExecMemoryReservation,
  DEFAULT_EXEC_LIGHTWEIGHT_MEMORY_MIB,
  releaseExecMemoryReservation,
  releaseExecMemoryReservationWhenSettled,
  reserveExecMemoryBudgetWithWait,
  type ExecMemoryBudget,
} from "../infra/resource-exec-budget.js";
import { resolveMemoryCeilingFor } from "../infra/resource-memory-ceiling.js";
import { getShellPathFromLoginShell, resolveShellEnvFallbackTimeoutMs } from "../infra/shell-env.js";
import { SIDEKICK_DEFAULT_NODE_HOST_POLICY } from "../infra/sidekick-contract.js";
import { logDebug, logInfo, logWarn } from "../logger.js";
import {
  extractCronJobIdFromSessionKey,
  isCronSessionKey,
  isSubagentSessionKey,
  parseAgentSessionKey,
  resolveAgentIdFromSessionKey,
} from "../routing/session-key.js";
import { describeRunNoticeReferencesInCommand, describeRunNoticeReferencesInEnv } from "../run-notice/exec-ref.js";
import { type MessageOrigin, originToRecord, turnIsInside } from "../sessions/message-origin.js";
import { isTeamChatSubagentSessionKey } from "../sessions/session-key-utils.js";
import { resolveShownDeviceName } from "../shared/device-name.js";
import {
  findVaultCommandRefs,
  findVaultReferenceOccurrences,
  prepareAgentExecVaultConnection,
  prepareAgentExecVaultImport,
  prepareAgentExecVaultReferenceUse,
  prepareAgentExecVaultUse,
  releaseAgentExecVaultUse,
  settleAgentExecVaultUse,
  type AgentExecVaultImportMetadata,
  type AgentExecVaultUse,
} from "../vault/agent-exec-use.js";
import { getVaultInstallationProfile } from "../vault/installation-profile.js";
import type { VaultRef } from "../vault/types.js";
import { resolveDefaultAgentId } from "./agent-scope.js";
import { markBackgrounded, shownTail } from "./bash-process-registry.js";
import { resolveExecElevation } from "./bash-tools.exec-elevation.js";
import { enforceProcessInspectionGrant, processGatewayAllowlist } from "./bash-tools.exec-host-gateway.js";
import { executeNodeHostCommand } from "./bash-tools.exec-host-node.js";
import { elevatedNodeHostRefusal, resolveExecHostRouting } from "./bash-tools.exec-host-routing.js";
import { resolveExecNodeSelection } from "./bash-tools.exec-node-select.js";
import { nodeVaultWrapperRefusal } from "./bash-tools.exec-node-shell-vault.js";
import { describeExecNulByte } from "./bash-tools.exec-nul-bytes.js";
import { resolveRequestedOutputFile } from "./bash-tools.exec-output-file.js";
import {
  DEFAULT_MAX_OUTPUT,
  DEFAULT_PATH,
  DEFAULT_PENDING_MAX_OUTPUT,
  EXEC_ASK_VALUES,
  EXEC_HOST_VALUES,
  EXEC_SECURITY_VALUES,
  type ExecProcessOutcome,
  applyPathPrepend,
  applyShellPath,
  normalizeExecAsk,
  normalizeExecHost,
  normalizeExecSecurity,
  normalizePathPrepend,
  registerExecCompletionCallback,
  resolveApprovalRunningNoticeMs,
  runExecProcess,
  execSchema,
} from "./bash-tools.exec-runtime.js";
import type { ExecToolDefaults, ExecToolDetails } from "./bash-tools.exec-types.js";
import { execWakeDelayMinutes } from "./bash-tools.exec-wake.js";
import {
  buildSandboxEnv,
  clampWithDefault,
  readEnvInt,
  resolveSandboxWorkdir,
  resolveWorkdir,
  truncateMiddle,
} from "./bash-tools.shared.js";
import { confirmRefusalWords } from "./confirm/call.js";
import { recordConfirmedCall } from "./confirm/record.js";
import { consumeConfirmToken, issueConfirmToken } from "./confirm/tokens.js";
import { resolveExecApprovalLeadChat } from "./exec-approval-lead.js";
import { findExecConfirmClass } from "./exec-confirm/classes.js";
import { execHardStopRefusal } from "./exec-confirm/gate.js";
import { cleanConfirmReason } from "./exec-confirm/reason.js";
import { recordConfirmedRun } from "./exec-confirm/record.js";
import { buildPermissionFileWriteResult } from "./exec-confirm/result.js";
import { execRedactionMarkerNotice } from "./redaction-marker-notice.js";
import { policyMayName, repoRulesNoticeFor } from "./repo-rules/notice.js";
import { assertSandboxPath } from "./sandbox-paths.js";
import { resolveSessionProjectWorkspace } from "./session-project-workspace.js";
import { getShellConfig } from "./shell-utils.js";
import { failedTextResult, textResult, ToolInputError } from "./tools/common.js";
import { listNodes } from "./tools/nodes-utils.js";
import { deviceTakeOverRefusal } from "./tools/policy/device-take-over.js";
import { resolveOperatorDeviceRefusal } from "./tools/policy/operator-devices.js";
import { PlatformRefusalError } from "./tools/tool-refusal.js";
import { readHeldRunTurnOrigin } from "./turn-origin.js";
import { workspaceWriteNotice } from "./workspace-write-notice.js";

export type { BashSandboxConfig } from "./bash-tools.shared.js";
export type { ExecElevatedDefaults, ExecToolDefaults, ExecToolDetails } from "./bash-tools.exec-types.js";

const GOOGLE_WORKSPACE_ADAPTER = "google-workspace";

function resolveRequestedExecOption<T extends string>(params: {
  name: "host" | "security" | "ask";
  value: unknown;
  allowedValues: readonly T[];
  normalize: (value?: string | null) => T | null;
}): T | null {
  if (params.value === undefined) {
    return null;
  }
  if (typeof params.value === "string") {
    const normalized = params.normalize(params.value);
    if (normalized !== null && params.allowedValues.includes(normalized)) {
      return normalized;
    }
  }
  throw new Error(
    `Invalid exec ${params.name} ${JSON.stringify(params.value)}. Expected one of: ${params.allowedValues.join(", ")}.`,
  );
}

export type ExecToolDependencies = {
  getConnectionRuntime?: () => ConnectionRuntime | undefined;
  getSessionProjectId?: (sessionKey: string) => string;
};

type ExecConnectionRef = VaultRef | ConnectionRef;

/**
 * The call with a Vault launcher named as an older build installed it
 * (`easy-vault env K='vault:{id}' cmd`) spelled as this build's. A command
 * copied from a skill, note or scheduled task written before the rename named
 * a program the rename removed, and every check below finds the mediated
 * segment by the launcher's current name. The stored text is never touched;
 * only this call is read.
 */
function withCurrentVaultLauncher<T extends { command: string }>(params: T): T {
  if (typeof params.command !== "string") {
    return params;
  }
  const command = normalizeLegacyVaultLauncherCommand(params.command);
  if (command === params.command) {
    return params;
  }
  logDebug("exec: a command named the pre-rename Vault launcher (easy-vault); read as player-one-vault");
  return { ...params, command };
}

function normalizeGoogleWorkspaceConnectionRef(ref: ExecConnectionRef): {
  itemRef: VaultRef;
  connectionRef: ConnectionRef;
} {
  if (ref.source === "vault" && ref.provider === "player-one" && ref.id.trim()) {
    const id = ref.id.trim();
    return {
      itemRef: { source: "vault", provider: "player-one", id },
      connectionRef: {
        source: "connection",
        provider: "player-one",
        adapter: GOOGLE_WORKSPACE_ADAPTER,
        id,
      },
    };
  }
  if (
    ref.source === "connection" &&
    ref.provider === "player-one" &&
    ref.adapter === GOOGLE_WORKSPACE_ADAPTER &&
    ref.id.trim()
  ) {
    const id = ref.id.trim();
    return {
      itemRef: { source: "vault", provider: "player-one", id },
      connectionRef: { ...ref, id },
    };
  }
  throw new Error("The selected connection is not a Google Workspace connection.");
}

function vaultUseSessionIds(vaultUse: AgentExecVaultUse): string[] {
  return [
    ...new Set(
      (vaultUse.sessionIds?.length ? vaultUse.sessionIds : [vaultUse.sessionId])
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
}

function workspaceNoticeText(notice: string | undefined): string {
  return notice ? `${notice}\n` : "";
}

/**
 * Warnings ride in their OWN text content block, after the command's output.
 *
 * #386 kept the sandbox-fallback warning out of the tool result entirely,
 * because a banner prefixed onto every exec output corrupts callers that parse
 * that output; the 0.3.197 shakedown (N5) established the other half, that the
 * caller the sentence addresses must see it. Prefixing satisfied the second and
 * broke the first: `exec PATH handling > prepends configured path entries` split
 * the result text on the path delimiter and found the first entry welded to a
 * warning sentence.
 *
 * A second block satisfies both. The output block is byte-for-byte what the
 * command printed, and the model still reads the warning, because every text
 * block of a tool result reaches it (`extractToolResultText` joins them). It is
 * also the shape that survives a long run: truncation is applied per block
 * (`sanitizeToolResult`), so a warning appended INSIDE the output block would be
 * the first thing cut, exactly when the output is most confusing.
 *
 * The output stays first, so a caller reading the first text block -- which is
 * what every reader in this tree does -- reads the command's output and nothing
 * else.
 */
function withWarningBlock<TDetails>(
  result: AgentToolResult<TDetails>,
  warningText: string | undefined,
): AgentToolResult<TDetails> {
  const warning = warningText?.trim();
  if (warning) {
    result.content.push({ type: "text", text: warning });
  }
  return result;
}

export function buildExecForegroundResult(params: {
  outcome: ExecProcessOutcome;
  cwd?: string;
  workspace?: string;
  workspaceNotice?: string;
  warningText?: string;
  /** Where `outputFile` saved stdout; the output text already names it. */
  outputFile?: { path: string; bytes: number };
}): AgentToolResult<ExecToolDetails> {
  const workspaceText = workspaceNoticeText(params.workspaceNotice);
  if (params.outcome.status === "failed") {
    return withWarningBlock(
      failedTextResult(`${workspaceText}${params.outcome.reason}`, {
        status: "failed",
        exitCode: params.outcome.exitCode ?? null,
        durationMs: params.outcome.durationMs,
        aggregated: params.outcome.aggregated,
        cwd: params.cwd,
        workspace: params.workspace,
        ...(params.outputFile ? { outputFile: params.outputFile } : {}),
      }),
      params.warningText,
    );
  }
  return withWarningBlock(
    textResult(`${workspaceText}${params.outcome.aggregated || "(no output)"}`, {
      status: "completed",
      exitCode: params.outcome.exitCode,
      durationMs: params.outcome.durationMs,
      aggregated: params.outcome.aggregated,
      cwd: params.cwd,
      workspace: params.workspace,
      ...(params.outputFile ? { outputFile: params.outputFile } : {}),
    }),
    params.warningText,
  );
}

function extractScriptTargetFromCommand(
  command: string,
): { kind: "python"; relOrAbsPath: string } | { kind: "node"; relOrAbsPath: string } | null {
  const raw = command.trim();
  if (!raw) {
    return null;
  }

  // Intentionally simple parsing: we only support common forms like
  //   python file.py
  //   python3 -u file.py
  //   node --experimental-something file.js
  // If the command is more complex (pipes, heredocs, quoted paths with spaces), skip preflight.
  const pythonMatch = raw.match(/^\s*(python3?|python)\s+(?:-[^\s]+\s+)*([^\s]+\.py)\b/i);
  if (pythonMatch?.[2]) {
    return { kind: "python", relOrAbsPath: pythonMatch[2] };
  }
  const nodeMatch = raw.match(/^\s*(node)\s+(?:--[^\s]+\s+)*([^\s]+\.js)\b/i);
  if (nodeMatch?.[2]) {
    return { kind: "node", relOrAbsPath: nodeMatch[2] };
  }

  return null;
}

async function validateScriptFileForShellBleed(params: { command: string; workdir: string }): Promise<void> {
  const target = extractScriptTargetFromCommand(params.command);
  if (!target) {
    return;
  }

  const absPath = path.isAbsolute(target.relOrAbsPath)
    ? path.resolve(target.relOrAbsPath)
    : path.resolve(params.workdir, target.relOrAbsPath);

  // Best-effort: only validate if file exists and is reasonably small.
  let stat: { isFile(): boolean; size: number };
  try {
    await assertSandboxPath({
      filePath: absPath,
      cwd: params.workdir,
      root: params.workdir,
    });
    stat = await fs.stat(absPath);
  } catch {
    return;
  }
  if (!stat.isFile()) {
    return;
  }
  if (stat.size > 512 * 1024) {
    return;
  }

  const content = await fs.readFile(absPath, "utf-8");

  // Common failure mode: shell env var syntax leaking into Python/JS.
  // We deliberately match all-caps/underscore vars to avoid false positives with `$` as a JS identifier.
  const envVarRegex = /\$[A-Z_][A-Z0-9_]{1,}/g;
  const first = envVarRegex.exec(content);
  if (first) {
    const idx = first.index;
    const before = content.slice(0, idx);
    const line = before.split("\n").length;
    const token = first[0];
    throw new Error(
      [
        `exec preflight: detected likely shell variable injection (${token}) in ${target.kind} script: ${path.basename(
          absPath,
        )}:${line}.`,
        target.kind === "python"
          ? `In Python, use os.environ.get(${JSON.stringify(token.slice(1))}) instead of raw ${token}.`
          : `In Node.js, use process.env[${JSON.stringify(token.slice(1))}] instead of raw ${token}.`,
        "(If this is inside a string literal on purpose, escape it or restructure the code.)",
      ].join("\n"),
    );
  }

  // Another recurring pattern from the issue: shell commands accidentally emitted as JS.
  if (target.kind === "node") {
    const firstNonEmpty = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    if (firstNonEmpty && /^NODE\b/.test(firstNonEmpty)) {
      throw new Error(
        `exec preflight: JS file starts with shell syntax (${firstNonEmpty}). ` +
          `This looks like a shell command, not JavaScript.`,
      );
    }
  }
}

/**
 * Refuse a Vault reference handed to a child through the `env` parameter (#422).
 *
 * References are resolved from a command's ARGV, by player-one-vault, and only for the
 * item ids the runtime authorised into `PLAYER_ONE_VAULT_REF_CAPABILITIES`. Nothing
 * looks at `env`, so a placeholder put there reaches the child verbatim: the
 * command then runs with a credential-shaped string that is not a credential,
 * and fails somewhere far from the cause -- or worse, proceeds unauthenticated
 * as though that were intended. There is no indirect route either, because
 * player-one-vault rejects any reference the runtime did not prepare a capability for.
 *
 * Fail at the boundary instead, naming the form that does work.
 */
function describeVaultReferencesInEnv(env: Record<string, string> | undefined): string | null {
  if (!env) {
    return null;
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") {
      continue;
    }
    const [itemId] = findVaultReferenceOccurrences(value);
    if (!itemId) {
      continue;
    }
    return `exec denied: the env parameter does not resolve Vault references, so '${key}' would reach the command as literal text. Pass it through the command instead: player-one-vault env ${key}=vault:{${itemId}} -- <command>.`;
  }
  return null;
}

export function resolveExecStartingOrigin(defaults: ExecToolDefaults | undefined): MessageOrigin | undefined {
  const startingTurn =
    defaults?.operatorDeviceTurn?.origin ??
    readHeldRunTurnOrigin(defaults?.operatorDeviceTurn?.runId ?? defaults?.runId);
  if (!startingTurn) {
    return undefined;
  }
  if (turnIsInside(startingTurn)) {
    return "operator";
  }
  return originToRecord(startingTurn) ?? "api";
}

const EXEC_CALLBACK_CLOSING =
  "The callback survives a gateway restart, up to three delivery attempts. Before you finish, tell the user in one short sentence that the command is still running and the chat will carry on by itself when it completes.";

/** What a backgrounded command's result says about how its exit reaches the chat. */
function describeExecCompletionWake(sessionKey: string | undefined): string {
  const lateMinutes = sessionKey ? execWakeDelayMinutes(sessionKey) : undefined;
  if (lateMinutes === undefined) {
    return `Completion is registered and will arrive automatically in this chat. The chat is free for other work. Do not poll for completion. Use the process tool only to inspect logs, provide input or cancel the command. ${EXEC_CALLBACK_CLOSING}`;
  }
  return `Completion is registered, but this chat has used up its wakes from background commands for now, so the end may come in a summary up to ${lateMinutes} minutes late. The chat is free for other work. If you need the result sooner, keep the run active and use the process tool with a bounded poll. ${EXEC_CALLBACK_CLOSING}`;
}

export function createExecTool(
  defaults?: ExecToolDefaults,
  dependencies: ExecToolDependencies = {},
  // oxlint-disable-next-line typescript/no-explicit-any
): AgentTool<any, ExecToolDetails> {
  const defaultBackgroundMs = clampWithDefault(
    defaults?.backgroundMs ?? readEnvInt("PI_BASH_YIELD_MS"),
    10_000,
    10,
    120_000,
  );
  const allowBackground = defaults?.allowBackground ?? true;
  // Latched so the standing "no sandbox runtime" condition is reported once per
  // tool instance rather than on every command (#386).
  let warnedNoSandboxRuntime = false;
  const defaultTimeoutSec =
    typeof defaults?.timeoutSec === "number" && defaults.timeoutSec > 0 ? defaults.timeoutSec : 1800;
  const defaultPathPrepend = normalizePathPrepend(defaults?.pathPrepend);
  const { safeBins, safeBinProfiles, trustedSafeBinDirs, unprofiledSafeBins, unprofiledInterpreterSafeBins } =
    resolveExecSafeBinRuntimePolicy({
      local: {
        safeBins: defaults?.safeBins,
        safeBinTrustedDirs: defaults?.safeBinTrustedDirs,
        safeBinProfiles: defaults?.safeBinProfiles,
      },
      onWarning: (message) => {
        logInfo(message);
      },
    });
  if (unprofiledSafeBins.length > 0) {
    logInfo(
      `exec: ignoring unprofiled safeBins entries (${unprofiledSafeBins.toSorted().join(", ")}); use allowlist or define tools.exec.safeBinProfiles.<bin>`,
    );
  }
  if (unprofiledInterpreterSafeBins.length > 0) {
    logInfo(
      `exec: interpreter/runtime binaries in safeBins (${unprofiledInterpreterSafeBins.join(", ")}) are unsafe without explicit hardened profiles; prefer allowlist entries`,
    );
  }
  const notifyOnExit = defaults?.notifyOnExit !== false;
  const notifyOnExitEmptySuccess = defaults?.notifyOnExitEmptySuccess === true;
  const notifySessionKey = defaults?.sessionKey?.trim() || undefined;
  // Scheduled and orchestrated runs own their own wait (engram: exec and
  // process runtime, "Orchestration ownership"): a callback into a job worker,
  // generic subagent, or cron session would start a turn the coordinator or
  // scheduler never asked for, so none is registered. Team-chat helpers
  // (`...:subagent:a2a-...`) narrow that rule: they behave like interactive
  // chats that end their turn and expect completion wakes, while job workers
  // (`...:subagent:job-...`), generic subagents, and cron keep owning their own
  // wait. The tool result still says when omission is by design (0.3.230
  // shakedown, 13).
  const orchestratedRun =
    isCronSessionKey(notifySessionKey) ||
    (isSubagentSessionKey(notifySessionKey) && !isTeamChatSubagentSessionKey(notifySessionKey));
  const allowCompletionCallback = notifyOnExit && !orchestratedRun;
  const approvalRunningNoticeMs = resolveApprovalRunningNoticeMs(defaults?.approvalRunningNoticeMs);
  // Derive agentId only when sessionKey is an agent session key.
  const parsedAgentSession = parseAgentSessionKey(defaults?.sessionKey);
  const agentId =
    defaults?.agentId ?? (parsedAgentSession ? resolveAgentIdFromSessionKey(defaults?.sessionKey) : undefined);
  // What a confirmation token is bound to as "this run": the run id when the
  // runner gave one, else this tool instance, which lives for one run.
  const confirmRunId = defaults?.runId?.trim() || `exec-tool:${randomUUID()}`;

  return {
    name: "exec",
    label: "exec",
    description:
      "Execute shell commands. host=node runs on the user's own computer through Sidekick when one is attached; the shell persists across calls, so a cd or an exported variable is still there on the next call, and Vault references work inline on macOS and Linux (not on Windows; run commands that use Vault references on the gateway host with player-one-vault or on a macOS or Linux computer instead). In an ordinary interactive chat, use the default yieldMs of 10000, or another short sensible window, so the chat is free while a one-shot in-memory completion callback waits in the same session; do not poll for it. Never use that callback inside an orchestrated background task or while acting as its worker, including scheduled tasks; keep that run active until its command finishes and report through its own lifecycle. The callback survives a gateway restart, up to three delivery attempts; after a restart the exit status itself is not available, so the wake says so. Use pty=true for TTY-required commands (terminal UIs, coding agents). A recursive forced delete (rm -rf in any spelling) does not run on the first call: exec answers confirm-required with what each target is and a one-time token; check the targets, then run the same command again with confirm and a reason. Nothing unlocks a delete of the filesystem root, a home folder, Arc's own folders or a protected path.",
    parameters: execSchema,
    execute: async (_toolCallId, args, signal, onUpdate) => {
      const given = args as {
        command: string;
        workdir?: string;
        outputFile?: unknown;
        env?: Record<string, string>;
        vaultBinding?: string;
        vaultImport?: AgentExecVaultImportMetadata;
        connectionRef?: ExecConnectionRef;
        yieldMs?: number;
        background?: boolean;
        memoryClass?: "standard" | "lightweight";
        memoryMiB?: number;
        timeout?: number;
        pty?: boolean;
        elevated?: boolean;
        host?: unknown;
        security?: unknown;
        ask?: unknown;
        node?: string;
        shell?: string;
        maxOutput?: number;
        confirm?: string;
        reason?: string;
      };
      const params = withCurrentVaultLauncher(given);

      if (!params.command) {
        throw new Error("Provide a command to start.");
      }
      const nulByte = describeExecNulByte(params);
      if (nulByte) {
        throw new ToolInputError(nulByte);
      }
      // The agent's own confirmation of a confirm-class command, which needs a
      // reason (exec-confirm/gate.ts). Checked here, before anything is spent.
      const confirmArg = params.confirm?.trim() || undefined;
      const confirmReason = cleanConfirmReason(params.reason);
      if (confirmArg && !confirmReason) {
        throw new ToolInputError(
          "confirm needs a reason: say in a sentence why this command is needed, and run it again with the same confirm token.",
        );
      }
      // Deferred rather than thrown here: a Sidekick computer substitutes
      // environment values itself, and which computer this is is not known
      // until the host and node are resolved below. Every other host still
      // refuses at the first opportunity, which is where `host` is settled.
      const envVaultRefusal = describeVaultReferencesInEnv(params.env);
      // A run_notice reference in `command` would expand onto a command line
      // and into `ps`, so it is refused on every host; in `env` it is deferred
      // until the Sidekick node host is settled, just like Vault env refs.
      const commandRunNoticeRefusal = describeRunNoticeReferencesInCommand(params.command);
      if (commandRunNoticeRefusal) {
        throw new PlatformRefusalError(commandRunNoticeRefusal);
      }
      const envRunNoticeRefusal = describeRunNoticeReferencesInEnv(params.env);
      const requestedHost = resolveRequestedExecOption({
        name: "host",
        value: params.host,
        allowedValues: EXEC_HOST_VALUES,
        normalize: normalizeExecHost,
      });
      const requestedSecurity = resolveRequestedExecOption({
        name: "security",
        value: params.security,
        allowedValues: EXEC_SECURITY_VALUES,
        normalize: normalizeExecSecurity,
      });
      const requestedAsk = resolveRequestedExecOption({
        name: "ask",
        value: params.ask,
        allowedValues: EXEC_ASK_VALUES,
        normalize: normalizeExecAsk,
      });
      const vaultBindingId = params.vaultBinding?.trim();
      const vaultImport = params.vaultImport;
      const connectionRef = params.connectionRef;
      const googleWorkspaceSchema = parseGoogleWorkspaceSchemaCommand(params.command);
      const googleWorkspaceApi = parseGoogleWorkspaceApiCommand(params.command);
      const directGoogleWorkspaceCommand = Boolean(googleWorkspaceSchema || googleWorkspaceApi);
      const vaultCommandRefs = findVaultCommandRefs(params.command);
      if (
        [Boolean(vaultBindingId), vaultCommandRefs.length > 0, Boolean(connectionRef), Boolean(vaultImport)].filter(
          Boolean,
        ).length > 1
      ) {
        throw new Error(
          "Use only one of connectionRef, player-one-vault refs, vaultBinding or vaultImport for a command.",
        );
      }
      if (connectionRef && !googleWorkspaceSchema && !googleWorkspaceApi) {
        throw new Error("connectionRef is accepted only for a direct Google Workspace schema or API command.");
      }
      const googleWorkspaceRefs = connectionRef ? normalizeGoogleWorkspaceConnectionRef(connectionRef) : undefined;
      const vaultUseRequested = Boolean(vaultBindingId || vaultCommandRefs.length > 0);
      const connectedRuntimeRequested = Boolean(connectionRef);
      const vaultImportRequested = Boolean(vaultImport);
      const isolatedConnectionRequested = vaultUseRequested || connectedRuntimeRequested || vaultImportRequested;
      if (isolatedConnectionRequested && !agentId) {
        throw new Error("Secure Vault command use requires an agent runtime identity.");
      }

      const maxOutput = DEFAULT_MAX_OUTPUT;
      const pendingMaxOutput = DEFAULT_PENDING_MAX_OUTPUT;
      // A per-call ceiling, clamped to the hard cap the tool has always had.
      // It reaches the node hosts only; a local run already streams into the
      // registry under the same cap.
      const modelAskedForOutputChars = typeof params.maxOutput === "number" && Number.isFinite(params.maxOutput);
      const requestedMaxOutput = modelAskedForOutputChars
        ? Math.max(1_000, Math.min(DEFAULT_MAX_OUTPUT, Math.floor(params.maxOutput as number)))
        : DEFAULT_MAX_OUTPUT;
      // Undefined means "the model did not ask", which is a different state from
      // "the model asked for the default": on a Sidekick computer the first
      // holds the whole run for paging and the second caps it at the wire.
      const requestedOutputChars = modelAskedForOutputChars ? requestedMaxOutput : undefined;
      const warnings: string[] = [];
      const backgroundRequested = params.background === true;
      const yieldRequested = typeof params.yieldMs === "number";
      if (vaultImportRequested && (backgroundRequested || yieldRequested || params.pty === true)) {
        throw new Error("vaultImport must run synchronously without yieldMs, background or PTY.");
      }
      if (!allowBackground && (backgroundRequested || yieldRequested)) {
        warnings.push("Warning: background execution is disabled; running synchronously.");
      }
      const yieldWindow = allowBackground
        ? backgroundRequested
          ? 0
          : clampWithDefault(params.yieldMs ?? defaultBackgroundMs, defaultBackgroundMs, 10, 120_000)
        : null;
      // One pure function of the elevation this RUN resolved and this call's own
      // arguments -- see bash-tools.exec-elevation.ts for why it is a module of
      // its own and what the v0.3.193 shakedown saw when it was not (N1).
      const elevation = resolveExecElevation({
        defaults: defaults?.elevated,
        requested: params.elevated,
        isolatedConnectionRequested,
        // An inherited default cannot apply to the user's own computer, and is
        // dropped there rather than turned into a refusal about a flag the
        // caller never sent (0.3.201 shakedown, N3).
        nodeHostRequested: requestedHost === "node",
        sandboxed: Boolean(defaults?.sandbox),
        messageProvider: defaults?.messageProvider,
        sessionKey: defaults?.sessionKey,
      });
      if (elevation.refusal) {
        // A configuration policy refusing, naming its own failing gates and its
        // own fix-it keys. The mai probe of 0.3.213 (abnormality 2) read this
        // sentence behind the full save_memory banner: `24ca5c197` scoped the
        // conversion to the `exec denied:` vocabulary, and this refusal does not
        // use those words. The mark is what decides it, not the words.
        throw new PlatformRefusalError(elevation.refusal);
      }
      const elevationDroppedForConnectedCommand = elevation.droppedForConnectedCommand;
      const elevationDroppedForNodeHost = elevation.droppedForNodeHost;
      const elevatedMode = elevation.mode;
      const elevatedRequested = elevation.elevated;
      if (elevatedRequested) {
        logInfo(`exec: elevated command ${truncateMiddle(params.command, 120)}`);
      } else if (elevationDroppedForConnectedCommand) {
        logInfo(
          `exec: running unelevated under the isolated runtime identity; this agent's default elevation does not apply to a connected command: ${truncateMiddle(
            params.command,
            120,
          )}`,
        );
      } else if (elevationDroppedForNodeHost) {
        logInfo(
          `exec: running unelevated on the user's Sidekick computer; this agent's default elevation applies to the gateway host only: ${truncateMiddle(
            params.command,
            120,
          )}`,
        );
      }
      // The agent's permission mode (private-repo/1p/plans/exec-approvals/
      // agent-permission-modes.md). Null until the permission-modes migration
      // has stamped one, and then every line below behaves as it did before.
      const storedPermission = resolveExecPermissionMode(loadExecApprovals(), agentId);
      const configuredHost = defaults?.host ?? (isolatedConnectionRequested ? "gateway" : "sandbox");
      let host: ExecHost = requestedHost ?? configuredHost;
      // Elevated forces the runtime host, so it bypasses host routing entirely
      // (it is the one genuine escape from the #386 contradiction below).
      if (elevatedRequested) {
        // Elevated forces the gateway host, so it cannot also honour a node
        // request. Taking the gateway silently is N4's defect in other clothes:
        // the caller asked for the user's own computer and would be told
        // nothing about where the command actually ran.
        //
        // Only reachable now when the CALL asked for elevation: an inherited
        // default was already dropped above, so this message can no longer
        // assert `elevated: true` of a caller who never sent it (N3).
        if (requestedHost === "node") {
          throw new PlatformRefusalError(elevatedNodeHostRefusal({ configuredHost }).message);
        }
        host = "gateway";
      } else {
        const routing = resolveExecHostRouting({
          requestedHost: requestedHost ?? undefined,
          configuredHost,
          configuredHostIsExplicit: defaults?.host !== undefined,
          sandboxRuntimeAvailable: Boolean(defaults?.sandbox),
          // Default "allow": a paired Sidekick computer is the user's own
          // opt-in, and its local access mode is the gate that matters.
          nodeHostPolicy: defaults?.nodeHost ?? SIDEKICK_DEFAULT_NODE_HOST_POLICY,
        });
        if (routing.kind === "refuse") {
          throw new PlatformRefusalError(routing.refusal.message);
        }
        host = routing.host;
        // Under a mode, where a command runs no longer changes what it is asked,
        // so the missing-sandbox note tells the agent nothing it can act on.
        if (routing.warning && !warnedNoSandboxRuntime && !storedPermission) {
          // Once per tool instance, and in BOTH places. The log line is for the
          // operator; the tool result is for the caller the sentence actually
          // addresses ("Set tools.exec.host explicitly"), which the 0.3.197
          // shakedown found never saw it (N5): four verbatim occurrences in the
          // container log, zero in any quoted tool result. It rides in its own
          // content block after the output (`withWarningBlock`), so it reaches
          // the caller without touching the bytes the command printed.
          warnedNoSandboxRuntime = true;
          logWarn(`exec: ${routing.warning}`);
          warnings.push(routing.warning);
        }
      }

      // The paired computer is the operator's own: a turn that is not theirs
      // is refused here, before a node is listed, whether it named the node or
      // the configured host sends every command there.
      if (host === "node") {
        // Exec on the paired computer is one of the calls the inside rule decides (`insideTurnDrives`).
        const deviceTurn = {
          ...(defaults?.operatorDeviceTurn ?? { sessionKey: defaults?.sessionKey, agentId: defaults?.agentId }),
          turnAct: true,
        };
        const deviceRefusal = resolveOperatorDeviceRefusal(deviceTurn, "computer");
        // A turn refused for its outside label alone may take the one command over (`device-take-over.ts`).
        const refusal = deviceRefusal
          ? await deviceTakeOverRefusal({
              refusal: deviceRefusal,
              turn: deviceTurn,
              tool: "exec",
              args: given as Record<string, unknown>,
              surface: "computer",
              // The computer the command will run on, picked as `executeNodeHostCommand` picks it.
              computerName: async () => {
                const selection = resolveExecNodeSelection({
                  nodes: await listNodes({}),
                  query: defaults?.node?.trim() || params.node?.trim(),
                });
                return selection.ok ? resolveShownDeviceName(selection.node) : undefined;
              },
            })
          : undefined;
        if (refusal) {
          throw new PlatformRefusalError(refusal);
        }
      }

      if (envVaultRefusal && host !== "node") {
        throw new PlatformRefusalError(envVaultRefusal);
      }
      if (envRunNoticeRefusal && host !== "node") {
        throw new PlatformRefusalError(envRunNoticeRefusal);
      }

      // A mode speaks for commands that run on this computer outside a jail:
      // Sidekick's own access level governs the user's computer, and a
      // sandboxed agent's commands run in its jail.
      const permission = host === "node" || (host === "sandbox" && defaults?.sandbox) ? null : storedPermission;
      const permissionPolicy = permission ? PERMISSION_MODE_POLICIES[permission.mode] : null;
      const configuredSecurity =
        permissionPolicy?.security ?? defaults?.security ?? (host === "sandbox" ? "deny" : "allowlist");
      let security = minSecurity(configuredSecurity, requestedSecurity ?? configuredSecurity);
      if (elevatedRequested && elevatedMode === "full") {
        security = "full";
      }
      // Keep local exec defaults in sync with exec-approvals.json when tools.exec.ask is unset.
      const configuredAsk = permissionPolicy?.ask ?? defaults?.ask ?? loadExecApprovals().defaults?.ask ?? "on-miss";
      let ask = maxAsk(configuredAsk, requestedAsk ?? configuredAsk);
      const bypassApprovals = elevatedRequested && elevatedMode === "full";
      if (bypassApprovals) {
        ask = "off";
      }

      // resolveExecHostRouting above owns every sandbox-unavailable refusal, so a
      // host of "sandbox" without a runtime can only be the tolerated implicit
      // default, which falls through to the runtime host with a warning attached.
      const sandbox = host === "sandbox" ? defaults?.sandbox : undefined;
      // A session that belongs to a project works in that project's workspace,
      // not the agent's own. An explicit `workdir` still wins -- this only
      // supplies the default the caller would otherwise have taken from the
      // agent workspace (#615).
      const projectWorkspace = resolveSessionProjectWorkspace(defaults?.sessionKey);
      const rawWorkdir = params.workdir?.trim() || projectWorkspace?.workspaceDir || defaults?.cwd || process.cwd();
      let workdir = rawWorkdir;
      let containerWorkdir = sandbox?.containerWorkdir;
      if (sandbox) {
        const resolved = await resolveSandboxWorkdir({
          workdir: rawWorkdir,
          sandbox,
          warnings,
        });
        workdir = resolved.hostWorkdir;
        containerWorkdir = resolved.containerWorkdir;
      } else {
        workdir = resolveWorkdir(rawWorkdir, warnings);
      }

      const installationProfile = getVaultInstallationProfile().profile;
      const inheritedBaseEnv = buildAgentRuntimeBaseEnv({
        sourceEnv: process.env,
        platform: process.platform,
        // A binding or immutable command ref is the explicit per-invocation cutover.
        // Legacy commands without either retain their compatibility environment.
        installationProfile: isolatedConnectionRequested ? "vault-native" : installationProfile,
      });
      // By the sandbox and not by the host's name: a call that names no host is "sandbox" by default, and without one
      // behind it the command runs on this computer, where its `env` has to reach it and be checked.
      const hostEnvResult = sandbox
        ? null
        : sanitizeHostExecEnvWithDiagnostics({
            baseEnv: inheritedBaseEnv,
            overrides: params.env,
            blockPathOverrides: true,
          });
      if (
        hostEnvResult &&
        params.env &&
        (hostEnvResult.rejectedOverrideBlockedKeys.length > 0 || hostEnvResult.rejectedOverrideInvalidKeys.length > 0)
      ) {
        const blockedKeys = hostEnvResult.rejectedOverrideBlockedKeys;
        const invalidKeys = hostEnvResult.rejectedOverrideInvalidKeys;
        const pathBlocked = blockedKeys.includes("PATH");
        if (pathBlocked && blockedKeys.length === 1 && invalidKeys.length === 0) {
          throw new Error("Security Violation: Custom 'PATH' variable is forbidden during host execution.");
        }
        if (blockedKeys.length === 1 && invalidKeys.length === 0) {
          throw new Error(
            `Security Violation: Environment variable '${blockedKeys[0]}' is forbidden during host execution.`,
          );
        }
        const details: string[] = [];
        if (blockedKeys.length > 0) {
          details.push(`blocked override keys: ${blockedKeys.join(", ")}`);
        }
        if (invalidKeys.length > 0) {
          details.push(`invalid non-portable override keys: ${invalidKeys.join(", ")}`);
        }
        const suffix = details.join("; ");
        if (pathBlocked) {
          throw new Error(`Security Violation: Custom 'PATH' variable is forbidden during host execution (${suffix}).`);
        }
        throw new Error(`Security Violation: ${suffix}.`);
      }

      let env =
        sandbox && host === "sandbox"
          ? buildSandboxEnv({
              defaultPath: DEFAULT_PATH,
              paramsEnv: params.env,
              sandboxEnv: sandbox.env,
              containerWorkdir: containerWorkdir ?? sandbox.containerWorkdir,
            })
          : (hostEnvResult?.env ?? inheritedBaseEnv);

      if (!sandbox && host === "gateway" && !params.env?.PATH) {
        const shellPath = getShellPathFromLoginShell({
          env: process.env,
          timeoutMs: resolveShellEnvFallbackTimeoutMs(process.env),
        });
        applyShellPath(env, shellPath);
      }

      // `tools.exec.pathPrepend` is only meaningful when exec runs locally (runtime) or in the sandbox.
      // Node hosts intentionally ignore request-scoped PATH overrides, so don't pretend this applies.
      if (host === "node" && defaultPathPrepend.length > 0) {
        warnings.push(
          "Warning: tools.exec.pathPrepend is ignored for host=node. Configure PATH on the node host/service instead.",
        );
      } else {
        applyPathPrepend(env, defaultPathPrepend);
      }

      const trustedWorkspaceRoot = defaults?.cwd?.trim();
      const usePty = params.pty === true && !sandbox;
      // `outputFile` (#883): the whole stdout into a workspace file, checked
      // here, before anything is asked or run, so a refusal costs nothing.
      const outputFile = resolveRequestedOutputFile({
        requested: params.outputFile,
        host,
        pty: params.pty === true,
        vaultImport: vaultImportRequested,
        workdir,
        workspaceRoots: [projectWorkspace?.workspaceDir, trustedWorkspaceRoot],
      });
      const prepareVaultImportRuntime = async () => {
        if (!vaultImport || !agentId) {
          throw new Error("Secure Vault import requires an agent runtime identity.");
        }
        const runtimeEnv: Record<string, string> = {
          ...env,
          PLAYER_ONE_SHELL: "exec",
        };
        const cronJobId = extractCronJobIdFromSessionKey(notifySessionKey);
        if (cronJobId) {
          runtimeEnv.PLAYER_ONE_CRON_JOB_ID = cronJobId;
        }
        const shell = getShellConfig();
        const runtime = await prepareAgentExecRuntime({
          command: params.command,
          workdir,
          env: runtimeEnv,
          usePty,
          shell: {
            command: "/usr/local/bin/player-one-vault",
            args: ["import", "--", shell.shell, ...shell.args],
          },
          augmentEnvironment: async ({ env: childEnv, runtimeIdentity }) => {
            const preparedImport = await prepareAgentExecVaultImport({
              metadata: vaultImport,
              agentId,
              sessionKey: defaults?.sessionKey,
              workspaceRoot: path.resolve(trustedWorkspaceRoot!),
              workdir,
              runtimeIdentity,
            });
            return { ...childEnv, ...preparedImport.environment };
          },
        });
        // The launcher wraps the shell, so the runner's own shell execs it.
        return { execCommand: renderExecArgv(runtime.argv), env: runtime.env };
      };

      // Reading a sibling process is gated by where the command REALLY runs,
      // not by the host it nominally resolved. `sandbox` is the only honest
      // marker: it is set when a jail will run the command and undefined when
      // the gateway host will, including the degraded state where an implicit
      // `sandbox` host has no runtime behind it and falls through to the
      // gateway with a warning. That state never reaches
      // `processGatewayAllowlist`, which is why three `/proc/1/...` reads ran
      // unrefused on mai at 0.3.205 while the gate was believed to be live.
      // `bypassApprovals` keeps its existing reach: an `elevated: "full"` run
      // already skips every gateway gate by design.
      // One rule whichever host the agent named (section 2 of the plan): under a
      // mode, a command that named no host and falls through to this computer
      // meets the same gate as one that named the gateway.
      const meetsGatewayGate = host === "gateway" || (permission !== null && host === "sandbox" && !sandbox);

      // A plain direct write to an approval or permission file asks the agent
      // to confirm once before running (Frank, 2 Dec 2026: stop idle messes,
      // not a security boundary). Hard stops (such as `rm -rf ~`) still refuse.
      let permissionFileConfirmed = false;
      if (permission && !sandbox) {
        const permissionFileHit = findDirectPermissionFileWrite(params.command, { cwd: workdir, env });
        if (permissionFileHit) {
          const confirmLine = {
            command: params.command,
            segments: analyzeCompleteShellCommand({
              command: params.command,
              cwd: workdir,
              env,
              platform: process.platform,
            }),
          };
          const hardStop = await execHardStopRefusal({
            line: confirmLine,
            context: { cwd: workdir, env, platform: process.platform },
            workspaceRoots: [projectWorkspace?.workspaceDir, trustedWorkspaceRoot].filter(
              (root): root is string => typeof root === "string" && root.trim() !== "",
            ),
          });
          if (hardStop) {
            throw new PlatformRefusalError(hardStop);
          }
          // When the same line also hits a gateway exec-confirm class (such as
          // `recursive-force-delete`), let that gate own the single confirm so
          // the two gates do not take turns consuming each other's tokens.
          const deferToGatewayConfirmGate =
            meetsGatewayGate && !bypassApprovals && findExecConfirmClass(confirmLine) !== null;
          if (!deferToGatewayConfirmGate) {
            const confirmBinding = {
              kind: "exec:permission-file-write",
              sessionKey: defaults?.sessionKey ?? "",
              runId: confirmRunId,
              parts: { command: params.command, cwd: workdir },
              fingerprint: JSON.stringify([permissionFileHit.label, permissionFileHit.target]),
            };
            const spent = confirmArg ? consumeConfirmToken(confirmArg, confirmBinding, Date.now()) : undefined;
            if (spent?.ok) {
              permissionFileConfirmed = true;
              void recordConfirmedCall({
                kind: confirmBinding.kind,
                tool: "exec",
                summary: `writing directly to ${permissionFileHit.label} (${permissionFileHit.target})`,
                reason: confirmReason,
                sessionKey: confirmBinding.sessionKey,
                runId: confirmRunId,
                data: { label: permissionFileHit.label, target: permissionFileHit.target },
              });
            } else {
              const now = Date.now();
              const { token, expiresAtMs } = issueConfirmToken(confirmBinding, now);
              return buildPermissionFileWriteResult({
                status: "confirm-required",
                class: "permission-file-write",
                classLabel: `direct write to ${permissionFileHit.label}`,
                command: params.command,
                cwd: workdir,
                label: permissionFileHit.label,
                target: permissionFileHit.target,
                ...(spent && !spent.ok
                  ? {
                      tokenNotAccepted: confirmRefusalWords(
                        spent,
                        "the target permission file changed since that token was issued",
                      ),
                    }
                  : {}),
                confirm: {
                  token,
                  expiresAtMs,
                  expiresInSeconds: Math.max(0, Math.round((expiresAtMs - now) / 1000)),
                  how: "Run exec again with exactly the same command and workdir, confirm set to this token and reason set to why it is needed. It works once, in this run only.",
                },
              });
            }
          }
        }
      }

      // Everything runs a read of another process without the Vault grant
      // (decision 1): an agent there already runs anything as the same user.
      if (!sandbox && host !== "node" && !bypassApprovals && permissionPolicy?.processInspectionAsks !== false) {
        await enforceProcessInspectionGrant({
          command: params.command,
          workdir,
          agentId,
          sessionKey: defaults?.sessionKey,
        });
      }

      const redactionNotice = execRedactionMarkerNotice(params.command);
      if (redactionNotice) {
        warnings.push(redactionNotice);
      }

      if (host === "node") {
        if (isolatedConnectionRequested) {
          throw new Error(nodeVaultWrapperRefusal(vaultCommandRefs.length > 0));
        }
        const startingOrigin = resolveExecStartingOrigin(defaults);
        return executeNodeHostCommand({
          command: params.command,
          configuredHost,
          workdir,
          requestedWorkdir: params.workdir?.trim() || undefined,
          vaultWorkspaceRoot: path.resolve(trustedWorkspaceRoot ?? workdir),
          env,
          requestedEnv: params.env,
          requestedShell: params.shell?.trim() || undefined,
          ...(startingOrigin ? { origin: startingOrigin } : {}),
          requestedNode: params.node?.trim(),
          boundNode: defaults?.node?.trim(),
          maxOutputBytes: requestedMaxOutput,
          requestedOutputChars,
          nodeOutput: defaults?.nodeOutput,
          startRequested: backgroundRequested || yieldRequested,
          // The same window this call would wait on the gateway host, so a
          // command that finishes inside it is reported as finished wherever
          // it ran. Zero for `background: true`, which never waits.
          yieldWindowMs: yieldWindow,
          notifyOnExit: allowCompletionCallback,
          scopeKey: defaults?.scopeKey,
          envVaultRefusal,
          envRunNoticeRefusal,
          sessionKey: defaults?.sessionKey,
          turnSourceChannel: defaults?.messageProvider,
          turnSourceTo: defaults?.currentChannelId,
          turnSourceAccountId: defaults?.accountId,
          turnSourceThreadId: defaults?.currentThreadTs,
          ...(defaults?.senderIsOwner === true ? { turnSourceOwner: true } : {}),
          agentId,
          security,
          ask,
          strictInlineEval: defaults?.strictInlineEval,
          timeoutSec: params.timeout,
          defaultTimeoutSec,
          approvalRunningNoticeMs,
          warnings,
          notifySessionKey,
          trustedSafeBinDirs,
          attended: defaults?.attended === true,
          runId: confirmRunId,
          ...(confirmArg && confirmReason ? { confirm: { token: confirmArg, reason: confirmReason } } : {}),
          ...(signal ? { signal } : {}),
        });
      }

      let confirmedRun: Awaited<ReturnType<typeof processGatewayAllowlist>>["confirmedRun"];
      if (meetsGatewayGate && !bypassApprovals) {
        const gatewayResult = await processGatewayAllowlist({
          command: params.command,
          workdir,
          env,
          requestedEnv: params.env,
          pty: params.pty === true && !sandbox,
          timeoutSec: params.timeout,
          defaultTimeoutSec,
          security,
          ask,
          safeBins,
          safeBinProfiles,
          strictInlineEval: defaults?.strictInlineEval,
          agentId,
          origin: resolveExecStartingOrigin(defaults),
          sessionKey: defaults?.sessionKey,
          turnSourceChannel: defaults?.messageProvider,
          turnSourceTo: defaults?.currentChannelId,
          turnSourceAccountId: defaults?.accountId,
          turnSourceThreadId: defaults?.currentThreadTs,
          ...(defaults?.senderIsOwner === true ? { turnSourceOwner: true } : {}),
          scopeKey: defaults?.scopeKey,
          warnings,
          notifySessionKey,
          approvalRunningNoticeMs,
          maxOutput,
          pendingMaxOutput,
          ...(outputFile ? { outputFile } : {}),
          trustedSafeBinDirs,
          // Only a live chat turn can answer a card. Everything else is
          // refused by name instead of held on the approval channel, except a
          // teammate the operator's own chat started, which asks there.
          attended: defaults?.attended === true,
          askLeadChat: () => resolveExecApprovalLeadChat(defaults?.operatorDeviceTurn),
          waitForApproval: isolatedConnectionRequested && !vaultImportRequested,
          prepareApprovedExecution: vaultImportRequested ? async () => await prepareVaultImportRuntime() : undefined,
          vaultReferenceUse: vaultCommandRefs.length > 0,
          vaultBindingUse: Boolean(vaultBindingId),
          vaultConnectionUse: Boolean(connectionRef),
          workspaceRoots: [projectWorkspace?.workspaceDir, trustedWorkspaceRoot].filter(
            (root): root is string => typeof root === "string" && root.trim() !== "",
          ),
          runId: confirmRunId,
          ...(!permissionFileConfirmed && confirmArg && confirmReason
            ? { confirm: { token: confirmArg, reason: confirmReason } }
            : {}),
        });
        if (gatewayResult.pendingResult) {
          return gatewayResult.pendingResult;
        }
        confirmedRun = gatewayResult.confirmedRun;
      }

      const explicitTimeoutSec = typeof params.timeout === "number" ? params.timeout : null;
      const backgroundTimeoutBypass =
        allowBackground && explicitTimeoutSec === null && (backgroundRequested || yieldRequested);
      const effectiveTimeout = backgroundTimeoutBypass ? null : (explicitTimeoutSec ?? defaultTimeoutSec);
      const getWarningText = () => (warnings.length ? `${warnings.join("\n")}\n\n` : "");

      // Preflight: catch a common model failure mode (shell syntax leaking into Python/JS sources)
      // before we execute and burn tokens in cron loops.
      await validateScriptFileForShellBleed({ command: params.command, workdir });

      let memoryBudget: ExecMemoryBudget | null = null;
      let memoryReservationId: string | undefined;
      // Hoisted beside the budget: the runner needs the class at exit time so a
      // memory kill can say which ceiling stopped it, and the resolution happens
      // in a narrower scope below.
      let resolvedMemoryClass: ExecMemoryClass | undefined;

      let runtimeExecCommand: string | undefined;
      let preparedVaultUse: AgentExecVaultUse | undefined;
      let preparedVaultRuntimeIdentity: string | undefined;
      let vaultReleasePromise: Promise<void> | undefined;
      const vaultWorkspaceRoot = path.resolve(trustedWorkspaceRoot ?? workdir);
      const releasePreparedVaultUse = async (): Promise<void> => {
        if (!preparedVaultUse || !preparedVaultRuntimeIdentity || !agentId) {
          return;
        }
        const sessionIds = vaultUseSessionIds(preparedVaultUse);
        if (sessionIds.length === 0) {
          return;
        }
        vaultReleasePromise ??= releaseAgentExecVaultUse({
          sessionIds,
          agentId,
          sessionKey: defaults?.sessionKey,
          workspaceRoot: vaultWorkspaceRoot,
          workdir,
          runtimeIdentity: preparedVaultRuntimeIdentity,
        }).catch((error) => {
          vaultReleasePromise = undefined;
          logInfo(`exec: automatic Vault session cleanup failed (${String(error)})`);
        });
        await vaultReleasePromise;
      };
      if (isolatedConnectionRequested && (sandbox || host !== "gateway" || elevatedRequested)) {
        // An inherited default is dropped above, so elevation reaching here can
        // only be an explicit `elevated: true`. Name that, rather than leaving a
        // refusal about command shape to answer for it.
        throw new Error(
          elevatedRequested
            ? "Connected tool use requires an ordinary local gateway command. This call passed elevated: true, and a vault- or connection-backed command runs unelevated. Drop the elevated parameter, or pass elevated: false, and run it again."
            : "Connected tool use requires an ordinary local gateway command.",
        );
      }
      if (!sandbox && host === "gateway" && agentId) {
        try {
          await (async () => {
            if (vaultImportRequested) {
              const preparedImportRuntime = await prepareVaultImportRuntime();
              env = preparedImportRuntime.env;
              runtimeExecCommand = preparedImportRuntime.execCommand;
              return;
            }
            const runtimeEnv: Record<string, string> = {
              ...env,
              PLAYER_ONE_SHELL: "exec",
            };
            const cronJobId = extractCronJobIdFromSessionKey(notifySessionKey);
            if (cronJobId) {
              runtimeEnv.PLAYER_ONE_CRON_JOB_ID = cronJobId;
            }
            const shell = getShellConfig();
            // A Vault-backed command runs through the launcher, which resolves
            // the broker capability inside the child and scrubs its output.
            const launcher =
              vaultBindingId || (connectionRef && googleWorkspaceApi)
                ? {
                    command: "/usr/local/bin/player-one-vault",
                    args: ["use", "--", shell.shell, ...shell.args],
                  }
                : undefined;
            const runtime = await prepareAgentExecRuntime({
              command: params.command,
              workdir,
              env: runtimeEnv,
              usePty,
              shell: launcher ?? { command: shell.shell, args: shell.args },
              augmentEnvironment: isolatedConnectionRequested
                ? async ({ env: isolatedEnv, runtimeIdentity }) => {
                    preparedVaultRuntimeIdentity = runtimeIdentity;
                    // Connection-scoped CLI state lives under the gateway
                    // user's own home, the HOME the child inherits.
                    const homeDir = isolatedEnv.HOME ?? os.homedir();
                    if (connectionRef && googleWorkspaceSchema && googleWorkspaceRefs) {
                      const connection = await prepareAgentExecVaultConnection({
                        connectionRef: googleWorkspaceRefs.itemRef,
                        agentId,
                        sessionKey: defaults?.sessionKey,
                        workspaceRoot: vaultWorkspaceRoot,
                        workdir,
                      });
                      return applyGoogleWorkspaceConnectionEnvironment({
                        env: isolatedEnv,
                        homeDir,
                        connection,
                      });
                    }
                    if (connectionRef && googleWorkspaceApi && googleWorkspaceRefs) {
                      // Connection service construction reaches back into agent tools. Resolve
                      // the live holder after startup rather than creating a static import cycle.
                      const connectionRuntime = dependencies.getConnectionRuntime
                        ? dependencies.getConnectionRuntime()
                        : await import("../connections/runtime.js").then(({ getGatewayConnectionRuntime }) =>
                            getGatewayConnectionRuntime(),
                          );
                      const sessionKey = defaults?.sessionKey?.trim();
                      if (!connectionRuntime || !sessionKey) {
                        throw new Error("Google Workspace connected execution is temporarily unavailable.");
                      }
                      // Project storage reaches back into agent runtime modules, so load it only
                      // after startup rather than creating a static exec -> projects -> agents cycle.
                      const projectId = dependencies.getSessionProjectId
                        ? dependencies.getSessionProjectId(sessionKey)
                        : await import("../projects/store.js").then(({ getSessionProjectId }) =>
                            getSessionProjectId(sessionKey),
                          );
                      const preparedConnection = await connectionRuntime.prepareUse({
                        connectionRef: googleWorkspaceRefs.connectionRef,
                        capability: googleWorkspaceApi.capability,
                        access: googleWorkspaceApi.access,
                        transport: "proxy",
                        caller: {
                          sessionKey,
                          agentId,
                          projectId,
                        },
                      });
                      preparedVaultUse = await prepareAgentExecVaultUse({
                        bindingId: preparedConnection.bindingId,
                        agentId,
                        sessionKey,
                        workspaceRoot: vaultWorkspaceRoot,
                        workdir,
                        runtimeIdentity,
                      });
                    } else {
                      preparedVaultUse = vaultBindingId
                        ? await prepareAgentExecVaultUse({
                            bindingId: vaultBindingId,
                            agentId,
                            sessionKey: defaults?.sessionKey,
                            workspaceRoot: vaultWorkspaceRoot,
                            workdir,
                            runtimeIdentity,
                          })
                        : await prepareAgentExecVaultReferenceUse({
                            itemIds: vaultCommandRefs,
                            command: params.command,
                            agentId,
                            mainAgentId: resolveDefaultAgentId(loadConfig()),
                            sessionKey: defaults?.sessionKey,
                            workspaceRoot: vaultWorkspaceRoot,
                            workdir,
                            runtimeIdentity,
                          });
                    }
                    let connectedEnv = { ...isolatedEnv, ...preparedVaultUse.environment };
                    if (
                      (vaultBindingId || googleWorkspaceApi) &&
                      directGoogleWorkspaceCommand &&
                      (!preparedVaultUse.itemId || !preparedVaultUse.consumer)
                    ) {
                      throw new Error("Google Workspace binding metadata is unavailable; the command was not started.");
                    }
                    if (preparedVaultUse.itemId && preparedVaultUse.consumer) {
                      const connection = {
                        itemId: preparedVaultUse.itemId,
                        consumer: preparedVaultUse.consumer,
                      };
                      if (directGoogleWorkspaceCommand && !isGoogleWorkspaceConnection(connection)) {
                        throw new Error("The selected Vault binding does not belong to a Google Workspace connection.");
                      }
                      connectedEnv = applyGoogleWorkspaceConnectionEnvironment({
                        env: connectedEnv,
                        homeDir,
                        connection,
                      });
                    }
                    return connectedEnv;
                  }
                : undefined,
            });
            env = runtime.env;
            // A plain command keeps its own text for the runner's shell; a
            // launcher-wrapped one is exec'd through that launcher.
            runtimeExecCommand = launcher ? renderExecArgv(runtime.argv) : runtime.command;
          })();
        } catch (error) {
          await releasePreparedVaultUse();
          throw error;
        }
      }

      let run: Awaited<ReturnType<typeof runExecProcess>>;
      if (!sandbox) {
        try {
          const explicitMemoryMiB = resolveExplicitExecMemoryMiB(params.memoryMiB);
          const memoryClass: ExecMemoryClass =
            explicitMemoryMiB !== undefined
              ? "explicit"
              : resolveExecMemoryClass({
                  requested: params.memoryClass,
                  command: params.command,
                  cwd: workdir,
                  env,
                  platform: process.platform,
                });
          resolvedMemoryClass = memoryClass;
          const cgroupReader = new CgroupReader();
          const admission = await reserveExecMemoryBudgetWithWait({
            readAdmissionInput: () => {
              const cfg = loadConfig();
              const memory = cgroupReader.readMemory();
              // The budget's fractions are unchanged; what moves is the
              // ceiling they apply to. On a node that cannot honour the
              // container limit, 40% of that limit is a command the node
              // cannot hold -- which is how a tenant gets evicted while every
              // number in here reads healthy.
              const ceiling = memory ? resolveMemoryCeilingFor({ reader: cgroupReader, memory, cfg }) : null;
              return {
                cfg,
                containerLimitBytes: ceiling ? ceiling.ceilingBytes : memory?.limitBytes,
                containerWorkingSetBytes: memory?.workingSetBytes,
                requestedMemoryMiB:
                  explicitMemoryMiB ??
                  (memoryClass === "lightweight" ? DEFAULT_EXEC_LIGHTWEIGHT_MEMORY_MIB : undefined),
              };
            },
            owner: {
              agentId,
              sessionKey: defaults?.sessionKey ?? notifySessionKey,
            },
            signal,
          });
          if (!admission.allowed) {
            await releasePreparedVaultUse();
            return failedTextResult(`${getWarningText()}${admission.reason}`, {
              status: "failed",
              exitCode: null,
              durationMs: 0,
              aggregated: "",
              cwd: workdir,
            });
          }
          memoryBudget = admission.budget;
          memoryReservationId = admission.reservationId;
          if (admission.waitedMs !== undefined) {
            logInfo(`exec: protected memory admission waited ${admission.waitedMs}ms for reservation capacity`);
          }
          if (memoryBudget) {
            applyExecNodeHeap(env, memoryBudget.nodeHeapMiB);
          }
        } catch (err) {
          releaseExecMemoryReservation(memoryReservationId);
          memoryReservationId = undefined;
          memoryBudget = null;
          // Fail open: an unreadable config/cgroup must make neither the
          // runtime nor command execution unavailable.
          logInfo(`exec: memory budget unavailable (${String(err)})`);
        }
      }
      const startingOrigin = resolveExecStartingOrigin(defaults);
      try {
        run = await runExecProcess({
          command: params.command,
          execCommand: runtimeExecCommand,
          workdir,
          env,
          sandbox,
          containerWorkdir,
          usePty,
          warnings,
          maxOutput,
          pendingMaxOutput,
          notifyOnExit: allowCompletionCallback,
          notifyOnExitEmptySuccess,
          scopeKey: defaults?.scopeKey,
          sessionKey: notifySessionKey,
          ...(startingOrigin ? { origin: startingOrigin } : {}),
          timeoutSec: effectiveTimeout,
          memoryBudget,
          ...(resolvedMemoryClass ? { memoryClass: resolvedMemoryClass } : {}),
          ...(outputFile ? { outputFile } : {}),
          ...(preparedVaultUse ? { onCancel: () => void releasePreparedVaultUse() } : {}),
          onUpdate,
        });
        if (confirmedRun) {
          void recordConfirmedRun(confirmedRun);
        }
      } catch (err) {
        releaseExecMemoryReservation(memoryReservationId);
        await releasePreparedVaultUse();
        throw err;
      }
      const settledRunPromise = preparedVaultUse
        ? settleAgentExecVaultUse(run.promise, releasePreparedVaultUse)
        : run.promise;
      if (
        memoryReservationId &&
        !bindExecMemoryReservation(memoryReservationId, { runId: run.session.id, pid: run.pid })
      ) {
        run.kill();
        await settledRunPromise;
        throw new Error("Protected exec reservation expired before the command could start.");
      }
      if (memoryReservationId) {
        releaseExecMemoryReservationWhenSettled(memoryReservationId, run.promise);
      }

      let yielded = false;
      let yieldTimer: NodeJS.Timeout | null = null;

      // Tool-call abort should not kill backgrounded sessions; timeouts still must.
      const onAbortSignal = () => {
        if (yielded || run.session.backgrounded) {
          return;
        }
        run.kill();
      };

      if (signal?.aborted) {
        onAbortSignal();
      } else if (signal) {
        signal.addEventListener("abort", onAbortSignal, { once: true });
        // Retention fix (private-repo/1p/plans/gateway-memory-retention/): release the
        // tool-call signal when the process settles. The signal is a per-call
        // AbortSignal.any() dependent, and Node pins listened-to dependents in
        // a process-global root (gcPersistentSignals) until the listener is
        // removed or fires. Left attached after a normal exit, this closure --
        // and through `run` and `onUpdate` the whole agent turn -- outlived
        // the run for the life of the runtime, one leaked turn graph per exec.
        const releaseAbortListener = () => {
          signal.removeEventListener("abort", onAbortSignal);
        };
        run.promise.then(releaseAbortListener, releaseAbortListener);
      }

      return new Promise<AgentToolResult<ExecToolDetails>>((resolve, reject) => {
        const resolveRunning = (callbackRegistered: boolean) =>
          resolve({
            content: [
              {
                type: "text",
                text: `${getWarningText()}Command still running (session ${run.session.id}, pid ${
                  run.session.pid ?? "n/a"
                }). ${
                  callbackRegistered
                    ? describeExecCompletionWake(notifySessionKey)
                    : orchestratedRun
                      ? "This is a scheduled or orchestrated run, and by design no completion callback is registered for it: this run owns its own wait. Keep the run active and use the process tool with a bounded poll to await completion, inspect logs, provide input or cancel the command, then report through your normal task or job lifecycle. If process is unavailable, load it once with tools_load; do not repeat a missing tool call."
                      : "No completion callback was registered for this run. Keep the run active and use the process tool with a bounded poll to await completion, inspect logs, provide input or cancel the command. If process is unavailable, load it once with tools_load; do not repeat a missing tool call."
                }`,
              },
            ],
            details: {
              status: "running",
              sessionId: run.session.id,
              pid: run.session.pid ?? undefined,
              startedAt: run.startedAt,
              cwd: run.session.cwd,
              tail: shownTail(run.session),
            },
          });

        const onYieldNow = () => {
          if (yieldTimer) {
            clearTimeout(yieldTimer);
          }
          if (yielded) {
            return;
          }
          yielded = true;
          markBackgrounded(run.session);
          const callbackRegistered = registerExecCompletionCallback({
            session: run.session,
            completion: settledRunPromise,
          });
          resolveRunning(callbackRegistered);
        };

        if (allowBackground && yieldWindow !== null) {
          if (yieldWindow === 0) {
            onYieldNow();
          } else {
            yieldTimer = setTimeout(onYieldNow, yieldWindow);
          }
        }

        settledRunPromise
          .then(async (outcome) => {
            if (yieldTimer) {
              clearTimeout(yieldTimer);
            }
            if (yielded || run.session.backgrounded) {
              return;
            }
            const notice = workspaceWriteNotice({
              targetDir: run.session.cwd,
              sessionKey: defaults?.sessionKey,
              remedy: "omit workdir",
              action: "ran",
            });
            // A jailed command's cwd is a path inside its container, not on this host.
            // Rule files pass the run's own protected-path policy, the one its
            // file tools use; without it there is no line (re-review 4 of #127).
            const repoRules =
              sandbox || !defaults?.protectedPathPolicy
                ? undefined
                : await repoRulesNoticeFor({
                    sessionKey: defaults.sessionKey,
                    folder: run.session.cwd,
                    agentWorkspaceDir: defaults.cwd,
                    mayName: policyMayName(defaults.protectedPathPolicy),
                  });
            resolve(
              buildExecForegroundResult({
                outcome,
                cwd: run.session.cwd,
                workspace: notice.workspace,
                workspaceNotice: [notice.text, repoRules].filter(Boolean).join("\n") || undefined,
                warningText: getWarningText(),
                outputFile: run.session.outputFile,
              }),
            );
          })
          .catch((err) => {
            if (yieldTimer) {
              clearTimeout(yieldTimer);
            }
            if (yielded || run.session.backgrounded) {
              return;
            }
            reject(err as Error);
          });
      });
    },
  };
}

// No eager `execTool` singleton here. Building one at module scope ran a full
// tool construction on IMPORT, and that is what kept three test files dark:
// bash-tools.exec-runtime, bash-tools.exec-approval-request and
// bash-tools.exec.pty-fallback-failure each collected ZERO tests, dying during
// module init on `normalizePathPrepend is not a function` and `Cannot access
// 'makeSupervisor' before initialization` -- the eager call reaching into a
// module that had not finished evaluating. It had no consumer: every caller
// builds its own with options (pi-tools.ts, auto-reply/reply/bash-command.ts),
// and the two suites that once used it now construct their own too.
//
// If a shared instance is ever wanted again, resolve it on FIRST USE with a
// cached result, never at module scope.
