import { AlertCircle, Check, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  COARSE_TOUCH_REACH,
  HARNESS_PILL_BASE,
  HARNESS_STATUS_MUTED_CLASS,
} from "@/lib/harness-pill-classes";
import { cn } from "@/lib/utils";
import {
  signInIdentityKindOf,
  type SignInConfirmRefusal,
  type SignInUsageInfo,
} from "./sign-in-identity-helpers";

const SIGN_IN_WARNING_TAG_CLASS =
  "bg-[color-mix(in_srgb,hsl(var(--tone-warning))_14%,hsl(var(--card)))] text-[hsl(var(--tone-warning-fg))]";

/**
 * Quiet status tag for a machine sign-in whose signed-in account changed,
 * hasn't been checked yet, or is rechecking after a backup restore.
 * Built solely from existing pill classes and semantic colour tokens.
 */
export function SignInIdentityTag({
  usageSignIn,
  className,
}: {
  usageSignIn: Pick<SignInUsageInfo, "identityDrift" | "identityRecheckDue" | "identityCheck"> | undefined;
  className?: string;
}) {
  const kind = signInIdentityKindOf(usageSignIn);
  if (kind === "drift") {
    return (
      <span
        data-sign-in-identity-tag="drift"
        className={cn(HARNESS_PILL_BASE, SIGN_IN_WARNING_TAG_CLASS, className)}
      >
        <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
        Different account
      </span>
    );
  }
  if (kind === "rechecking") {
    return (
      <span
        data-sign-in-identity-tag="rechecking"
        className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_MUTED_CLASS, className)}
      >
        Rechecking
      </span>
    );
  }
  if (kind === "check") {
    return (
      <span
        data-sign-in-identity-tag="check"
        className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_MUTED_CLASS, className)}
      >
        Check this account
      </span>
    );
  }
  return null;
}

/**
 * Secondary row lines explaining the sign-in's account state in plain words.
 */
export function SignInIdentityDetails({
  usageSignIn,
  existingSignInLabel,
  className,
}: {
  usageSignIn: Pick<SignInUsageInfo, "identityDrift" | "identityRecheckDue" | "identityCheck"> | undefined;
  existingSignInLabel?: string | null;
  className?: string;
}) {
  const kind = signInIdentityKindOf(usageSignIn);
  if (kind === "drift" && usageSignIn?.identityDrift) {
    return (
      <div
        data-sign-in-identity-details="drift"
        data-sign-in-identity-conflict={existingSignInLabel ? "true" : undefined}
        className={cn("space-y-0.5 text-xs text-muted-foreground", className)}
      >
        <p>
          Set up as{" "}
          <span className="whitespace-nowrap font-medium text-foreground">
            {usageSignIn.identityDrift.expected}
          </span>
          {" · "}now signed in as{" "}
          <span className="whitespace-nowrap font-medium text-foreground">
            {usageSignIn.identityDrift.seen}
          </span>
        </p>
        {existingSignInLabel ? (
          <p>
            <span className="whitespace-nowrap font-medium text-foreground">
              {usageSignIn.identityDrift.seen}
            </span>{" "}
            is already <span className="font-medium text-foreground">{existingSignInLabel}</span>. Sign the
            expected account in again here.
          </p>
        ) : (
          <p>
            Arc won&apos;t start or resume chats on it until you confirm. Chats started on the old account
            won&apos;t resume after you confirm: they&apos;ll offer a new session instead.
          </p>
        )}
      </div>
    );
  }
  if (kind === "rechecking") {
    return (
      <p
        data-sign-in-identity-details="rechecking"
        className={cn("text-xs text-muted-foreground", className)}
      >
        Restored from a backup. Arc checks who&apos;s signed in before the next start.
      </p>
    );
  }
  if (kind === "check") {
    return (
      <p
        data-sign-in-identity-details="check"
        className={cn("text-xs text-muted-foreground", className)}
      >
        Arc hasn&apos;t checked which account this is yet.
      </p>
    );
  }
  return null;
}

/**
 * Inline refusal sentence shown when `harnesses.signIns.confirmIdentity` refuses,
 * with the existing Refresh button beside it when the code is `nothing_seen`.
 */
export function SignInConfirmError({
  signInId,
  refusal,
  compact = false,
  refreshing = false,
  onRefresh,
  className,
}: {
  signInId: string;
  refusal: SignInConfirmRefusal | undefined;
  compact?: boolean;
  refreshing?: boolean;
  onRefresh?: () => Promise<void> | void;
  className?: string;
}) {
  if (!refusal) return null;
  const showRefresh = refusal.code === "nothing_seen" && Boolean(onRefresh);
  return (
    <div
      role="alert"
      data-sign-in-confirm-error={signInId}
      className={cn("flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-destructive", className)}
    >
      <span className="flex min-w-0 flex-1 items-start gap-1.5">
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{refusal.message}</span>
      </span>
      {showRefresh ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={refreshing}
          onClick={() => void onRefresh?.()}
          data-sign-in-confirm-refresh={signInId}
          className={cn(
            COARSE_TOUCH_REACH,
            "shrink-0 gap-1 rounded-full px-2.5 text-xs font-medium text-foreground [corner-shape:round]",
            compact ? "h-7" : "h-8",
          )}
        >
          <RefreshCw
            className={cn(compact ? "h-3 w-3" : "h-3.5 w-3.5", "shrink-0", refreshing && "animate-spin")}
            aria-hidden="true"
          />
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Operator Confirm button shown only when the sign-in's account changed and the
 * seen account does not already belong to another sign-in for the same harness.
 * Matches the sibling row button's size, radius and touch target.
 */
export function SignInConfirmButton({
  signInId,
  usageSignIn,
  existingSignInLabel,
  displayName,
  busy = false,
  disabled = false,
  compact = false,
  onConfirm,
}: {
  signInId: string;
  usageSignIn: Pick<SignInUsageInfo, "identityDrift"> | undefined;
  existingSignInLabel?: string | null;
  displayName: string;
  busy?: boolean;
  disabled?: boolean;
  compact?: boolean;
  onConfirm?: () => Promise<void> | void;
}) {
  if (!usageSignIn?.identityDrift || existingSignInLabel || !onConfirm) return null;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={busy || disabled}
      onClick={() => void onConfirm()}
      aria-label={`Confirm ${usageSignIn.identityDrift.seen} for ${displayName}`}
      data-sign-in-confirm={signInId}
      className={cn(
        COARSE_TOUCH_REACH,
        "shrink-0 gap-1 rounded-full px-2.5 text-xs font-medium [corner-shape:round]",
        compact ? "h-7" : "h-8",
      )}
    >
      <Check className={cn(compact ? "h-3 w-3" : "h-3.5 w-3.5", "shrink-0")} aria-hidden="true" />
      {busy ? "Confirming…" : "Confirm"}
    </Button>
  );
}
