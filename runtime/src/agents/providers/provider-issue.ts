import { redactSensitiveText } from "../../logging/redact.js";
import type { ProviderIssue } from "../../shared/provider-issue.js";
import type { AuthProfileCredential } from "../auth-profiles/types.js";
import { describeFailoverError } from "../failover-error.js";
import { sanitizeUserFacingText } from "../pi-embedded-helpers/errors.js";
import type { FailoverReason } from "../pi-embedded-helpers/types.js";
import { normalizeProviderId } from "../provider-id.js";
import { getKnownProvider } from "./known-providers.js";

type CredentialType = AuthProfileCredential["type"] | undefined;

type ProviderIssueContext = {
  provider: string;
  reason: FailoverReason;
  credentialType?: CredentialType;
  detail?: string;
  /** Active account-state windows need attention even for otherwise generic failures. */
  activeAccountState?: boolean;
  /** The provider's own code for the refusal (`providerRefusalCode`), when it named one. */
  code?: string;
};

type ProviderIssueOverride = Partial<Pick<ProviderIssue, "title" | "message" | "action" | "actionLabel" | "attention">>;

type ProviderIssuePresenter = (context: ProviderIssueContext) => ProviderIssueOverride | null;

const PROVIDER_LABEL_OVERRIDES: Record<string, string> = {
  anthropic: "Claude",
  "openai-codex": "ChatGPT",
  gemini: "Google Gemini",
  "google-gemini-cli": "Gemini",
  // The same words as the account subject (canon/provider-account-subject.ts) and the Accounts page.
  "google-antigravity": "Google Antigravity",
  "google-vertex": "Google Vertex AI",
  "github-copilot": "GitHub Copilot",
  minimax: "MiniMax",
  xiaomi: "Xiaomi MiMo",
};

export function providerDisplayName(provider: string): string {
  const normalised = normalizeProviderId(provider);
  return (
    PROVIDER_LABEL_OVERRIDES[normalised] ?? getKnownProvider(normalised)?.displayName ?? (provider.trim() || "Provider")
  );
}

const PROVIDER_ISSUE_PRESENTERS: Record<string, ProviderIssuePresenter> = {
  // An organisation that does not allow subscription sign-in refuses every
  // OAuth request with this code (403 permission_error). Reconnecting signs in
  // to the same refusal, so the card says what will work (live on tenant-1a2b3c4e,
  // v0.3.282 shakedown, where it said "Reconnect").
  anthropic: (context) => {
    if (context.code !== "oauth_not_allowed_for_organization") {
      return null;
    }
    return {
      title: "Claude sign-in blocked by the organisation",
      message:
        "This account's organisation does not allow signing in with a Claude subscription, so reconnecting will not help. Add a Claude API key under Admin → Accounts & Pools, or connect an account whose organisation allows it.",
      action: "replace_credential",
      actionLabel: "Add a Claude API key",
      attention: true,
    };
  },
  "openai-codex": (context) => {
    if (context.reason !== "auth" && context.reason !== "auth_permanent" && context.reason !== "session_expired") {
      return null;
    }
    return {
      title: "ChatGPT sign-in expired",
      message: "Reconnect this ChatGPT account under Admin → Accounts & Pools.",
      action: "reconnect",
      actionLabel: "Reconnect ChatGPT",
      attention: true,
    };
  },
  zai: (context) => {
    if (context.reason !== "billing") {
      return null;
    }
    return {
      title: "Z.AI balance exhausted",
      message: "Add credits or a resource package, then test this account again.",
      action: "add_credits",
      actionLabel: "Add Z.AI credits",
      attention: true,
    };
  },
};

function genericProviderIssue(context: ProviderIssueContext): ProviderIssue {
  const label = providerDisplayName(context.provider);
  const credentialAction =
    context.credentialType === "api_key"
      ? {
          action: "replace_credential" as const,
          actionLabel: "Update API key",
          message: `Verify or replace this ${label} API key under Admin → Accounts & Pools.`,
        }
      : {
          action: "reconnect" as const,
          actionLabel: `Reconnect ${label}`,
          message: `Reconnect this ${label} account under Admin → Accounts & Pools.`,
        };

  switch (context.reason) {
    case "auth":
    case "auth_permanent":
    case "session_expired":
      return {
        reason: context.reason,
        severity: "error",
        title: `${label} credentials rejected`,
        ...credentialAction,
        attention: true,
      };
    case "suspended":
      return {
        reason: context.reason,
        severity: "error",
        title: `${label} suspended this account`,
        message: `${label} refuses service on this account, so reconnecting will not help. The account owner can appeal with ${label}; until then Arc uses your other accounts.`,
        action: "appeal",
        actionLabel: `Appeal with ${label}`,
        attention: true,
      };
    case "billing":
      return {
        reason: context.reason,
        severity: "error",
        title: `${label} credits exhausted`,
        message: `Add credits or update billing for ${label}, then test the account again.`,
        action: "add_credits",
        actionLabel: `Review ${label} billing`,
        attention: true,
      };
    case "rate_limit":
      return {
        reason: context.reason,
        severity: "warning",
        title: `${label} usage limit reached`,
        message: "This account is paused while its provider limit recovers.",
        action: "wait",
        actionLabel: "Wait for reset",
        attention: true,
      };
    case "overloaded":
      return {
        reason: context.reason,
        severity: "warning",
        title: `${label} is busy`,
        message: "The provider is temporarily overloaded. Retry shortly.",
        action: "retry",
        actionLabel: "Retry",
        attention: false,
      };
    case "timeout":
      return {
        reason: context.reason,
        severity: "warning",
        title: `${label} timed out`,
        message: "The provider did not respond in time. Retry the request.",
        action: "retry",
        actionLabel: "Retry",
        attention: Boolean(context.activeAccountState),
      };
    case "model_not_found":
      return {
        reason: context.reason,
        severity: "error",
        title: `${label} model unavailable`,
        message: "This model is unavailable for the account or region. Choose another model.",
        action: "choose_model",
        actionLabel: "Choose another model",
        attention: Boolean(context.activeAccountState),
      };
    // #732: the account's plan does not carry this model. Not a setup fault --
    // the generic fallback's "review the provider setup" would send the reader
    // to fix something that is not broken -- and not `model_not_found`'s
    // account-or-region wording either, because another connected account of
    // the same provider may well have the model.
    case "model_unavailable_on_account":
      return {
        reason: context.reason,
        severity: "warning",
        title: `${label} plan does not include this model`,
        message:
          "This account's plan does not include the model. Another connected account may, or choose another model.",
        action: "choose_model",
        actionLabel: "Choose another model",
        attention: false,
      };
    case "context_too_small":
      return {
        reason: context.reason,
        severity: "error",
        title: "Model context is too small",
        message: "Choose a model with a larger context window.",
        action: "choose_model",
        actionLabel: "Choose another model",
        attention: false,
      };
    case "format":
      return {
        reason: context.reason,
        severity: "error",
        title: `${label} rejected the request`,
        message: "Review the provider and model setup, then test it again.",
        action: "review_setup",
        actionLabel: "Review provider setup",
        attention: Boolean(context.activeAccountState),
      };
    case "unknown":
    default:
      return {
        reason: context.reason,
        severity: "error",
        title: `${label} request failed`,
        message: "Review the provider setup and the diagnostic detail, then test it again.",
        action: "review_setup",
        actionLabel: "Review provider setup",
        attention: Boolean(context.activeAccountState),
      };
  }
}

function sanitiseDetail(detail: string | undefined): string | undefined {
  if (!detail?.trim()) {
    return undefined;
  }
  const safe = redactSensitiveText(sanitizeUserFacingText(detail, { errorContext: true }), {
    mode: "tools",
  }).trim();
  return safe || undefined;
}

/**
 * Convert an already-classified router verdict into stable provider copy.
 * Provider-specific presenters only customise recovery text; they never change
 * the canonical reason or any fallback/cooldown decision.
 */
export function presentProviderIssue(context: ProviderIssueContext): ProviderIssue {
  const base = genericProviderIssue(context);
  const providerKey = normalizeProviderId(context.provider);
  const override = PROVIDER_ISSUE_PRESENTERS[providerKey]?.(context) ?? null;
  const detail = sanitiseDetail(context.detail);
  return {
    ...base,
    ...override,
    reason: context.reason,
    ...(detail ? { detail } : {}),
  };
}

/** Classify through the router's existing error seam, then present the verdict. */
export function describeProviderIssue(params: {
  provider: string;
  error: unknown;
  credentialType?: CredentialType;
  activeAccountState?: boolean;
}): ProviderIssue {
  const described = describeFailoverError(params.error);
  return presentProviderIssue({
    provider: params.provider,
    reason: described.reason ?? "unknown",
    credentialType: params.credentialType,
    detail: described.message,
    activeAccountState: params.activeAccountState,
  });
}
