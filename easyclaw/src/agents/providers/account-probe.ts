import crypto from "node:crypto";
import fs from "node:fs/promises";
import type { OpenClawConfig } from "../../config/config.js";
import {
  resolveSessionTranscriptPath,
  resolveSessionTranscriptsDirForAgent,
} from "../../config/sessions/paths.js";
import { createAgentRunLifecycleOwner } from "../../infra/agent-events.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { resolveOpenClawAgentDir } from "../agent-paths.js";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agent-scope.js";
import { describeFailoverError } from "../failover-error.js";
import type { FailoverReason } from "../pi-embedded-helpers/types.js";
import { runEmbeddedPiAgent } from "../pi-embedded.js";
import type { SkillSnapshot } from "../skills.js";
import { resolveDefaultAgentWorkspaceDir } from "../workspace.js";

const PROBE_PROMPT = "Reply with OK. Do not use tools.";

// Provider diagnostics must depend only on the selected provider account. An
// unrelated disabled skill can legitimately retain an unresolved SecretRef in
// the runtime snapshot, so do not discover skills or apply their environment
// overrides during this tool-free probe.
const PROVIDER_PROBE_SKILLS_SNAPSHOT: SkillSnapshot = {
  prompt: "",
  skills: [],
  resolvedSkills: [],
};

/** Lowest portable output allowance for provider diagnostic requests. */
export const MIN_PROVIDER_PROBE_OUTPUT_TOKENS = 16;

export type ProviderProbeStatus =
  | "ok"
  | "auth"
  | "rate_limit"
  | "billing"
  | "timeout"
  | "format"
  | "unknown";

export type ProviderAccountProbeResult = {
  provider: string;
  model: string;
  profileId?: string;
  status: ProviderProbeStatus;
  reason?: FailoverReason;
  error?: string;
  latencyMs: number;
};

/** Backward-compatible CLI status bucket, alongside the exact router reason. */
export function mapFailoverReasonToProbeStatus(
  reason?: FailoverReason | null,
): ProviderProbeStatus {
  if (!reason) {
    return "unknown";
  }
  if (reason === "auth" || reason === "auth_permanent" || reason === "session_expired") {
    return "auth";
  }
  if (reason === "rate_limit" || reason === "overloaded") {
    return "rate_limit";
  }
  if (reason === "billing") {
    return "billing";
  }
  if (reason === "timeout") {
    return "timeout";
  }
  if (reason === "format") {
    return "format";
  }
  return "unknown";
}

/**
 * Run a real, tool-free provider request and return the router's structured
 * verdict. When `profileId` is present the runner probes exactly that account:
 * it may bypass that account's existing cooldown for this explicit check, but
 * it cannot rotate to a sibling and does not clear state before dispatch.
 */
export async function probeProviderAccount(params: {
  config: OpenClawConfig;
  provider: string;
  model: string;
  profileId?: string;
  timeoutMs: number;
  maxTokens: number;
}): Promise<ProviderAccountProbeResult> {
  const maxTokens = Number.isFinite(params.maxTokens) // secret-scan-ok -- numeric output budget
    ? Math.max(MIN_PROVIDER_PROBE_OUTPUT_TOKENS, Math.floor(params.maxTokens))
    : MIN_PROVIDER_PROBE_OUTPUT_TOKENS;
  const agentId = resolveDefaultAgentId(params.config);
  const agentDir = resolveOpenClawAgentDir();
  const workspaceDir =
    resolveAgentWorkspaceDir(params.config, agentId) ?? resolveDefaultAgentWorkspaceDir();
  const sessionDir = resolveSessionTranscriptsDirForAgent(agentId);
  const sessionId = `probe-${params.provider}-${crypto.randomUUID()}`;
  const runId = `probe-${crypto.randomUUID()}`;
  const lifecycleOwner = createAgentRunLifecycleOwner({ runId });
  const sessionFile = resolveSessionTranscriptPath(sessionId, agentId);
  await Promise.all([
    fs.mkdir(workspaceDir, { recursive: true }),
    fs.mkdir(sessionDir, { recursive: true }),
  ]);

  const startedAt = Date.now();
  const buildResult = (
    status: ProviderProbeStatus,
    reason?: FailoverReason,
    error?: string,
  ): ProviderAccountProbeResult => ({
    provider: params.provider,
    model: `${params.provider}/${params.model}`,
    profileId: params.profileId,
    status,
    ...(reason ? { reason } : {}),
    ...(error ? { error } : {}),
    latencyMs: Date.now() - startedAt,
  });
  const buildFailure = (
    error: unknown,
    forcedReason?: FailoverReason,
  ): ProviderAccountProbeResult => {
    const described = describeFailoverError(error);
    const reason = forcedReason ?? described.reason ?? "unknown";
    return buildResult(
      mapFailoverReasonToProbeStatus(reason),
      reason,
      redactSensitiveText(described.message, { mode: "tools" }),
    );
  };

  try {
    const run = await runEmbeddedPiAgent({
      sessionId,
      sessionFile,
      agentId,
      workspaceDir,
      agentDir,
      config: params.config,
      prompt: PROBE_PROMPT,
      disableTools: true,
      skillsSnapshot: PROVIDER_PROBE_SKILLS_SNAPSHOT,
      provider: params.provider,
      model: params.model,
      authProfileId: params.profileId,
      authProfileIdSource: params.profileId ? "user" : undefined,
      // Probe mode also makes provider failures throw when this target uses
      // env/config auth and therefore has no profile id to isolate.
      authProfileProbe: true,
      timeoutMs: params.timeoutMs,
      runId,
      lane: `auth-probe:${params.provider}:${params.profileId ?? "provider"}`,
      thinkLevel: "off",
      reasoningLevel: "off",
      verboseLevel: "off",
      streamParams: { maxTokens }, // secret-scan-ok -- token count, not a token value
      onAgentEvent: lifecycleOwner.observe,
    });
    // Most provider failures throw in probe mode. Keep this final guard because
    // bounded runner failures (for example retry-limit or timeout completion)
    // can legitimately resolve with an error payload instead.
    const errorPayload = run.payloads?.find((payload) => payload.isError);
    const runError = run.meta?.error;
    const timedOut = run.meta?.stopReason === "timeout";
    if (errorPayload || runError || timedOut) {
      const failure = buildFailure(
        errorPayload?.text || runError?.message || "LLM request timed out.",
        timedOut ? "timeout" : undefined,
      );
      lifecycleOwner.error("Provider account probe failed.");
      return failure;
    }
    lifecycleOwner.end();
    return buildResult("ok");
  } catch (error) {
    const failure = buildFailure(error);
    lifecycleOwner.error("Provider account probe failed.");
    return failure;
  }
}
