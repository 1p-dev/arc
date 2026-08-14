import type { ImageContent } from "@earendil-works/pi-ai";
import { resolveSentryPrompt } from "../auto-reply/sentry.js";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import type { OpenClawConfig } from "../config/config.js";
import { shouldLogVerbose } from "../globals.js";
import { buildAgentRuntimeBaseEnv } from "../infra/agent-runtime-env.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { prepareAgentExecRuntime } from "../infra/exec-runtime.js";
import { grantPrincipalReadAccess } from "../infra/principal-read-grant.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { resolveSessionAgentIds } from "./agent-scope.js";
import {
  analyzeBootstrapBudget,
  buildBootstrapInjectionStats,
  buildBootstrapPromptWarning,
  buildBootstrapTruncationReportMeta,
  prependBootstrapPromptWarning,
} from "./bootstrap-budget.js";
import { makeBootstrapWarn, resolveBootstrapContextForRun } from "./bootstrap-files.js";
import { resolveCliBackendConfig } from "./cli-backends.js";
import { prepareCliBundleMcpConfig } from "./cli-runner/bundle-mcp.js";
import {
  appendImagePathsToPrompt,
  buildCliSupervisorScopeKey,
  buildCliArgs,
  buildSystemPrompt,
  enqueueCliRun,
  normalizeCliModel,
  parseCliJson,
  parseCliJsonl,
  resolveCliNoOutputTimeoutMs,
  resolvePromptInput,
  resolveSessionIdToSend,
  resolveSystemPromptUsage,
  writeCliImages,
} from "./cli-runner/helpers.js";
import {
  buildDiskSafeguardBlockedRunResult,
  checkDiskSafeguardAdmission,
} from "./disk-safeguard.js";
import { FailoverError, resolveFailoverStatus } from "./failover-error.js";
import {
  classifyFailoverReason,
  isFailoverErrorMessage,
  resolveBootstrapMaxChars,
  resolveBootstrapPromptTruncationWarningMode,
  resolveBootstrapTotalMaxChars,
} from "./pi-embedded-helpers.js";
import type { EmbeddedPiRunResult } from "./pi-embedded-runner.js";
import { sanitizeEnvVars } from "./sandbox/sanitize-env-vars.js";
import { deliverSystemSessionInput } from "./session-input/system-delivery.js";
import { buildSystemPromptReport } from "./system-prompt-report.js";
import { redactRunIdentifier, resolveRunWorkspaceDir } from "./workspace-run.js";

const log = createSubsystemLogger("agent/claude-cli");

const CLI_BACKEND_SENSITIVE_ENV_PATTERNS: readonly RegExp[] = [
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY(?:_ID)?|KEY|KEY_ID|TOKEN|PASSWORD|SECRET|PRIVATE_?KEY|OAUTH|CREDENTIALS?|AUTH_?PROFILES?|VAULT|CAPABILITY|GRANT)(?:_|$)/iu,
  /^SIDECAR__/iu,
  /^(?:HTTP|HTTPS|ALL)_PROXY$/iu,
  /^SSH_AUTH_SOCK$/iu,
];

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function renderCliCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map(shellQuote).join(" ");
}

function buildCliBackendEnv(
  backendEnv: Record<string, string> | undefined,
): Record<string, string> {
  const sanitized = sanitizeEnvVars(backendEnv ?? {}, {
    customBlockedPatterns: CLI_BACKEND_SENSITIVE_ENV_PATTERNS,
  });
  if (sanitized.blocked.length > 0) {
    throw new Error(
      `CLI backend environment cannot contain credentials or runtime capabilities: ${sanitized.blocked.toSorted().join(", ")}`,
    );
  }
  return {
    ...buildAgentRuntimeBaseEnv({ sourceEnv: process.env, platform: process.platform }),
    ...sanitized.allowed,
  };
}

export async function runCliAgent(params: {
  sessionId: string;
  sessionKey?: string;
  agentId?: string;
  /** Background producer, even when it uses the configured default agent. */
  background?: boolean;
  /** Run trigger, for example `user`, `heartbeat`, or `cron`. */
  trigger?: string;
  sessionFile: string;
  workspaceDir: string;
  config?: OpenClawConfig;
  prompt: string;
  provider: string;
  model?: string;
  thinkLevel?: ThinkLevel;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  runId: string;
  extraSystemPrompt?: string;
  streamParams?: import("./command/types.js").AgentStreamParams;
  ownerNumbers?: string[];
  cliSessionId?: string;
  bootstrapPromptWarningSignaturesSeen?: string[];
  /** Backward-compat fallback when only the previous signature is available. */
  bootstrapPromptWarningSignature?: string;
  images?: ImageContent[];
}): Promise<EmbeddedPiRunResult> {
  const started = Date.now();
  params.abortSignal?.throwIfAborted();
  const workspaceResolution = resolveRunWorkspaceDir({
    workspaceDir: params.workspaceDir,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    config: params.config,
  });
  const resolvedWorkspace = workspaceResolution.workspaceDir;
  const redactedSessionId = redactRunIdentifier(params.sessionId);
  const redactedSessionKey = redactRunIdentifier(params.sessionKey);
  const redactedWorkspace = redactRunIdentifier(resolvedWorkspace);
  if (workspaceResolution.usedFallback) {
    log.warn(
      `[workspace-fallback] caller=runCliAgent reason=${workspaceResolution.fallbackReason} run=${params.runId} session=${redactedSessionId} sessionKey=${redactedSessionKey} agent=${workspaceResolution.agentId} workspace=${redactedWorkspace}`,
    );
  }
  const initialDiskAdmission = checkDiskSafeguardAdmission({
    config: params.config,
    sessionKey: params.sessionKey,
    agentId: workspaceResolution.agentId,
    background: params.background,
    trigger: params.trigger,
  });
  if (!initialDiskAdmission.allowed) {
    log.warn(
      `cli run blocked by disk safeguard: run=${params.runId} session=${redactedSessionId} agent=${initialDiskAdmission.sessionAgentId} episode=${initialDiskAdmission.status.episodeId ?? "unknown"}`,
    );
    return buildDiskSafeguardBlockedRunResult({
      sessionId: params.sessionId,
      provider: params.provider,
      model: params.model,
      startedAtMs: started,
    });
  }
  const workspaceDir = resolvedWorkspace;

  const backendResolved = resolveCliBackendConfig(params.provider, params.config);
  if (!backendResolved) {
    throw new Error(`Unknown CLI backend: ${params.provider}`);
  }
  const preparedBackend = await prepareCliBundleMcpConfig({
    backendId: backendResolved.id,
    backend: backendResolved.config,
    workspaceDir,
    config: params.config,
    warn: (message) => log.warn(message),
  });
  const backend = preparedBackend.backend;
  const modelId = (params.model ?? "default").trim() || "default";
  const normalizedModel = normalizeCliModel(modelId, backend);
  const modelDisplay = `${params.provider}/${modelId}`;

  const extraSystemPrompt = [
    params.extraSystemPrompt?.trim(),
    "Tools are disabled in this session. Do not call tools.",
  ]
    .filter(Boolean)
    .join("\n");

  const sessionLabel = params.sessionKey ?? params.sessionId;
  const { bootstrapFiles, contextFiles } = await resolveBootstrapContextForRun({
    workspaceDir,
    config: params.config,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    warn: makeBootstrapWarn({ sessionLabel, warn: (message) => log.warn(message) }),
  });
  const bootstrapMaxChars = resolveBootstrapMaxChars(params.config);
  const bootstrapTotalMaxChars = resolveBootstrapTotalMaxChars(params.config);
  const bootstrapAnalysis = analyzeBootstrapBudget({
    files: buildBootstrapInjectionStats({
      bootstrapFiles,
      injectedFiles: contextFiles,
    }),
    bootstrapMaxChars,
    bootstrapTotalMaxChars,
  });
  const bootstrapPromptWarningMode = resolveBootstrapPromptTruncationWarningMode(params.config);
  const bootstrapPromptWarning = buildBootstrapPromptWarning({
    analysis: bootstrapAnalysis,
    mode: bootstrapPromptWarningMode,
    seenSignatures: params.bootstrapPromptWarningSignaturesSeen,
    previousSignature: params.bootstrapPromptWarningSignature,
  });
  const { defaultAgentId, sessionAgentId } = resolveSessionAgentIds({
    sessionKey: params.sessionKey,
    config: params.config,
    agentId: params.agentId,
  });
  const heartbeatPrompt =
    sessionAgentId === defaultAgentId
      ? resolveSentryPrompt(params.config?.agents?.defaults?.sentry?.prompt)
      : undefined;
  const systemPrompt = buildSystemPrompt({
    workspaceDir,
    config: params.config,
    defaultThinkLevel: params.thinkLevel,
    extraSystemPrompt,
    ownerNumbers: params.ownerNumbers,
    heartbeatPrompt,
    tools: [],
    contextFiles,
    modelDisplay,
    agentId: sessionAgentId,
  });
  const systemPromptReport = buildSystemPromptReport({
    source: "run",
    generatedAt: Date.now(),
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    provider: params.provider,
    model: modelId,
    workspaceDir,
    bootstrapMaxChars,
    bootstrapTotalMaxChars,
    bootstrapTruncation: buildBootstrapTruncationReportMeta({
      analysis: bootstrapAnalysis,
      warningMode: bootstrapPromptWarningMode,
      warning: bootstrapPromptWarning,
    }),
    sandbox: { mode: "off", sandboxed: false },
    systemPrompt,
    bootstrapFiles,
    injectedFiles: contextFiles,
    skillsPrompt: "",
    tools: [],
  });

  // Helper function to execute CLI with given session ID
  const executeCliWithSession = async (
    cliSessionIdToUse?: string,
  ): Promise<{
    text: string;
    blocked?: boolean;
    sessionId?: string;
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      total?: number;
    };
  }> => {
    const { sessionId: resolvedSessionId, isNew } = resolveSessionIdToSend({
      backend,
      cliSessionId: cliSessionIdToUse,
    });
    const useResume = Boolean(
      cliSessionIdToUse && resolvedSessionId && backend.resumeArgs && backend.resumeArgs.length > 0,
    );
    const systemPromptArg = resolveSystemPromptUsage({
      backend,
      isNewSession: isNew,
      systemPrompt,
    });

    let imagePaths: string[] | undefined;
    let cleanupImages: (() => Promise<void>) | undefined;
    let prompt = prependBootstrapPromptWarning(params.prompt, bootstrapPromptWarning.lines, {
      preserveExactPrompt: heartbeatPrompt,
    });
    if (params.images && params.images.length > 0) {
      const imagePayload = await writeCliImages(params.images);
      imagePaths = imagePayload.paths;
      cleanupImages = imagePayload.cleanup;
      if (!backend.imageArg) {
        prompt = appendImagePathsToPrompt(prompt, imagePaths);
      }
    }

    const { argsPrompt, stdin } = resolvePromptInput({
      backend,
      prompt,
    });
    const stdinPayload = stdin ?? "";
    const baseArgs = useResume ? (backend.resumeArgs ?? backend.args ?? []) : (backend.args ?? []);
    const resolvedArgs = useResume
      ? baseArgs.map((entry) => entry.replaceAll("{sessionId}", resolvedSessionId ?? ""))
      : baseArgs;
    const args = buildCliArgs({
      backend,
      baseArgs: resolvedArgs,
      modelId: normalizedModel,
      sessionId: resolvedSessionId,
      systemPrompt: systemPromptArg,
      imagePaths,
      promptArg: argsPrompt,
      useResume,
    });

    const serialize = backend.serialize ?? true;
    const queueKey = serialize ? backendResolved.id : `${backendResolved.id}:${params.runId}`;

    try {
      const output = await enqueueCliRun(
        queueKey,
        async () => {
          const queuedDiskAdmission = checkDiskSafeguardAdmission({
            config: params.config,
            sessionKey: params.sessionKey,
            agentId: workspaceResolution.agentId,
            background: params.background,
            trigger: params.trigger,
          });
          if (!queuedDiskAdmission.allowed) {
            return { text: "", blocked: true };
          }
          log.info(
            `cli exec: provider=${params.provider} model=${normalizedModel} promptChars=${params.prompt.length}`,
          );
          const logOutputText = isTruthyEnvValue(process.env.OPENCLAW_CLAUDE_CLI_LOG_OUTPUT);
          if (logOutputText) {
            const logArgs: string[] = [];
            for (let i = 0; i < args.length; i += 1) {
              const arg = args[i] ?? "";
              if (arg === backend.systemPromptArg) {
                const systemPromptValue = args[i + 1] ?? "";
                logArgs.push(arg, `<systemPrompt:${systemPromptValue.length} chars>`);
                i += 1;
                continue;
              }
              if (arg === backend.sessionArg) {
                logArgs.push(arg, args[i + 1] ?? "");
                i += 1;
                continue;
              }
              if (arg === backend.modelArg) {
                logArgs.push(arg, args[i + 1] ?? "");
                i += 1;
                continue;
              }
              if (arg === backend.imageArg) {
                logArgs.push(arg, "<image>");
                i += 1;
                continue;
              }
              logArgs.push(arg);
            }
            if (argsPrompt) {
              const promptIndex = logArgs.indexOf(argsPrompt);
              if (promptIndex >= 0) {
                logArgs[promptIndex] = `<prompt:${argsPrompt.length} chars>`;
              }
            }
            log.info(`cli argv: ${backend.command} ${logArgs.join(" ")}`);
          }

          const baseEnv = buildCliBackendEnv(backend.env);
          for (const key of backend.clearEnv ?? []) {
            delete baseEnv[key];
          }
          const runtime = await prepareAgentExecRuntime({
            agentId: workspaceResolution.agentId,
            command: renderCliCommand(backend.command, args),
            workdir: workspaceDir,
            workspaceRoot: workspaceDir,
            env: baseEnv,
            usePty: false,
            shell: { command: "/bin/sh", args: ["-lc"] },
          });
          if (runtime.mode !== "isolated" && process.platform === "linux") {
            throw new Error(
              `CLI backend execution requires OS identity separation (${runtime.identityReason})`,
            );
          }
          if (runtime.mode === "isolated" && preparedBackend.mcpConfigDir) {
            // The merged mcp.json lives in a 0700 gateway-owned managed temp
            // dir; the backend runs as the runtime principal and cannot read
            // it without an explicit grant.
            await grantPrincipalReadAccess({
              directory: preparedBackend.mcpConfigDir,
              username: runtime.principal.username,
            });
          }
          const argv =
            runtime.mode === "isolated" ? runtime.transportArgv : [backend.command, ...args];
          const noOutputTimeoutMs = resolveCliNoOutputTimeoutMs({
            backend,
            timeoutMs: params.timeoutMs,
            useResume,
          });
          const supervisor = getProcessSupervisor();
          const scopeKey = buildCliSupervisorScopeKey({
            backend,
            backendId: backendResolved.id,
            cliSessionId: useResume ? resolvedSessionId : undefined,
          });

          const managedRun = await supervisor.spawn({
            sessionId: params.sessionId,
            backendId: backendResolved.id,
            scopeKey,
            replaceExistingScope: Boolean(useResume && scopeKey),
            mode: "child",
            argv,
            timeoutMs: params.timeoutMs,
            noOutputTimeoutMs,
            cwd: runtime.workdir,
            env: runtime.transportEnv,
            input: stdinPayload,
          });
          const cancelOnAbort = () => managedRun.cancel("manual-cancel");
          if (params.abortSignal?.aborted) {
            cancelOnAbort();
          } else {
            params.abortSignal?.addEventListener("abort", cancelOnAbort, { once: true });
          }
          let result: Awaited<ReturnType<typeof managedRun.wait>>;
          try {
            result = await managedRun.wait();
            params.abortSignal?.throwIfAborted();
          } finally {
            params.abortSignal?.removeEventListener("abort", cancelOnAbort);
          }

          const stdout = result.stdout.trim();
          const stderr = result.stderr.trim();
          if (logOutputText) {
            if (stdout) {
              log.info(`cli stdout:\n${stdout}`);
            }
            if (stderr) {
              log.info(`cli stderr:\n${stderr}`);
            }
          }
          if (shouldLogVerbose()) {
            if (stdout) {
              log.debug(`cli stdout:\n${stdout}`);
            }
            if (stderr) {
              log.debug(`cli stderr:\n${stderr}`);
            }
          }

          if (result.exitCode !== 0 || result.reason !== "exit") {
            if (result.reason === "no-output-timeout" || result.noOutputTimedOut) {
              const timeoutReason = `CLI produced no output for ${Math.round(noOutputTimeoutMs / 1000)}s and was terminated.`;
              log.warn(
                `cli watchdog timeout: provider=${params.provider} model=${modelId} session=${resolvedSessionId ?? params.sessionId} noOutputTimeoutMs=${noOutputTimeoutMs} pid=${managedRun.pid ?? "unknown"}`,
              );
              if (params.sessionKey) {
                const stallNotice = [
                  `CLI agent (${params.provider}) produced no output for ${Math.round(noOutputTimeoutMs / 1000)}s and was terminated.`,
                  "It may have been waiting for interactive input or an approval prompt.",
                  "For Claude Code, prefer --permission-mode bypassPermissions --print.",
                ].join(" ");
                void deliverSystemSessionInput({
                  sessionKey: params.sessionKey,
                  idempotencyKey: `cli-watchdog:${params.runId ?? managedRun.runId}`,
                  input: {
                    kind: "system",
                    type: "cli-watchdog",
                    text: stallNotice,
                    severity: "warn",
                    rollupKey: `cli-watchdog:${params.provider}:${resolvedSessionId ?? params.sessionId}`,
                    modelContextLimit: 1,
                    data: {
                      source: "cli-watchdog",
                      event: "no-output-timeout",
                      provider: params.provider,
                      model: modelId,
                      noOutputTimeoutMs,
                    },
                  },
                }).catch((error) => {
                  log.warn(
                    `cli watchdog delivery failed: ${error instanceof Error ? error.message : String(error)}`,
                  );
                });
              }
              throw new FailoverError(timeoutReason, {
                reason: "timeout",
                provider: params.provider,
                model: modelId,
                status: resolveFailoverStatus("timeout"),
              });
            }
            if (result.reason === "overall-timeout") {
              const timeoutReason = `CLI exceeded timeout (${Math.round(params.timeoutMs / 1000)}s) and was terminated.`;
              throw new FailoverError(timeoutReason, {
                reason: "timeout",
                provider: params.provider,
                model: modelId,
                status: resolveFailoverStatus("timeout"),
              });
            }
            const err = stderr || stdout || "CLI failed.";
            const reason = classifyFailoverReason(err) ?? "unknown";
            const status = resolveFailoverStatus(reason);
            throw new FailoverError(err, {
              reason,
              provider: params.provider,
              model: modelId,
              status,
            });
          }

          const outputMode = useResume ? (backend.resumeOutput ?? backend.output) : backend.output;

          if (outputMode === "text") {
            return { text: stdout, sessionId: undefined };
          }
          if (outputMode === "jsonl") {
            const parsed = parseCliJsonl(stdout, backend);
            return parsed ?? { text: stdout };
          }

          const parsed = parseCliJson(stdout, backend);
          return parsed ?? { text: stdout };
        },
        params.abortSignal,
      );

      return output;
    } finally {
      if (cleanupImages) {
        await cleanupImages();
      }
    }
  };

  // Try with the provided CLI session ID first
  try {
    try {
      const output = await executeCliWithSession(params.cliSessionId);
      if (output.blocked) {
        return buildDiskSafeguardBlockedRunResult({
          sessionId: params.sessionId,
          provider: params.provider,
          model: params.model,
          startedAtMs: started,
        });
      }
      const text = output.text?.trim();
      const payloads = text ? [{ text }] : undefined;

      return {
        payloads,
        meta: {
          durationMs: Date.now() - started,
          systemPromptReport,
          agentMeta: {
            sessionId: output.sessionId ?? params.cliSessionId ?? params.sessionId ?? "",
            provider: params.provider,
            model: modelId,
            usage: output.usage,
          },
        },
      };
    } catch (err) {
      params.abortSignal?.throwIfAborted();
      if (err instanceof FailoverError) {
        // Check if this is a session expired error and we have a session to clear
        if (err.reason === "session_expired" && params.cliSessionId && params.sessionKey) {
          log.warn(
            `CLI session expired, clearing session ID and retrying: provider=${params.provider} session=${redactRunIdentifier(params.cliSessionId)}`,
          );

          // Clear the expired session ID from the session entry
          // This requires access to the session store, which we don't have here
          // We'll need to modify the caller to handle this case

          // For now, retry without the session ID to create a new session
          const output = await executeCliWithSession(undefined);
          if (output.blocked) {
            return buildDiskSafeguardBlockedRunResult({
              sessionId: params.sessionId,
              provider: params.provider,
              model: params.model,
              startedAtMs: started,
            });
          }
          const text = output.text?.trim();
          const payloads = text ? [{ text }] : undefined;

          return {
            payloads,
            meta: {
              durationMs: Date.now() - started,
              systemPromptReport,
              agentMeta: {
                sessionId: output.sessionId ?? params.sessionId ?? "",
                provider: params.provider,
                model: modelId,
                usage: output.usage,
              },
            },
          };
        }
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (isFailoverErrorMessage(message)) {
        const reason = classifyFailoverReason(message) ?? "unknown";
        const status = resolveFailoverStatus(reason);
        throw new FailoverError(message, {
          reason,
          provider: params.provider,
          model: modelId,
          status,
        });
      }
      throw err;
    }
  } finally {
    await preparedBackend.cleanup?.();
  }
}

export async function runClaudeCliAgent(params: {
  sessionId: string;
  sessionKey?: string;
  agentId?: string;
  background?: boolean;
  trigger?: string;
  sessionFile: string;
  workspaceDir: string;
  config?: OpenClawConfig;
  prompt: string;
  provider?: string;
  model?: string;
  thinkLevel?: ThinkLevel;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  runId: string;
  extraSystemPrompt?: string;
  ownerNumbers?: string[];
  claudeSessionId?: string;
  images?: ImageContent[];
}): Promise<EmbeddedPiRunResult> {
  return runCliAgent({
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    background: params.background,
    trigger: params.trigger,
    sessionFile: params.sessionFile,
    workspaceDir: params.workspaceDir,
    config: params.config,
    prompt: params.prompt,
    provider: params.provider ?? "claude-cli",
    model: params.model ?? "opus",
    thinkLevel: params.thinkLevel,
    timeoutMs: params.timeoutMs,
    abortSignal: params.abortSignal,
    runId: params.runId,
    extraSystemPrompt: params.extraSystemPrompt,
    ownerNumbers: params.ownerNumbers,
    cliSessionId: params.claudeSessionId,
    images: params.images,
  });
}
