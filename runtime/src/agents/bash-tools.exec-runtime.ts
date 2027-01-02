import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { LEGACY_EXEC_ENV_NAMES, withLegacyEnvNames } from "../canon/legacy-names.js";
import { loadConfig } from "../config/config.js";
import { formatErrorMessage } from "../infra/errors.js";
import { renderExecApprovalCommandText } from "../infra/exec-approval-command-display.js";
import { DEFAULT_EXEC_APPROVAL_TIMEOUT_MS, type ExecHost } from "../infra/exec-approvals.js";
import type { ExecMemoryClass } from "../infra/exec-memory-class.js";
import {
  buildExecSystemdScopeLaunch,
  EXEC_SCOPE_LAUNCH_FAILURE_NOTE,
  isSystemdRunSpawnError,
  looksLikeExecScopeLaunchFailure,
  markExecScopeFallbackCooldown,
  probeExecSystemdScopeAvailability,
  resolveExecScopePolicy,
  type ExecScopeAdmissionEnvelope,
  type ExecScopePolicy,
  type ExecScopeProbeDeps,
  type ExecSystemdScopeLaunch,
} from "../infra/exec-systemd-scope.js";
import { isDangerousHostEnvVarName } from "../infra/host-env-security.js";
import { findPathKey, mergePathPrepend } from "../infra/path-prepend.js";
import { maskSecretShapes } from "../infra/redact-command-text.js";
import { CgroupReader } from "../infra/resource-cgroup.js";
import {
  DEFAULT_EXEC_LIGHTWEIGHT_MEMORY_MIB,
  resolveExecScopeAdmissionEnvelope,
  type ExecMemoryBudget,
} from "../infra/resource-exec-budget.js";
import { extractCronJobIdFromSessionKey } from "../routing/session-key.js";
import type { ProcessSession } from "./bash-process-registry.js";
import type { ExecToolDetails } from "./bash-tools.exec-types.js";
import type { BashSandboxConfig } from "./bash-tools.shared.js";
import { optionalStringEnum } from "./schema/typebox.js";
import { deliverSystemSessionInput } from "./session-input/system-delivery.js";
import { keepsOutputAsWritten } from "./tool-result-mask/as-written.js";
import { maskStoredSecretsInOutput } from "./tool-result-mask/output.js";
import { maskableSecrets } from "./tool-result-mask/secrets.js";
export { applyPathPrepend, findPathKey, normalizePathPrepend } from "../infra/path-prepend.js";
export { normalizeExecAsk, normalizeExecHost, normalizeExecSecurity } from "../infra/exec-approvals.js";
import { logWarn } from "../logger.js";
import type { ManagedRun } from "../process/supervisor/index.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import type { RunExit, TerminationReason } from "../process/supervisor/types.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { VAULT_ITEM_KINDS } from "../vault/types.js";
import {
  addSession,
  appendOutput,
  createSessionSlug,
  flushPendingOutput,
  markExited,
  shownTail,
  tail,
} from "./bash-process-registry.js";
import {
  createExecWakeSend,
  EXEC_COMPLETION_OWN_WORK_NOTE,
  EXEC_WAKE_KIND,
  execWakeIdempotencyKey,
  flushExecWakeSummaryForTests,
  forgetExecExitWakeOf,
  isExecWakeIdTaken,
  registerExecExitWake,
  resetExecWakeBudgetsForTests,
} from "./bash-tools.exec-wake.js";
import { deliverDurableWake } from "./durable-wake-ledger.js";
// Pacing and durability moved to `bash-tools.exec-wake.ts` (the ledger's exec
// producer); these names stay exported from here because that is where every
// caller and suite already reaches for them.
export { EXEC_COMPLETION_OWN_WORK_NOTE, flushExecWakeSummaryForTests, resetExecWakeBudgetsForTests };
import { describeExecOutputFile, openExecOutputFile, type ExecOutputFileSink } from "./bash-tools.exec-output-file.js";
import {
  EXEC_CANCELLED_STOP_TEXT,
  EXEC_DISK_SAFEGUARD_STOP_TEXT,
  execExitCodeLine,
} from "./bash-tools.exec-stop-reasons.js";
import { buildDockerExecArgs, chunkString, clampWithDefault, readEnvInt } from "./bash-tools.shared.js";
import { buildCursorPositionResponse, stripDsrRequests } from "./pty-dsr.js";
import { getShellConfig, sanitizeBinaryOutput } from "./shell-utils.js";

// Sanitize inherited host env before merge so dangerous variables from process.env
// are not propagated into non-sandboxed executions.
export function sanitizeHostBaseEnv(env: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const upperKey = key.toUpperCase();
    if (upperKey === "PATH") {
      sanitized[key] = value;
      continue;
    }
    if (isDangerousHostEnvVarName(upperKey)) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}
// Centralized sanitization helper.
// Throws an error if dangerous variables or PATH modifications are detected on the host.
export function validateHostEnv(env: Record<string, string>): void {
  for (const key of Object.keys(env)) {
    const upperKey = key.toUpperCase();

    // 1. Block known dangerous variables (Fail Closed)
    if (isDangerousHostEnvVarName(upperKey)) {
      throw new Error(`Security Violation: Environment variable '${key}' is forbidden during host execution.`);
    }

    // 2. Strictly block PATH modification on host
    // Allowing custom PATH on the gateway/node can lead to binary hijacking.
    if (upperKey === "PATH") {
      throw new Error("Security Violation: Custom 'PATH' variable is forbidden during host execution.");
    }
  }
}
export const DEFAULT_MAX_OUTPUT = clampWithDefault(readEnvInt("PI_BASH_MAX_OUTPUT_CHARS"), 200_000, 1_000, 200_000);
export const DEFAULT_PENDING_MAX_OUTPUT = clampWithDefault(
  readEnvInt("PLAYER_ONE_BASH_PENDING_MAX_OUTPUT_CHARS"),
  30_000,
  1_000,
  200_000,
);
export const DEFAULT_PATH = process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
export const DEFAULT_NOTIFY_TAIL_CHARS = 400;
const DEFAULT_NOTIFY_SNIPPET_CHARS = 180;
// One window, named once in infra/exec-approvals.ts; the wait on the RPC has
// to outlast the card it is waiting for, so it is the window plus a margin.
export const DEFAULT_APPROVAL_TIMEOUT_MS = DEFAULT_EXEC_APPROVAL_TIMEOUT_MS;
export const DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS = DEFAULT_APPROVAL_TIMEOUT_MS + 10_000;
const DEFAULT_APPROVAL_RUNNING_NOTICE_MS = 10_000;
const APPROVAL_SLUG_LENGTH = 8;
export const EXEC_HOST_VALUES = ["sandbox", "gateway", "node"] as const;
export const EXEC_SECURITY_VALUES = ["deny", "allowlist", "full"] as const;
export const EXEC_ASK_VALUES = ["off", "on-miss", "always"] as const;

export const execSchema = Type.Object({
  command: Type.String({
    description:
      "Shell command to execute. To use an approved secret, wrap the command with player-one-vault and pass immutable placeholders such as vault:{item-id}; the gateway handles permission and replacement.",
  }),
  workdir: Type.Optional(
    Type.String({
      description:
        "Working directory. Defaults to the workspace this session works in: in a project session that is the project's workspace, not your own main workspace. Pass this only to work somewhere else on purpose. With host=node it is a path on that computer, and leaving it out keeps the shell where the last command left it.",
    }),
  ),
  outputFile: Type.Optional(
    Type.String({
      description:
        "Save the command's whole stdout to this file instead of showing it: a path inside the workspace, relative to workdir. " +
        "The result names the file, its size in bytes and its first characters; stderr is still shown. " +
        "Use it for output too large to read here, such as a gws response carrying a file as base64 data, including with connectionRef. " +
        "Not with pty, vaultImport or host=node.",
    }),
  ),
  env: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description:
        "Extra environment variables for the command. Values are passed through literally, so a Vault reference here is rejected rather than resolved; route secrets through the command with player-one-vault instead.",
    }),
  ),
  vaultBinding: Type.Optional(
    Type.String({
      description:
        "Compatibility-only destination-scoped HTTP proxy binding. Normal agent commands use player-one-vault refs or a stable connectionRef; Arc prepares and closes their runtime sessions automatically.",
    }),
  ),
  connectionRef: Type.Optional(
    Type.Union(
      [
        Type.Object(
          {
            source: Type.Literal("connection"),
            provider: Type.Literal("player-one"),
            adapter: Type.Literal("google-workspace"),
            id: Type.String({ minLength: 1 }),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            source: Type.Literal("vault"),
            provider: Type.Literal("player-one"),
            id: Type.String({ minLength: 1 }),
          },
          { additionalProperties: false },
        ),
      ],
      {
        description:
          "Stable Google Workspace connection reference for a direct gws schema or API command. Arc derives the destination-bound proxy session and closes it when the command ends. Legacy native Vault refs remain accepted.",
      },
    ),
  ),
  vaultImport: Type.Optional(
    Type.Object(
      {
        name: Type.String({
          minLength: 1,
          maxLength: 128,
          pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
          description: "Searchable name for the Vault item created from command stdout.",
        }),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
        description: Type.Optional(Type.String({ minLength: 1, maxLength: 2_000 })),
        kind: Type.Optional(Type.Union(VAULT_ITEM_KINDS.map((kind) => Type.Literal(kind)))),
        tags: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
            maxItems: 64,
            description: "Not user-prompt or user-supplied: only a secure browser capture writes those.",
          }),
        ),
        aliases: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 64 })),
      },
      {
        additionalProperties: false,
        description:
          "Store this command's exact stdout as a Vault-native item. The material and command stderr are suppressed; only the immutable Vault reference is returned. Runs in the foreground of this turn: yieldMs, background and pty are refused together with it.",
      },
    ),
  ),
  yieldMs: Type.Optional(
    Type.Number({
      description: "Milliseconds to keep the command in this turn before backgrounding (default 10000).",
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Run in Arc's managed background immediately. Prefer this to shell & or nohup. Ordinary interactive chat receives the completion callback; scheduled and orchestrated runs must stay active and await the command with process.",
    }),
  ),
  memoryClass: Type.Optional(
    Type.Union([Type.Literal("standard"), Type.Literal("lightweight")], {
      description:
        `Clearly low-memory commands are classified automatically, so you rarely need this. Set lightweight to request a ${DEFAULT_EXEC_LIGHTWEIGHT_MEMORY_MIB} MiB hard cap; ` +
        "the complete process tree is stopped if it exceeds that cap, and the work is lost. " +
        "Document rendering (LibreOffice, WeasyPrint, pandoc to PDF, ImageMagick), browser " +
        "automation and compilers all exceed it: leave those on standard. Set standard to " +
        "disable automatic classification. memoryMiB, when set, takes precedence.",
    }),
  ),
  memoryMiB: Type.Optional(
    Type.Number({
      description:
        `Hard memory cap in MiB for the whole process tree, at least ${DEFAULT_EXEC_LIGHTWEIGHT_MEMORY_MIB} and at most ` +
        "this instance's per-command limit. The command starts when that much protected budget is free, instead of " +
        "the standard class's larger minimum, and is stopped if it grows past the cap. Use it for work you can size, " +
        "such as a small script, when a standard command is refused and the refusal says a smaller command fits; set " +
        "the peak you expect plus a margin. Overrides memoryClass. Like memoryClass, it applies where Arc " +
        "governs command memory: commands on this host, not sandboxed or node-host commands.",
    }),
  ),
  timeout: Type.Optional(
    Type.Number({
      description: "Timeout in seconds (optional, kills process on expiry)",
    }),
  ),
  pty: Type.Optional(
    Type.Boolean({
      description: "Run in a pseudo-terminal (PTY) when available (TTY-required CLIs, coding agents)",
    }),
  ),
  elevated: Type.Optional(
    Type.Boolean({
      description: "Run on the host with elevated permissions (if allowed)",
    }),
  ),
  host: optionalStringEnum(EXEC_HOST_VALUES, {
    description: "Exec host: sandbox, gateway, or node (user's computer via Sidekick; see description).",
  }),
  security: optionalStringEnum(EXEC_SECURITY_VALUES, {
    description: "Exec security mode (deny|allowlist|full).",
  }),
  ask: optionalStringEnum(EXEC_ASK_VALUES, {
    description: "Exec ask mode (off|on-miss|always).",
  }),
  node: Type.Optional(
    Type.String({
      description:
        "Node id or display name for host=node. Only needed when more than one computer is attached; with one, leave it out.",
    }),
  ),
  shell: Type.Optional(
    Type.String({
      description:
        "Shell to run the command in on host=node (pwsh|powershell|cmd|bash|zsh|sh). Leave it out to use the computer's default, which is what keeps state across calls.",
    }),
  ),
  maxOutput: Type.Optional(
    Type.Number({
      description:
        `Characters of output to show from host=node, clamped to ${DEFAULT_MAX_OUTPUT}. Leave it out for the default ` +
        "and read the rest with the process tool: the whole run is kept for paging, and output past what is shown is " +
        "marked rather than dropped silently. Setting it also caps what the computer sends, so a low value discards " +
        "the rest at the source.",
    }),
  ),
  confirm: Type.Optional(
    Type.String({
      maxLength: 200,
      // In a few words: the confirm-required result says what to check and what to send (Frank, 26 Nov 2026).
      description: "Token from a confirm-required reply.",
    }),
  ),
  reason: Type.Optional(
    Type.String({
      maxLength: 500,
      description: "Why, in one line.",
    }),
  ),
});

export type ExecProcessFailureKind =
  | "shell-command-not-found"
  | "shell-not-executable"
  | "overall-timeout"
  | "no-output-timeout"
  | "memory-limit"
  | "disk-safeguard"
  | "manual-cancel"
  | "signal"
  | "aborted"
  | "runtime-error";

type ExecExitFailureKind = Exclude<ExecProcessFailureKind, "runtime-error">;

export type ExecProcessOutcome =
  | {
      status: "completed";
      exitCode: number;
      exitSignal: NodeJS.Signals | number | null;
      durationMs: number;
      aggregated: string;
      timedOut: false;
    }
  | {
      status: "failed";
      exitCode: number | null;
      exitSignal: NodeJS.Signals | number | null;
      durationMs: number;
      aggregated: string;
      timedOut: boolean;
      failureKind: ExecProcessFailureKind;
      reason: string;
      /**
       * The reason alone, without the command's output in front of it. Set for
       * exits exec classified itself, and kept on the process session so that
       * `process poll` can say who stopped a background run and why.
       */
      explanation?: string;
    };

export type ExecProcessHandle = {
  session: ProcessSession;
  startedAt: number;
  pid?: number;
  promise: Promise<ExecProcessOutcome>;
  kill: () => void;
};

export function renderExecHostLabel(host: ExecHost) {
  return host === "sandbox" ? "sandbox" : host === "gateway" ? "gateway" : "node";
}

export function normalizeNotifyOutput(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Background exec completions put their tail output straight into the
 * transcript with no approval anywhere in the path, so they are the same
 * defect as #682's completion message and get the same masking, unless the
 * output is kept as it was written (`tool-result-mask/as-written.ts`).
 */
function compactNotifyOutput(value: string, asWritten: boolean, maxChars = DEFAULT_NOTIFY_SNIPPET_CHARS) {
  const oneLine = normalizeNotifyOutput(value);
  const normalized = asWritten ? oneLine : maskSecretShapes(oneLine);
  if (!normalized) {
    return "";
  }
  if (normalized.length <= maxChars) {
    return normalized;
  }
  const safe = Math.max(1, maxChars - 1);
  return `${normalized.slice(0, safe)}…`;
}

export function applyShellPath(env: Record<string, string>, shellPath?: string | null) {
  if (!shellPath) {
    return;
  }
  const entries = shellPath
    .split(path.delimiter)
    .map((part) => part.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    return;
  }
  const pathKey = findPathKey(env);
  const merged = mergePathPrepend(env[pathKey], entries);
  if (merged) {
    env[pathKey] = merged;
  }
}

export function registerExecCompletionCallback(opts: {
  session: ProcessSession;
  completion: Promise<ExecProcessOutcome>;
  deliver?: typeof deliverSystemSessionInput;
}): boolean {
  const { session } = opts;
  const sessionKey = session.sessionKey?.trim();
  if (!session.backgrounded || !session.notifyOnExit || session.completionCallbackRegistered || !sessionKey) {
    return false;
  }

  session.completionCallbackRegistered = true;
  // The durable half of the same registration. Before this, the callback below
  // was the ONLY record that this chat was owed an exit, so a restart lost it
  // and nothing ever said so (#742).
  registerExecExitWake(session);
  const deliver = opts.deliver ?? deliverSystemSessionInput;
  void opts.completion
    .then(async (outcome) => {
      // A halt ended it (bash-process-halt.ts): its exit neither wakes the
      // halted session nor reads as a failure, and the registry records that
      // the halt ended it. The durable record goes too, or a restart would
      // replay the exit.
      if (session.endedByHalt) {
        forgetExecExitWakeOf(session);
        return;
      }
      // A run that timed out has no exit code, and printing it as "code 0" told
      // the model the command had succeeded and the platform had lost its
      // output (2026-09-11, a two-minute disk scan on a companion: "Exec failed
      // (young-me, code 0)" was read as a platform defect and the task was
      // abandoned). The label says what actually ended the run, and a failure
      // carries the reason the host gave.
      const exitLabel = outcome.exitSignal
        ? `signal ${outcome.exitSignal}`
        : outcome.status === "failed" && outcome.timedOut
          ? `timed out after ${Math.max(1, Math.round(outcome.durationMs / 1000))}s`
          : outcome.exitCode === null
            ? "no exit code"
            : `code ${outcome.exitCode}`;
      // The wake hands the model the output itself, outside a tool result, so
      // the tool-result mask is applied here (tool-result-mask/output.ts). A
      // failure's reason carries the output too.
      const reasonText = outcome.status === "failed" ? (outcome.reason?.trim() ?? "") : "";
      const shownReason = await maskStoredSecretsInOutput({
        text: reasonText,
        sessionKey,
        holdId: `exec-wake:${session.id}:reason`,
        source: "exec",
      });
      const reason = shownReason ? `: ${shownReason}` : "";
      const output = await maskStoredSecretsInOutput({
        text: outcome.aggregated || session.tail || "",
        sessionKey,
        holdId: `exec-wake:${session.id}`,
        source: "exec",
        shorten: (text) => compactNotifyOutput(tail(text, DEFAULT_NOTIFY_TAIL_CHARS), session.asWritten === true),
      });
      // Named for what it is. Read as an auto-message this event was answered
      // NO_REPLY, and a scheduled callback's report died with it (#725): the
      // command belonged to the agent's own turn, and whatever that turn owed
      // is still owed when its command comes back.
      const summary =
        (output
          ? `Exec ${outcome.status} (${session.id}, ${exitLabel}${reason}) :: ${output}`
          : `Exec ${outcome.status} (${session.id}, ${exitLabel}${reason})`) + `\n${EXEC_COMPLETION_OWN_WORK_NOTE}`;
      // Through the ledger, which charges one attempt on disk before the
      // delivery is attempted: a crash between the two has already paid for it
      // and the record cannot replay for ever. Over budget, the send defers
      // the exit into the chat's next summary instead, and the record stays
      // pending until that summary lands.
      await deliverDurableWake({
        idempotencyKey: execWakeIdempotencyKey(session.id),
        kind: EXEC_WAKE_KIND,
        send: createExecWakeSend(deliver),
        // A state directory that would not take the record must not cost the
        // live wake. Durability is what degrades; the wake still goes out.
        unrecordedSessionKey: sessionKey,
        wake: {
          type: "exec-event",
          text: summary,
          ...(session.origin ? { origin: session.origin } : {}),
          severity: outcome.status === "completed" ? "info" : "warn",
          summaryLine: `Exec ${outcome.status} (${session.id}, ${exitLabel}${reason})`,
          rollupKey: `exec:${session.id}`,
          modelContextLimit: 1,
          data: {
            source: "exec",
            event: outcome.status,
            execSessionId: session.id,
            exitCode: outcome.exitCode,
            exitSignal: outcome.exitSignal,
            timedOut: outcome.timedOut,
            ...(outcome.status === "failed" ? { reason: shownReason } : {}),
            result: {
              status: outcome.status,
              exitCode: outcome.exitCode,
              exitSignal: outcome.exitSignal,
              durationMs: outcome.durationMs,
              output,
              ...(outcome.status === "failed" ? { failureKind: outcome.failureKind, reason: shownReason } : {}),
            },
          },
        },
      });
    })
    .catch((error) => {
      logWarn(`exec completion callback failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  return true;
}

export function createApprovalSlug(id: string) {
  return id.slice(0, APPROVAL_SLUG_LENGTH);
}

export function buildApprovalPendingMessage(params: {
  warningText?: string;
  approvalSlug: string;
  approvalId: string;
  command: string;
  cwd: string;
  host: "gateway" | "node";
  nodeId?: string;
  /** What an Always allow would cover, when the host knows (#793). */
  alwaysAllowText?: string;
}) {
  // This block is a tool result, so it is as durable as a system entry, and a
  // secret in the command would land here too (#682). Render, never echo.
  const renderedCommand = renderExecApprovalCommandText(params.command);
  let fence = "```";
  while (renderedCommand.includes(fence)) {
    fence += "`";
  }
  const commandBlock = `${fence}sh\n${renderedCommand}\n${fence}`;
  const lines: string[] = [];
  const warningText = params.warningText?.trim();
  if (warningText) {
    lines.push(warningText, "");
  }
  lines.push(`Approval required (id ${params.approvalSlug}, full ${params.approvalId}).`);
  lines.push(`Host: ${params.host}`);
  if (params.nodeId) {
    lines.push(`Node: ${params.nodeId}`);
  }
  lines.push(`CWD: ${params.cwd}`);
  lines.push("Command:");
  lines.push(commandBlock);
  lines.push("Mode: foreground (interactive approvals available).");
  lines.push("Background mode requires pre-approved policy (allow-always or ask=off).");
  if (params.alwaysAllowText) {
    lines.push(params.alwaysAllowText);
  }
  lines.push(`Reply with: /approve ${params.approvalSlug} allow-once|allow-always|deny`);
  lines.push("If the short code is ambiguous, use the full id in /approve.");
  return lines.join("\n");
}

export function resolveApprovalRunningNoticeMs(value?: number) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_APPROVAL_RUNNING_NOTICE_MS;
  }
  if (value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

export function emitExecSystemEvent(
  text: string,
  opts: {
    sessionKey?: string;
    contextKey?: string;
    origin?: MessageOrigin;
    deliver?: typeof deliverSystemSessionInput;
  },
) {
  const sessionKey = opts.sessionKey?.trim();
  if (!sessionKey) {
    return;
  }
  const contextKey = opts.contextKey?.trim() || "exec";
  const fingerprint = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const deliver = opts.deliver ?? deliverSystemSessionInput;
  void deliver({
    sessionKey,
    idempotencyKey: `exec-event:${contextKey}:${fingerprint}`,
    input: {
      kind: "system",
      type: "exec-event",
      text,
      ...(opts.origin ? { origin: opts.origin } : {}),
      rollupKey: contextKey,
      modelContextLimit: 1,
      data: {
        source: "exec",
        event: "update",
        contextKey,
      },
    },
  }).catch((error) => {
    logWarn(`exec event delivery failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

function joinExecFailureOutput(aggregated: string, reason: string) {
  return aggregated ? `${aggregated}\n\n${reason}` : reason;
}

function classifyExecFailureKind(params: {
  exitReason: TerminationReason;
  exitCode: number;
  isShellFailure: boolean;
  exitSignal: NodeJS.Signals | number | null;
}): ExecExitFailureKind {
  if (params.isShellFailure) {
    return params.exitCode === 127 ? "shell-command-not-found" : "shell-not-executable";
  }
  if (params.exitReason === "overall-timeout") {
    return "overall-timeout";
  }
  if (params.exitReason === "no-output-timeout") {
    return "no-output-timeout";
  }
  if (params.exitReason === "memory-limit") {
    return "memory-limit";
  }
  if (params.exitReason === "disk-safeguard") {
    return "disk-safeguard";
  }
  if (params.exitReason === "manual-cancel") {
    return "manual-cancel";
  }
  if (params.exitSignal != null) {
    return "signal";
  }
  return "aborted";
}

export function formatExecFailureReason(params: {
  failureKind: ExecExitFailureKind;
  exitSignal: NodeJS.Signals | number | null;
  timeoutSec: number | null | undefined;
  memoryLimitBytes?: number;
  peakMemoryBytes?: number;
  memoryClass?: ExecMemoryClass;
}): string {
  switch (params.failureKind) {
    case "shell-command-not-found":
      return "Command not found";
    case "shell-not-executable":
      return "Command not executable (permission denied)";
    case "overall-timeout":
      return typeof params.timeoutSec === "number" && params.timeoutSec > 0
        ? `Command timed out after ${params.timeoutSec} seconds. If this command is expected to take longer, re-run with a higher timeout (e.g., exec timeout=300).`
        : "Command timed out. If this command is expected to take longer, re-run with a higher timeout (e.g., exec timeout=300).";
    case "no-output-timeout":
      return "Command timed out waiting for output";
    case "memory-limit": {
      const limitMiB = Math.round((params.memoryLimitBytes ?? 0) / 1024 ** 2);
      const peakMiB = Math.round((params.peakMemoryBytes ?? 0) / 1024 ** 2);
      const measured = peakMiB > 0 ? ` after its process tree reached ${peakMiB} MiB` : "";
      const limit = limitMiB > 0 ? ` (limit ${limitMiB} MiB)` : "";
      // The two classes need opposite advice. A lightweight cap is an opt-in
      // ceiling the caller chose, and the work usually fits in the standard
      // class untouched -- telling it to split the work sends it to rewrite a
      // command that was never too big, only mis-classed. The standard class is
      // the instance budget, where splitting is the real remedy.
      if (params.memoryClass === "explicit") {
        return (
          `Command stopped by its memoryMiB cap${measured}${limit}. ` +
          "The cap is the one this call asked for, not the instance limit: re-run with a larger memoryMiB, " +
          "or without memoryMiB to use the standard class."
        );
      }
      if (params.memoryClass === "lightweight") {
        return (
          `Command stopped by its lightweight memory cap${measured}${limit}. ` +
          "The lightweight class is an opt-in ceiling, not the instance limit: re-run the same " +
          "command with memoryClass standard. Document rendering, browser automation and " +
          "compilers routinely exceed the lightweight cap."
        );
      }
      return (
        `Command stopped to protect Arc from running out of memory${measured}${limit}. ` +
        "Do not immediately repeat the same command; reduce its concurrency or split the work."
      );
    }
    case "disk-safeguard":
      return EXEC_DISK_SAFEGUARD_STOP_TEXT;
    case "manual-cancel":
      return EXEC_CANCELLED_STOP_TEXT;
    case "signal":
      return `Command aborted by signal ${params.exitSignal}`;
    case "aborted":
      return "Command aborted before exit code was captured";
    default:
      return "Command failed";
  }
}

export function buildExecExitOutcome(params: {
  exit: RunExit;
  aggregated: string;
  durationMs: number;
  timeoutSec: number | null | undefined;
  /** Carried so a memory-limit failure can name the class that stopped it. */
  memoryClass?: ExecMemoryClass;
}): ExecProcessOutcome {
  const exitCode = params.exit.exitCode ?? 0;
  const isNormalExit = params.exit.reason === "exit";
  const isShellFailure = exitCode === 126 || exitCode === 127;
  const status: ExecProcessOutcome["status"] = isNormalExit && !isShellFailure ? "completed" : "failed";
  if (status === "completed") {
    const exitMsg = exitCode !== 0 ? `\n\n${execExitCodeLine(exitCode)}` : "";
    return {
      status: "completed",
      exitCode,
      exitSignal: params.exit.exitSignal,
      durationMs: params.durationMs,
      aggregated: params.aggregated + exitMsg,
      timedOut: false,
    };
  }
  const failureKind = classifyExecFailureKind({
    exitReason: params.exit.reason,
    exitCode,
    isShellFailure,
    exitSignal: params.exit.exitSignal,
  });
  const reason = formatExecFailureReason({
    failureKind,
    exitSignal: params.exit.exitSignal,
    timeoutSec: params.timeoutSec,
    memoryLimitBytes: params.exit.memoryLimitBytes,
    peakMemoryBytes: params.exit.peakMemoryBytes,
    ...(params.memoryClass ? { memoryClass: params.memoryClass } : {}),
  });
  return {
    status: "failed",
    exitCode: params.exit.exitCode,
    exitSignal: params.exit.exitSignal,
    durationMs: params.durationMs,
    aggregated: params.aggregated,
    timedOut: params.exit.timedOut,
    failureKind,
    reason: joinExecFailureOutput(params.aggregated, reason),
    explanation: reason,
  };
}

export function buildExecRuntimeErrorOutcome(params: {
  error: unknown;
  aggregated: string;
  durationMs: number;
}): ExecProcessOutcome {
  return {
    status: "failed",
    exitCode: null,
    exitSignal: null,
    durationMs: params.durationMs,
    aggregated: params.aggregated,
    timedOut: false,
    failureKind: "runtime-error",
    reason: joinExecFailureOutput(params.aggregated, String(params.error)),
  };
}

function workdirExists(workdir: string): boolean {
  try {
    return fs.statSync(workdir).isDirectory();
  } catch {
    return false;
  }
}

export async function runExecProcess(opts: {
  command: string;
  // Execute this instead of `command` (which is kept for display/session/logging).
  // Used to sanitize safeBins execution while preserving the original user input.
  execCommand?: string;
  workdir: string;
  env: Record<string, string>;
  sandbox?: BashSandboxConfig;
  containerWorkdir?: string | null;
  usePty: boolean;
  warnings: string[];
  maxOutput: number;
  pendingMaxOutput: number;
  notifyOnExit: boolean;
  notifyOnExitEmptySuccess?: boolean;
  scopeKey?: string;
  sessionKey?: string;
  origin?: MessageOrigin;
  timeoutSec: number | null;
  memoryBudget?: ExecMemoryBudget | null;
  /** The resolved class, so a memory kill can say which ceiling stopped it. */
  memoryClass?: ExecMemoryClass;
  /**
   * Absolute path, already checked to be inside the workspace
   * (`resolveExecOutputFile`): stdout goes there, byte for byte, instead of
   * into the output, which then carries one line naming the file.
   */
  outputFile?: string;
  /** Optional Linux systemd scope policy override (defaults to live config). */
  scopePolicy?: ExecScopePolicy;
  /** Optional probe dependency overrides for unit tests. */
  scopeProbeDeps?: ExecScopeProbeDeps;
  /** Optional admission envelope override for unit tests (null: unknown host size). */
  scopeEnvelope?: ExecScopeAdmissionEnvelope | null;
  onUpdate?: (partialResult: AgentToolResult<ExecToolDetails>) => void;
  onCancel?: () => void;
}): Promise<ExecProcessHandle> {
  if (opts.outputFile && opts.usePty) {
    throw new Error("outputFile cannot be used with pty: a terminal mixes stderr into stdout.");
  }
  const storedValues = (await maskableSecrets()).map((secret) => secret.value);
  // Opened before anything runs, so a file that cannot be written refuses the
  // command instead of losing its output.
  const outputSink: ExecOutputFileSink | null = opts.outputFile
    ? openExecOutputFile(opts.outputFile, storedValues)
    : null;
  const startedAt = Date.now();
  const sessionId = createSessionSlug(isExecWakeIdTaken);
  const execCommand = opts.execCommand ?? opts.command;
  const supervisor = getProcessSupervisor();
  const runtimeEnv: Record<string, string> = {
    ...opts.env,
    // This marker exists to be read by a tenant's own shell startup files.
    PLAYER_ONE_SHELL: "exec",
  };
  // Expose the calling cron job id to shell watchers (gap G1) so a shell-driven
  // poll can self-disable with `1p cron edit "$PLAYER_ONE_CRON_JOB_ID"
  // --disable` instead of hardcoding its id. Derived from the run's own session
  // key (`agent:<agentId>:cron:<jobId>`); empty for non-cron runs. Injected after
  // env sanitization like PLAYER_ONE_SHELL -- the value is gateway-derived, not
  // caller-supplied, and PLAYER_ONE_CRON_JOB_ID is not a blocked env name.
  const cronJobId = extractCronJobIdFromSessionKey(opts.sessionKey);
  if (cronJobId) {
    runtimeEnv.PLAYER_ONE_CRON_JOB_ID = cronJobId;
  }
  // Workspace scripts and shell startup files written before the rename read
  // the old names, and carry no build version: they get both (ruling 45).
  const shellRuntimeEnv = withLegacyEnvNames(runtimeEnv, LEGACY_EXEC_ENV_NAMES);
  const session: ProcessSession = {
    id: sessionId,
    command: opts.command,
    scopeKey: opts.scopeKey,
    sessionKey: opts.sessionKey,
    ...(opts.origin ? { origin: opts.origin } : {}),
    notifyOnExit: opts.notifyOnExit,
    notifyOnExitEmptySuccess: opts.notifyOnExitEmptySuccess === true,
    completionCallbackRegistered: false,
    child: undefined,
    stdin: undefined,
    pid: undefined,
    startedAt,
    cwd: opts.workdir,
    storedValues,
    asWritten: !opts.sandbox && keepsOutputAsWritten(opts.sessionKey, opts.origin),
    maxOutputChars: opts.maxOutput,
    pendingMaxOutputChars: opts.pendingMaxOutput,
    totalOutputChars: 0,
    pendingStdout: [],
    pendingStderr: [],
    pendingStdoutChars: 0,
    pendingStderrChars: 0,
    aggregated: "",
    tail: "",
    exited: false,
    exitCode: undefined as number | null | undefined,
    exitSignal: undefined as NodeJS.Signals | number | null | undefined,
    truncated: false,
    backgrounded: false,
  };
  addSession(session);

  const emitUpdate = () => {
    if (!opts.onUpdate) {
      return;
    }
    const tailText = shownTail(session);
    const warningText = opts.warnings.length ? `${opts.warnings.join("\n")}\n\n` : "";
    opts.onUpdate({
      content: [{ type: "text", text: warningText + (tailText || "") }],
      details: {
        status: "running",
        sessionId,
        pid: session.pid ?? undefined,
        startedAt,
        cwd: session.cwd,
        tail: tailText,
      },
    });
  };

  const handleStdout = (data: string) => {
    if (outputSink) {
      // The bytes go to the file through `onStdoutBytes`; the output carries
      // only the line that names it.
      return;
    }
    const str = sanitizeBinaryOutput(data);
    for (const chunk of chunkString(str)) {
      appendOutput(session, "stdout", chunk);
      emitUpdate();
    }
  };

  const handleStderr = (data: string) => {
    const str = sanitizeBinaryOutput(data);
    for (const chunk of chunkString(str)) {
      appendOutput(session, "stderr", chunk);
      emitUpdate();
    }
  };

  const timeoutMs =
    typeof opts.timeoutSec === "number" && opts.timeoutSec > 0 ? Math.floor(opts.timeoutSec * 1000) : undefined;
  let sandboxFinalizeToken: unknown;

  const spawnSpec:
    | {
        mode: "child";
        argv: string[];
        env: NodeJS.ProcessEnv;
        stdinMode: "pipe-open" | "pipe-closed";
      }
    | {
        mode: "pty";
        ptyCommand: string;
        childFallbackArgv: string[];
        env: NodeJS.ProcessEnv;
        stdinMode: "pipe-open";
      } = await (async () => {
    if (opts.sandbox) {
      const backendExecSpec = await opts.sandbox.buildExecSpec?.({
        command: execCommand,
        workdir: opts.containerWorkdir ?? opts.sandbox.containerWorkdir,
        env: shellRuntimeEnv,
        usePty: opts.usePty,
      });
      sandboxFinalizeToken = backendExecSpec?.finalizeToken;
      return {
        mode: "child" as const,
        argv: backendExecSpec?.argv ?? [
          "docker",
          ...buildDockerExecArgs({
            containerName: opts.sandbox.containerName,
            command: execCommand,
            workdir: opts.containerWorkdir ?? opts.sandbox.containerWorkdir,
            env: shellRuntimeEnv,
            tty: opts.usePty,
          }),
        ],
        env: backendExecSpec?.env ?? process.env,
        stdinMode: backendExecSpec?.stdinMode ?? (opts.usePty ? ("pipe-open" as const) : ("pipe-closed" as const)),
      };
    }
    const { shell, args: shellArgs } = getShellConfig();
    const childArgv = [shell, ...shellArgs, execCommand];
    if (opts.usePty) {
      return {
        mode: "pty" as const,
        ptyCommand: execCommand,
        childFallbackArgv: childArgv,
        env: shellRuntimeEnv,
        stdinMode: "pipe-open" as const,
      };
    }
    return {
      mode: "child" as const,
      argv: childArgv,
      env: shellRuntimeEnv,
      stdinMode: "pipe-closed" as const,
    };
  })();

  let managedRun: ManagedRun | null = null;
  let usingPty = spawnSpec.mode === "pty";
  let cancelled = false;
  let scopedAttemptActive = false;
  let scopedStdoutBytes = 0;
  // First 2 KiB of the scoped run's error text (a PTY merges stderr into stdout,
  // so there it is the output's head). Only ever used to guess a launch failure.
  let scopedStderrTail = "";
  const noteScopedErrorText = (chunk: string) => {
    if (scopedAttemptActive && scopedStderrTail.length < 2_048) {
      scopedStderrTail += chunk.slice(0, 2_048 - scopedStderrTail.length);
    }
  };
  const cursorResponse = buildCursorPositionResponse();

  const onSupervisorStdout = (chunk: string) => {
    if (usingPty) {
      noteScopedErrorText(chunk);
    } else if (scopedAttemptActive) {
      scopedStdoutBytes += Buffer.byteLength(chunk, "utf8");
    }
    if (usingPty) {
      const { cleaned, requests } = stripDsrRequests(chunk);
      if (requests > 0 && managedRun?.stdin) {
        for (let i = 0; i < requests; i += 1) {
          managedRun.stdin.write(cursorResponse);
        }
      }
      handleStdout(cleaned);
      return;
    }
    handleStdout(chunk);
  };

  const onSupervisorStdoutBytes = outputSink
    ? (chunk: Buffer) => {
        if (scopedAttemptActive && !usingPty) {
          scopedStdoutBytes += chunk.byteLength;
        }
        outputSink.write(chunk);
      }
    : undefined;

  const onSupervisorStderr = (chunk: string) => {
    noteScopedErrorText(chunk);
    handleStderr(chunk);
  };

  const liveScopeConfig = (() => {
    if (opts.sandbox || (opts.scopePolicy && opts.scopeEnvelope !== undefined)) {
      return undefined;
    }
    try {
      return loadConfig();
    } catch {
      return undefined;
    }
  })();

  const resolveLiveScopePolicy = (): ExecScopePolicy => opts.scopePolicy ?? resolveExecScopePolicy(liveScopeConfig);

  // What admission could allow here, so the scope caps sit above Arc's own
  // guard. Read live (the gateway's own cgroup limit and config, both cheap),
  // so a hot-reloaded exec budget moves the caps too.
  const resolveLiveScopeEnvelope = (): ExecScopeAdmissionEnvelope | null => {
    if (opts.scopeEnvelope !== undefined) {
      return opts.scopeEnvelope;
    }
    const totalMemoryBytes = os.totalmem();
    let limitBytes: number | null = null;
    try {
      limitBytes = new CgroupReader().readMemory()?.limitBytes ?? null;
    } catch {
      limitBytes = null;
    }
    return resolveExecScopeAdmissionEnvelope({ cfg: liveScopeConfig, limitBytes, totalMemoryBytes });
  };

  const localScopeProbe = (() => {
    if (opts.sandbox) {
      return {
        policy: null as ExecScopePolicy | null,
        probe: null as ReturnType<typeof probeExecSystemdScopeAvailability> | null,
        envelope: null as ExecScopeAdmissionEnvelope | null,
      };
    }
    const policy = resolveLiveScopePolicy();
    const envelope = policy.enabled && process.platform === "linux" ? resolveLiveScopeEnvelope() : null;
    const probe = probeExecSystemdScopeAvailability({
      policy,
      envelope,
      deps: opts.scopeProbeDeps,
    });
    if (!probe.available && probe.warnOnSkip) {
      logWarn(`evt=exec.scope.unavailable reason=${JSON.stringify(probe.reason)}`);
    }
    return { policy, probe, envelope };
  })();

  const buildLocalScopeLaunch = (targetArgv: readonly string[]): ExecSystemdScopeLaunch | null => {
    if (!localScopeProbe.policy || !localScopeProbe.probe?.available) {
      return null;
    }
    return buildExecSystemdScopeLaunch({
      sessionId,
      targetArgv,
      childEnv: shellRuntimeEnv,
      policy: localScopeProbe.policy,
      memoryBudgetBytes: opts.memoryBudget?.memoryLimitBytes,
      envelope: localScopeProbe.envelope,
      probeResult: localScopeProbe.probe,
    });
  };

  const createSpawnBase = (env: NodeJS.ProcessEnv, systemdScopeUnit?: string) => ({
    runId: sessionId,
    sessionId: opts.sessionKey?.trim() || sessionId,
    backendId: opts.sandbox ? "exec-sandbox" : "exec-host",
    scopeKey: opts.scopeKey,
    cwd: opts.workdir,
    env,
    timeoutMs,
    commandLabel: opts.command,
    ...(systemdScopeUnit ? { systemdScopeUnit } : {}),
    memoryLimitBytes: opts.memoryBudget?.memoryLimitBytes,
    memorySampleIntervalMs: opts.memoryBudget?.sampleMilliseconds,
    captureOutput: false,
    onStdout: onSupervisorStdout,
    ...(onSupervisorStdoutBytes ? { onStdoutBytes: onSupervisorStdoutBytes } : {}),
    onStderr: onSupervisorStderr,
    ...(opts.onCancel ? { onCancel: opts.onCancel } : {}),
  });

  const spawnUnwrapped = async (mode: "child" | "pty"): Promise<ManagedRun> => {
    scopedAttemptActive = false;
    usingPty = mode === "pty";
    if (mode === "pty" && spawnSpec.mode === "pty") {
      return await supervisor.spawn({
        ...createSpawnBase(spawnSpec.env),
        mode: "pty",
        ptyCommand: spawnSpec.ptyCommand,
      });
    }
    const argv = spawnSpec.mode === "pty" ? spawnSpec.childFallbackArgv : spawnSpec.argv;
    return await supervisor.spawn({
      ...createSpawnBase(spawnSpec.env),
      mode: "child",
      argv,
      stdinMode: spawnSpec.mode === "pty" ? "pipe-open" : spawnSpec.stdinMode,
    });
  };

  const initialScopeLaunch =
    spawnSpec.mode === "pty"
      ? buildLocalScopeLaunch(spawnSpec.childFallbackArgv)
      : buildLocalScopeLaunch(spawnSpec.argv);
  let activeScopeLaunch: ExecSystemdScopeLaunch | null = initialScopeLaunch;
  scopedAttemptActive = activeScopeLaunch !== null;

  try {
    if (spawnSpec.mode === "pty") {
      managedRun = activeScopeLaunch
        ? await supervisor.spawn({
            ...createSpawnBase(activeScopeLaunch.env, activeScopeLaunch.scopeUnit),
            mode: "pty",
            ptyCommand: spawnSpec.ptyCommand,
            ptyArgv: activeScopeLaunch.argv,
          })
        : await supervisor.spawn({
            ...createSpawnBase(spawnSpec.env),
            mode: "pty",
            ptyCommand: spawnSpec.ptyCommand,
          });
    } else {
      managedRun = activeScopeLaunch
        ? await supervisor.spawn({
            ...createSpawnBase(activeScopeLaunch.env, activeScopeLaunch.scopeUnit),
            mode: "child",
            argv: activeScopeLaunch.argv,
            stdinMode: spawnSpec.stdinMode,
          })
        : await supervisor.spawn({
            ...createSpawnBase(spawnSpec.env),
            mode: "child",
            argv: spawnSpec.argv,
            stdinMode: spawnSpec.stdinMode,
          });
    }
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err);
    // Only a spawn error that means systemd-run itself never ran: the command
    // cannot have started, so the unscoped spawn below is its first run. Node
    // reports a missing cwd exactly like a missing systemd-run (ENOENT, path
    // "systemd-run"), so a missing workdir is checked first: that is not a
    // scope failure and must not start the cooldown.
    const isSystemdRunSpawnErr =
      activeScopeLaunch !== null && isSystemdRunSpawnError(err) && workdirExists(opts.workdir);
    let ptyFailure: unknown = err;
    if (spawnSpec.mode === "pty" && isSystemdRunSpawnErr) {
      logWarn(`evt=exec.scope.fallback reason=${JSON.stringify(errText)}`);
      markExecScopeFallbackCooldown();
      activeScopeLaunch = null;
      // Only systemd-run failed: keep the terminal, unscoped.
      try {
        managedRun = await spawnUnwrapped("pty");
        ptyFailure = null;
      } catch (ptyErr) {
        ptyFailure = ptyErr;
      }
    }
    if (spawnSpec.mode === "pty" && ptyFailure !== null) {
      const warning = `Warning: PTY spawn failed (${formatErrorMessage(ptyFailure)}); retrying without PTY for \`${opts.command}\`.`;
      logWarn(
        `exec: PTY spawn failed (${formatErrorMessage(ptyFailure)}); retrying without PTY for "${opts.command}".`,
      );
      opts.warnings.push(warning);
      usingPty = false;
      const fallbackScope = isSystemdRunSpawnErr ? null : buildLocalScopeLaunch(spawnSpec.childFallbackArgv);
      activeScopeLaunch = fallbackScope;
      scopedAttemptActive = fallbackScope !== null;
      scopedStdoutBytes = 0;
      scopedStderrTail = "";
      try {
        managedRun = fallbackScope
          ? await supervisor.spawn({
              ...createSpawnBase(fallbackScope.env, fallbackScope.scopeUnit),
              mode: "child",
              argv: fallbackScope.argv,
              stdinMode: "pipe-open",
            })
          : await supervisor.spawn({
              ...createSpawnBase(spawnSpec.env),
              mode: "child",
              argv: spawnSpec.childFallbackArgv,
              stdinMode: "pipe-open",
            });
      } catch (retryErr) {
        if (fallbackScope && isSystemdRunSpawnError(retryErr)) {
          logWarn(`evt=exec.scope.fallback reason=${JSON.stringify(String(retryErr))}`);
          markExecScopeFallbackCooldown();
          activeScopeLaunch = null;
          try {
            managedRun = await spawnUnwrapped("child");
          } catch (plainErr) {
            markExited(session, null, null, "failed");
            throw plainErr;
          }
        } else {
          markExited(session, null, null, "failed");
          throw retryErr;
        }
      }
    } else if (spawnSpec.mode === "pty") {
      // The unscoped PTY above started: nothing more to do.
    } else if (isSystemdRunSpawnErr) {
      logWarn(`evt=exec.scope.fallback reason=${JSON.stringify(errText)}`);
      markExecScopeFallbackCooldown();
      activeScopeLaunch = null;
      try {
        managedRun = await spawnUnwrapped("child");
      } catch (plainErr) {
        outputSink?.discard();
        markExited(session, null, null, "failed");
        throw plainErr;
      }
    } else {
      outputSink?.discard();
      markExited(session, null, null, "failed");
      throw err;
    }
  }
  if (!managedRun) {
    markExited(session, null, null, "failed");
    throw new Error("Exec process handle missing.");
  }
  session.stdin = managedRun.stdin;
  session.pid = managedRun.pid;

  // Close the file before the outcome is read, so the next command sees all of
  // it, and put the line naming it where the output would have been.
  let outputFileSettled: Promise<void> | undefined;
  const settleOutputFile = (): Promise<void> =>
    (outputFileSettled ??= (async () => {
      if (!outputSink) {
        return;
      }
      const saved = await outputSink.close();
      session.outputFile = { path: saved.path, bytes: saved.bytes };
      const separator = session.aggregated && !session.aggregated.endsWith("\n") ? "\n" : "";
      appendOutput(session, "stdout", `${separator}${describeExecOutputFile(saved)}`);
    })());

  // Once spawned, a command is never run again, scoped or not: a re-run would
  // repeat its side effects and the output and stdin the agent already saw.
  // When the run looks like systemd-run failing before the command started, the
  // cooldown sends the next commands unscoped and the result says so.
  const waitWithScopeFallback = async (): Promise<RunExit> => {
    const initialRun = managedRun;
    if (!initialRun) {
      throw new Error("Exec process handle missing.");
    }
    const exit = await initialRun.wait();
    if (
      !cancelled &&
      activeScopeLaunch !== null &&
      looksLikeExecScopeLaunchFailure({
        exitCode: exit.exitCode,
        exitSignal: exit.exitSignal,
        stdoutBytes: scopedStdoutBytes,
        stderrTail: scopedStderrTail,
      })
    ) {
      logWarn(
        `evt=exec.scope.fallback scope=${activeScopeLaunch.scopeUnit} rerun=false reason=${JSON.stringify(
          scopedStderrTail.replace(/\s+/g, " ").trim().slice(0, 240),
        )}`,
      );
      markExecScopeFallbackCooldown();
      flushPendingOutput(session);
      const separator = session.aggregated && !session.aggregated.endsWith("\n") ? "\n" : "";
      appendOutput(session, "stderr", `${separator}${EXEC_SCOPE_LAUNCH_FAILURE_NOTE}`);
    }
    return exit;
  };

  const promise = waitWithScopeFallback()
    .then(async (exit): Promise<ExecProcessOutcome> => {
      await settleOutputFile();
      flushPendingOutput(session);
      const durationMs = Date.now() - startedAt;
      const outcome = buildExecExitOutcome({
        exit,
        aggregated: session.aggregated.trim(),
        durationMs,
        timeoutSec: opts.timeoutSec,
        ...(opts.memoryClass ? { memoryClass: opts.memoryClass } : {}),
      });

      markExited(
        session,
        exit.exitCode,
        exit.exitSignal,
        outcome.status,
        outcome.status === "failed" && outcome.explanation
          ? { kind: outcome.failureKind, reason: outcome.explanation }
          : undefined,
      );
      if (!session.child && session.stdin) {
        session.stdin.destroyed = true;
      }
      if (opts.sandbox?.finalizeExec) {
        await opts.sandbox.finalizeExec({
          status: outcome.status,
          exitCode: exit.exitCode ?? null,
          timedOut: exit.timedOut,
          token: sandboxFinalizeToken,
        });
      }
      return outcome;
    })
    .catch(async (err): Promise<ExecProcessOutcome> => {
      await settleOutputFile().catch(() => undefined);
      markExited(session, null, null, "failed");
      return buildExecRuntimeErrorOutcome({
        error: err,
        aggregated: session.aggregated.trim(),
        durationMs: Date.now() - startedAt,
      });
    });

  return {
    session,
    startedAt,
    pid: session.pid ?? undefined,
    promise,
    kill: () => {
      cancelled = true;
      managedRun?.cancel("manual-cancel");
    },
  };
}
