import { resolveAgentConfig, resolveDefaultAgentId } from "../agents/agent-scope.js";
import {
  DEFAULT_SENTRY_ACK_MAX_CHARS,
  DEFAULT_SENTRY_EVERY,
  resolveSentryPrompt as resolveSentryPromptText,
} from "../auto-reply/sentry.js";
import { parseDurationMs } from "../cli/parse-duration.js";
import type { OpenClawConfig } from "../config/config.js";
import type { AgentDefaultsConfig } from "../config/types.agent-defaults.js";
import { normalizeAgentId } from "../routing/session-key.js";

type SentryConfig = AgentDefaultsConfig["sentry"];

export type SentrySummary = {
  enabled: boolean;
  every: string;
  everyMs: number | null;
  prompt: string;
  target: string;
  model?: string;
  ackMaxChars: number;
};

const DEFAULT_SENTRY_TARGET = "none";

function hasExplicitSentryAgents(cfg: OpenClawConfig) {
  const list = cfg.agents?.list ?? [];
  return list.some((entry) => Boolean(entry?.sentry));
}

export function isSentryEnabledForAgent(cfg: OpenClawConfig, agentId?: string): boolean {
  const resolvedAgentId = normalizeAgentId(agentId ?? resolveDefaultAgentId(cfg));
  const list = cfg.agents?.list ?? [];
  const hasExplicit = hasExplicitSentryAgents(cfg);
  if (hasExplicit) {
    return list.some(
      (entry) => Boolean(entry?.sentry) && normalizeAgentId(entry?.id) === resolvedAgentId,
    );
  }
  return resolvedAgentId === resolveDefaultAgentId(cfg);
}

export function resolveSentryIntervalMs(
  cfg: OpenClawConfig,
  overrideEvery?: string,
  sentry?: SentryConfig,
) {
  const raw =
    overrideEvery ??
    sentry?.every ??
    cfg.agents?.defaults?.sentry?.every ??
    DEFAULT_SENTRY_EVERY;
  if (!raw) {
    return null;
  }
  const trimmed = String(raw).trim();
  if (!trimmed) {
    return null;
  }
  let ms: number;
  try {
    ms = parseDurationMs(trimmed, { defaultUnit: "m" });
  } catch {
    return null;
  }
  if (ms <= 0) {
    return null;
  }
  return ms;
}

export function resolveSentrySummaryForAgent(
  cfg: OpenClawConfig,
  agentId?: string,
): SentrySummary {
  const defaults = cfg.agents?.defaults?.sentry;
  const overrides = agentId ? resolveAgentConfig(cfg, agentId)?.sentry : undefined;
  const enabled = isSentryEnabledForAgent(cfg, agentId);

  if (!enabled) {
    return {
      enabled: false,
      every: "disabled",
      everyMs: null,
      prompt: resolveSentryPromptText(defaults?.prompt),
      target: defaults?.target ?? DEFAULT_SENTRY_TARGET,
      model: defaults?.model,
      ackMaxChars: Math.max(0, defaults?.ackMaxChars ?? DEFAULT_SENTRY_ACK_MAX_CHARS),
    };
  }

  const merged = defaults || overrides ? { ...defaults, ...overrides } : undefined;
  const every = merged?.every ?? defaults?.every ?? overrides?.every ?? DEFAULT_SENTRY_EVERY;
  const everyMs = resolveSentryIntervalMs(cfg, undefined, merged);
  const prompt = resolveSentryPromptText(
    merged?.prompt ?? defaults?.prompt ?? overrides?.prompt,
  );
  const target =
    merged?.target ?? defaults?.target ?? overrides?.target ?? DEFAULT_SENTRY_TARGET;
  const model = merged?.model ?? defaults?.model ?? overrides?.model;
  const ackMaxChars = Math.max(
    0,
    merged?.ackMaxChars ??
      defaults?.ackMaxChars ??
      overrides?.ackMaxChars ??
      DEFAULT_SENTRY_ACK_MAX_CHARS,
  );

  return {
    enabled: true,
    every,
    everyMs,
    prompt,
    target,
    model,
    ackMaxChars,
  };
}
