import type { ProviderIssue } from "../shared/provider-issue.js";
import { FailoverError, isFailoverError } from "./failover-error.js";
import type { FallbackAttempt } from "./model-fallback.types.js";
import type { FailoverReason } from "./pi-embedded-helpers.js";
import { presentProviderIssue, providerDisplayName } from "./providers/provider-issue.js";

const AUTH_REASONS = new Set<FailoverReason>(["auth", "auth_permanent", "session_expired"]);
const LIMIT_REASONS = new Set<FailoverReason>(["billing", "rate_limit", "overloaded"]);

export type AvailableFallbackProvider = {
  provider: string;
  label: string;
};

export type TerminalModelFailureAction = {
  label: string;
  path: "/settings/providers" | "/settings/models";
};

export type TerminalModelFailurePresentation = {
  reason: FailoverReason;
  provider?: string;
  title: string;
  message: string;
  action: TerminalModelFailureAction;
  attempts: FallbackAttempt[];
  availableProviders: AvailableFallbackProvider[];
};

export class ModelFallbackFailureError extends FailoverError {
  readonly attempts: FallbackAttempt[];
  readonly presentation: TerminalModelFailurePresentation;

  constructor(
    message: string,
    params: {
      attempts: FallbackAttempt[];
      presentation: TerminalModelFailurePresentation;
      profileId?: string;
      cause?: unknown;
    },
  ) {
    super(message, {
      reason: params.presentation.reason,
      provider: params.presentation.provider,
      profileId: params.profileId,
      cause: params.cause,
    });
    this.name = "ModelFallbackFailureError";
    this.attempts = params.attempts.map((attempt) => ({ ...attempt }));
    this.presentation = {
      ...params.presentation,
      attempts: this.attempts,
      availableProviders: params.presentation.availableProviders.map((provider) => ({
        ...provider,
      })),
    };
  }
}

export function isModelFallbackFailureError(error: unknown): error is ModelFallbackFailureError {
  return error instanceof ModelFallbackFailureError;
}

function attemptReason(attempt: FallbackAttempt): FailoverReason {
  return attempt.reason ?? "unknown";
}

export function resolveTerminalModelFailureReason(
  attempts: readonly FallbackAttempt[],
): FailoverReason {
  const reasons = attempts.map(attemptReason);
  if (reasons.length === 0) {
    return "unknown";
  }
  if (reasons.every((reason) => AUTH_REASONS.has(reason))) {
    return reasons.every((reason) => reason === "auth_permanent") ? "auth_permanent" : "auth";
  }
  if (reasons.every((reason) => LIMIT_REASONS.has(reason))) {
    if (reasons.includes("billing")) {
      return "billing";
    }
    if (reasons.includes("rate_limit")) {
      return "rate_limit";
    }
    return "overloaded";
  }
  if (reasons.every((reason) => reason === "model_not_found")) {
    return "model_not_found";
  }
  if (reasons.every((reason) => reason === "context_too_small")) {
    return "context_too_small";
  }
  return "unknown";
}

function uniqueAttemptProviders(attempts: readonly FallbackAttempt[]): string[] {
  return Array.from(new Set(attempts.map((attempt) => attempt.provider.trim()).filter(Boolean)));
}

function formatProviderList(providers: string[]): string {
  const labels = providers.map(providerDisplayName);
  if (labels.length <= 1) {
    return labels[0] ?? "your provider";
  }
  if (labels.length === 2) {
    return `${labels[0]} and ${labels[1]}`;
  }
  return `${labels.slice(0, -1).join(", ")}, and ${labels.at(-1)}`;
}

function providerIssueForSingleProvider(params: {
  provider?: string;
  reason: FailoverReason;
}): ProviderIssue | undefined {
  return params.provider
    ? presentProviderIssue({
        provider: params.provider,
        reason: params.reason,
      })
    : undefined;
}

function availabilityHint(providers: readonly AvailableFallbackProvider[]): string | undefined {
  const first = providers[0];
  if (!first) {
    return undefined;
  }
  const additional =
    providers.length > 1
      ? ` ${providers.length - 1} other connected providers are also available.`
      : "";
  return `${first.label} is connected but is not in this agent's model chain. Switch to it or add it under Settings → Models.${additional}`;
}

function appendHint(message: string, hint: string | undefined): string {
  return hint ? `${message} ${hint}` : message;
}

export function presentTerminalModelFailure(params: {
  attempts: readonly FallbackAttempt[];
  availableProviderIds?: readonly string[];
}): TerminalModelFailurePresentation {
  const attempts = params.attempts.map((attempt) => ({ ...attempt }));
  const reason = resolveTerminalModelFailureReason(attempts);
  const providers = uniqueAttemptProviders(attempts);
  const provider = providers.length === 1 ? providers[0] : undefined;
  const providerIssue = providerIssueForSingleProvider({ provider, reason });
  const availableProviders = Array.from(
    new Set(
      (params.availableProviderIds ?? []).map((candidate) => candidate.trim()).filter(Boolean),
    ),
  ).map((candidate) => ({
    provider: candidate,
    label: providerDisplayName(candidate),
  }));
  const hint = availabilityHint(availableProviders);

  if (AUTH_REASONS.has(reason)) {
    return {
      reason,
      provider,
      title: providerIssue?.title ?? "Provider connections need attention",
      message: appendHint(
        providerIssue?.message ??
          `Reconnect ${formatProviderList(providers)} under Settings → Providers.`,
        hint,
      ),
      action: { label: "Reconnect provider", path: "/settings/providers" },
      attempts,
      availableProviders,
    };
  }

  if (reason === "billing") {
    return {
      reason,
      provider,
      title: providerIssue?.title ?? "Provider credits are exhausted",
      message: appendHint(
        providerIssue?.message ??
          `Add credits for ${formatProviderList(providers)}, or switch to another connected provider.`,
        hint,
      ),
      action: { label: "Review provider", path: "/settings/providers" },
      attempts,
      availableProviders,
    };
  }

  if (reason === "rate_limit") {
    return {
      reason,
      provider,
      title: providerIssue?.title ?? "Every configured provider is rate-limited",
      message: appendHint(
        `Wait for ${formatProviderList(providers)} to reset, or switch to another connected provider.`,
        hint,
      ),
      action: { label: "Review providers", path: "/settings/providers" },
      attempts,
      availableProviders,
    };
  }

  if (reason === "overloaded") {
    return {
      reason,
      provider,
      title: providerIssue?.title ?? "Every configured provider is busy",
      message: appendHint(
        "The providers are temporarily unavailable. Try again shortly or switch models.",
        hint,
      ),
      action: { label: "Review model routing", path: "/settings/models" },
      attempts,
      availableProviders,
    };
  }

  if (reason === "context_too_small") {
    return {
      reason,
      provider,
      title: "Conversation does not fit the configured models",
      message: "Compact the conversation, or choose a model with a larger context window.",
      action: { label: "Choose a larger model", path: "/settings/models" },
      attempts,
      availableProviders,
    };
  }

  return {
    reason,
    provider,
    title: "No working model is configured",
    message: appendHint(
      "Choose another model or update this agent's fallback chain under Settings → Models.",
      hint,
    ),
    action: { label: "Review model routing", path: "/settings/models" },
    attempts,
    availableProviders,
  };
}

export function createModelFallbackFailureError(params: {
  message: string;
  attempts: FallbackAttempt[];
  availableProviderIds?: readonly string[];
  lastError?: unknown;
}): ModelFallbackFailureError {
  const presentation = presentTerminalModelFailure({
    attempts: params.attempts,
    availableProviderIds: params.availableProviderIds,
  });
  const profileId = isFailoverError(params.lastError) ? params.lastError.profileId : undefined;
  return new ModelFallbackFailureError(params.message, {
    attempts: params.attempts,
    presentation,
    profileId,
    cause: params.lastError,
  });
}

export function formatTerminalModelFailureForUser(error: ModelFallbackFailureError): string {
  return `⚠️ ${error.presentation.title}. ${error.presentation.message}`;
}

export function serializeTerminalModelFailure(
  error: ModelFallbackFailureError,
): TerminalModelFailurePresentation {
  return {
    ...error.presentation,
    attempts: error.presentation.attempts.map((attempt) => ({ ...attempt })),
    availableProviders: error.presentation.availableProviders.map((provider) => ({
      ...provider,
    })),
  };
}
