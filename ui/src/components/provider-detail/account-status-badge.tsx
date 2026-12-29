import { Ban, MapPinOff, PackageX, PowerOff, ShieldAlert, Snowflake, UserX, AlertCircle, WifiOff } from "lucide-react";
import {
  accountCooldownDescription,
  isModelScopedCooldown,
  isOneOffAllowanceUsedUp,
  modelScopedCooldownLabel,
  modelScopedCooldownSentence,
  ONE_OFF_ALLOWANCE_USED_UP,
} from "@/lib/cooldown-copy";
import { availabilityToneClasses, formatAvailabilityUntil } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import { vendorSuspensionSentence, type VendorSuspension } from "@/lib/vendor-suspension";
import type { ProviderAccountCooldown, ProviderAccountIssue } from "@/gateway/providerUsage";

export interface AccountStatusBadgeInput {
  profileId: string;
  /** The account's "Use in Arc" master switch is off (highest precedence). */
  notUsedInArc?: boolean;
  /** Optional tooltip explaining why Use in Arc is off. */
  notUsedInArcTitle?: string;
  operatorDisabled?: { until: number | null; note?: string } | null;
  /** The provider extension backing this stored account is not installed (Slice 6D). */
  extensionNotInstalled?: boolean;
  /** True when the provider itself has been retired (D-1215), rendering "No longer supported" instead of "Extension not installed". */
  extensionRetired?: boolean;
  /** An API key its provider never uses: "API key not used" instead of "Extension not installed". */
  keyNeverUsed?: boolean;
  /** Optional operator-facing hint explaining which extension is missing or retired. */
  missingExtensionHint?: string;
  /** The vendor suspended this account: outranks "Disabled in CLIProxyAPI", which is only how the router reacted. */
  suspendedByProvider?: VendorSuspension | null;
  /** Provider name for the suspension sentence (e.g. "Google Antigravity"). */
  providerName?: string;
  /** Explicitly paused in the router (`routerPaused: true`). */
  routerPaused?: boolean;
  routerSwitchedOff?: boolean;
  routerNotServing?: boolean;
  routerUnreachable?: boolean;
  providerSwitchedOff?: boolean;
  needsAddress?: boolean;
  signedOut?: boolean;
  stepOffered?: boolean;
  /** Account is on in Arc, but set to only when you pick it (used in pools editor). */
  onlyWhenPicked?: boolean;
  cooldown?: Pick<ProviderAccountCooldown, "reason" | "until" | "scope" | "models"> | null;
  accountIssue?: Pick<ProviderAccountIssue, "reason" | "title" | "message"> | null;
  /** Undismissed failed/unfinished sign-in attempt (tooltip text or boolean). */
  lastSignInFailed?: string | boolean;
  nowMs?: number;
  /** Compact pill for modal subtitle vs standard row pill. */
  compact?: boolean;
  /** Keep text always visible (e.g. phone wrapped status line or modal subtitle). */
  alwaysShowText?: boolean;
  formatRemaining: (until: number, now: number) => string;
}

/**
 * Single winning abnormal status pill for an account row or modal subtitle.
 * Follows the availability precedence ladder: Off > Extension not installed >
 * Suspended by provider > Disabled in CLIProxyAPI > Not serving > Needs address > Signed out >
 * Cooling > Finish setup > Account issue > Sign-in failed.
 */
export function AccountStatusBadge({
  profileId,
  notUsedInArc,
  notUsedInArcTitle,
  operatorDisabled,
  extensionNotInstalled,
  extensionRetired,
  keyNeverUsed,
  missingExtensionHint,
  suspendedByProvider,
  providerName,
  routerPaused,
  routerSwitchedOff,
  routerNotServing,
  routerUnreachable,
  providerSwitchedOff,
  needsAddress,
  signedOut,
  stepOffered,
  onlyWhenPicked,
  cooldown,
  accountIssue,
  lastSignInFailed,
  nowMs = Date.now(),
  compact = false,
  alwaysShowText = false,
  formatRemaining,
}: AccountStatusBadgeInput) {
  const sizeClass = compact ? "h-6 px-2 text-xs" : "h-6 px-2 text-xs";
  const textClass = alwaysShowText ? "inline" : "inline";
  const activeDisabled =
    operatorDisabled && (operatorDisabled.until === null || operatorDisabled.until > nowMs)
      ? operatorDisabled
      : null;

  if (notUsedInArc && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md font-medium",
          sizeClass,
          availabilityToneClasses("intent"),
        )}
        title={
          notUsedInArcTitle?.trim() ||
          "Arc never uses this account: not when picked, not by agents, no tests or usage checks. Turn on Use in Arc in its account window."
        }
        data-not-used-in-arc={profileId}
      >
        <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className={textClass}>Not used in Arc</span>
      </span>
    );
  }

  if (activeDisabled && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md font-medium",
          sizeClass,
          availabilityToneClasses("intent"),
        )}
        title={
          (activeDisabled.until === null
            ? "You turned this account off. It stays off until you turn it back on."
            : `You turned this account off until ${formatAvailabilityUntil(activeDisabled.until)}. It comes back on by itself then.`) +
          " Nothing routes to it meanwhile. Reconnecting the account also turns it back on." +
          (activeDisabled.note ? ` Note: ${activeDisabled.note}` : "")
        }
      >
        <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className={textClass}>
          {activeDisabled.until === null ? "Off" : `Off until ${formatAvailabilityUntil(activeDisabled.until)}`}
        </span>
      </span>
    );
  }

  if (extensionRetired && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-muted font-medium text-muted-foreground",
          sizeClass,
        )}
        title={
          missingExtensionHint?.trim() ||
          "This provider is no longer supported. Remove this account when you are ready."
        }
        data-extension-retired={profileId}
      >
        <span className={textClass}>No longer supported</span>
      </span>
    );
  }

  if (extensionNotInstalled && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md font-medium",
          sizeClass,
          availabilityToneClasses("automatic"),
        )}
        title={
          missingExtensionHint?.trim() ||
          "This provider's extension is not installed. Saved credentials and pool order are preserved, and nothing routes to it until the extension is reinstalled."
        }
        data-extension-not-installed={profileId}
      >
        <PackageX className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className={textClass}>{keyNeverUsed ? "API key not used" : "Extension not installed"}</span>
      </span>
    );
  }

  if (suspendedByProvider && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))] font-medium text-destructive",
          sizeClass,
        )}
        title={vendorSuspensionSentence(providerName?.trim() || "The provider")}
        data-suspended-by-provider={profileId}
      >
        <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className={textClass}>Suspended by provider</span>
      </span>
    );
  }

  if ((routerPaused || routerSwitchedOff) && !providerSwitchedOff) {
    const label = routerPaused ? "Paused in CLIProxyAPI" : "Disabled in CLIProxyAPI";
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md font-medium",
          sizeClass,
          availabilityToneClasses("automatic"),
        )}
        title={
          routerPaused
            ? "Paused in CLIProxyAPI for every app that uses this router. Resume it in this account's window or in CLIProxyAPI."
            : "Switched off in the router's own panel. Turn it back on there."
        }
        data-router-disabled={profileId}
      >
        <PowerOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className={textClass}>{label}</span>
      </span>
    );
  }

  if (routerNotServing && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md font-medium",
          sizeClass,
          availabilityToneClasses("automatic"),
        )}
        title="The router lists no models for this account right now. Nothing routes to it until it serves models again."
        data-router-not-serving={profileId}
      >
        <PowerOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className={textClass}>Not serving</span>
      </span>
    );
  }

  if (routerUnreachable && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md font-medium",
          sizeClass,
          availabilityToneClasses("automatic"),
        )}
        title="The router is unreachable right now (20 s backoff). Arc routes to other accounts until it returns."
        data-router-unreachable={profileId}
      >
        <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className={textClass}>Router unreachable</span>
      </span>
    );
  }

  if (needsAddress && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))] font-medium text-destructive",
          sizeClass,
        )}
        title="This router was saved without its address, so nothing can reach it. Set its address to use it."
        data-needs-address={profileId}
      >
        <MapPinOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className={textClass}>Needs address</span>
      </span>
    );
  }

  if (signedOut && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))] font-medium text-destructive",
          sizeClass,
        )}
        title="This account's sign-in has expired and can no longer refresh itself. Sign in again to use it."
      >
        <UserX className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className={textClass}>Signed out</span>
      </span>
    );
  }

  if (cooldown && !providerSwitchedOff) {
    const modelScoped = isModelScopedCooldown(cooldown);
    return (
      <>
        {accountIssue ? (
          <span
            className={cn(
              "inline-flex max-w-full shrink-0 items-center gap-1 whitespace-nowrap rounded-md font-medium",
              sizeClass,
              availabilityToneClasses("intent"),
            )}
            title={`${accountIssue.title}. ${accountIssue.message}`}
          >
            <span className="truncate">{accountIssue.title}</span>
          </span>
        ) : null}
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md font-medium",
            sizeClass,
            availabilityToneClasses(modelScoped ? "automatic" : "intent"),
          )}
          data-cooldown-scope={modelScoped ? "model" : "account"}
          title={
            modelScoped
              ? modelScopedCooldownSentence(cooldown, nowMs)
              : `${accountCooldownDescription({ ...cooldown, profileId }, nowMs)} Routing is skipping this account.`
          }
        >
          <Snowflake className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className={textClass}>
            {modelScoped
              ? modelScopedCooldownLabel(cooldown)
              : isOneOffAllowanceUsedUp({ ...cooldown, profileId })
                ? ONE_OFF_ALLOWANCE_USED_UP
                : `Cooling ${formatRemaining(cooldown.until, nowMs)}`}
          </span>
        </span>
      </>
    );
  }

  if (stepOffered && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-[color-mix(in_srgb,hsl(var(--status-warn))_14%,hsl(var(--card)))] font-medium text-[hsl(var(--tone-warning-fg))]",
          sizeClass,
        )}
        title="Waiting for your OK: chat won't use this connection until you allow it."
        data-step-offered-chip={profileId}
      >
        <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className={textClass}>Finish setup</span>
      </span>
    );
  }

  if (accountIssue && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex max-w-full shrink-0 items-center gap-1 whitespace-nowrap rounded-md font-medium",
          sizeClass,
          availabilityToneClasses("intent"),
        )}
        title={`${accountIssue.title}. ${accountIssue.message}`}
      >
        <span className="truncate">{accountIssue.title}</span>
      </span>
    );
  }

  if (lastSignInFailed && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))] font-medium text-destructive",
          sizeClass,
        )}
        title={
          typeof lastSignInFailed === "string"
            ? lastSignInFailed
            : "The last sign-in attempt failed. Open this account for details."
        }
        data-sign-in-failed={profileId}
      >
        <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className={textClass}>Sign-in failed</span>
      </span>
    );
  }

  if (onlyWhenPicked && !providerSwitchedOff) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-border bg-muted/40 font-medium text-muted-foreground",
          sizeClass,
        )}
        title="Arc does not pick this account automatically. It still works when you pick it."
        data-only-when-picked={profileId}
      >
        <span className={textClass}>Only when picked</span>
      </span>
    );
  }

  return null;
}
