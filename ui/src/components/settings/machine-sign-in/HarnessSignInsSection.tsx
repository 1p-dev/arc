import { useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, LogIn } from "lucide-react";
import { MODEL_ROW_DIVIDER, MODEL_ROW_HOVER_FILL } from "@/components/model-row-surface";
import { ProviderLogo } from "@/components/ProviderLogo";
import { PlanTag } from "@/components/provider-detail/PlanTag";
import { formatPoolPlanLabel } from "@/lib/accountPoolDisplay";
import { AccountRowName } from "@/components/settings/AccountRowName";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import type { MachineQuotaSnapshot, MachineSignInRecord } from "@/gateway/harnessManager";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { cn } from "@/lib/utils";
import {
  canReauthMachineSignIn,
  findSignInUsageSnapshot,
  geminiWeekRemainingQuota,
  signInDefaultName,
  signInPlaceContext,
  signInQuotaMeterBarClass,
  signInQuotaTextClass,
} from "./sign-in-helpers";
import {
  SignInConfirmButton,
  SignInConfirmError,
  SignInIdentityDetails,
  SignInIdentityTag,
} from "./SignInIdentityState";
import {
  findExistingSignInForSeenEmail,
  signInIdentityKindOf,
  type SignInConfirmRefusal,
  type SignInIdentityActionTarget,
  type SignInUsageInfo,
} from "./sign-in-identity-helpers";

/**
 * Installation-wide "Harness sign-ins" section on Admin > Accounts & Pools
 * for the Default-Pool-only view (placed below the account list per D-1218).
 * Lists every machine-held sign-in with inline Rename, per-row Sign in again
 * when eligible, and a link to Harnesses › Machines.
 */
export function HarnessSignInsSection({
  signIns,
  quotaByKey,
  usageSnapshots,
  inRouter,
  onRename,
  onSignInAgain,
  onConfirmIdentity,
  onRefreshSignIn,
  reauthingId,
  confirmingId,
  refreshingId,
  confirmErrors,
  refsError,
}: {
  signIns: readonly MachineSignInRecord[];
  quotaByKey: Readonly<Record<string, MachineQuotaSnapshot>>;
  usageSnapshots: readonly ProviderUsageSnapshot[];
  inRouter: boolean;
  onRename: (profileId: string, name: string) => Promise<void>;
  onSignInAgain?: (signIn: MachineSignInRecord) => Promise<void> | void;
  onConfirmIdentity?: (signIn: SignInIdentityActionTarget, usageSignIn?: SignInUsageInfo) => Promise<void> | void;
  onRefreshSignIn?: (signIn: SignInIdentityActionTarget, usageSignIn?: SignInUsageInfo) => Promise<void> | void;
  reauthingId?: string | null;
  confirmingId?: string | null;
  refreshingId?: string | null;
  confirmErrors?: Readonly<Record<string, SignInConfirmRefusal>>;
  refsError?: string;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);

  if (signIns.length === 0 && !refsError) return null;

  const computerCount = new Set(signIns.map((item) => item.machine)).size;
  const countSummary = `${signIns.length} ${signIns.length === 1 ? "sign-in" : "sign-ins"} on ${computerCount} ${
    computerCount === 1 ? "computer" : "computers"
  }`;

  return (
    <section
      aria-labelledby="accounts-harness-sign-ins-heading"
      className="space-y-2.5 pb-1"
      data-harness-sign-ins-section
    >
      <div className="flex items-baseline justify-between gap-2">
        <h3 id="accounts-harness-sign-ins-heading" className="text-sm font-semibold text-foreground">
          Harness sign-ins
        </h3>
        {signIns.length > 0 ? (
          <span className="text-xs tabular-nums text-muted-foreground">{countSummary}</span>
        ) : null}
      </div>

      {refsError ? (
        <Notice tone="danger" accent role="alert" data-pool-signins-error>
          <AlertTriangle aria-hidden="true" />
          <NoticeTitle>Stored harness sign-ins could not be read</NoticeTitle>
          <NoticeText>{refsError}</NoticeText>
        </Notice>
      ) : null}

      {signIns.length > 0 ? (
        <ul aria-label="Harness sign-ins" className="rounded-2xl bg-card shadow-surface">
          {signIns.map((signIn) => {
            const usage = findSignInUsageSnapshot(usageSnapshots, signIn);
            const defaultName = signInDefaultName(signIn);
            const customName = signIn.customName?.trim() || undefined;
            const displayName = customName || defaultName;
            const placeContext = signInPlaceContext(signIn);
            const email = signIn.email?.trim() || usage?.signIn?.email?.trim() || undefined;
            const plan = formatPoolPlanLabel({ provider: signIn.harness }, signIn.plan?.trim() || usage?.plan);
            const geminiWeek = geminiWeekRemainingQuota(signIn, quotaByKey, usage);
            const providerLogoId = signIn.harness === "antigravity" ? "google-antigravity" : signIn.harness;
            const showReauth = Boolean(onSignInAgain) && canReauthMachineSignIn(signIn);
            const isReauthing = signIn.reauthInProgress === true || reauthingId === signIn.id;
            const isConfirming = confirmingId === signIn.id;
            const isRefreshing = refreshingId === signIn.id;
            const confirmError = confirmErrors?.[signIn.id];
            const usageSignIn = usage?.signIn;
            const identityKind = signInIdentityKindOf(usageSignIn);
            const existingSignInLabel = findExistingSignInForSeenEmail(usageSnapshots, usage);
            const showSubtitleEmail = Boolean(email) && identityKind !== "drift";

            return (
              <li
                key={signIn.id}
                data-harness-sign-in-row={signIn.profileId ?? signIn.id}
                className={cn(
                  "group relative transition-colors first:rounded-t-2xl last:rounded-b-2xl",
                  MODEL_ROW_DIVIDER,
                  MODEL_ROW_HOVER_FILL,
                )}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
                  <ProviderLogo
                    providerId={providerLogoId}
                    name={acpHarnessDisplayName(signIn.harness)}
                    className="size-9 shrink-0 rounded-lg border border-border"
                  />

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <AccountRowName
                        name={displayName}
                        customName={customName}
                        defaultName={defaultName}
                        editing={editingId === signIn.id}
                        onEditingChange={(open) => setEditingId(open ? signIn.id : null)}
                        onRename={
                          signIn.profileId
                            ? (nextName) => onRename(signIn.profileId!, nextName)
                            : undefined
                        }
                      />
                      <SignInIdentityTag usageSignIn={usageSignIn} />
                    </div>

                    <div className="mt-0.5 flex flex-col gap-0.5 text-xs text-muted-foreground sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-1.5 sm:gap-y-1">
                      <span className="truncate">
                        {signIn.machine} · {placeContext}
                      </span>
                      {showSubtitleEmail || plan ? (
                        <span className="flex flex-wrap items-center gap-1.5">
                          {showSubtitleEmail ? (
                            <>
                              <span className="hidden sm:inline" aria-hidden="true">
                                ·
                              </span>
                              <span className="truncate">{email}</span>
                            </>
                          ) : null}
                          <PlanTag plan={plan} />
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {identityKind ? (
                    <SignInIdentityDetails
                      usageSignIn={usageSignIn}
                      existingSignInLabel={existingSignInLabel}
                      className="order-2 basis-full sm:order-3 sm:pl-12"
                    />
                  ) : null}

                  <div
                    data-harness-sign-in-actions
                    className="order-3 flex min-w-0 max-w-full basis-full flex-wrap items-center justify-start gap-1.5 sm:order-2 sm:ml-auto sm:basis-auto sm:justify-end"
                  >
                    {geminiWeek !== null ? (
                      <>
                        <span
                          data-harness-sign-in-meter-phone
                          data-quota-tone={geminiWeek.tone}
                          className="inline-flex items-center gap-1 whitespace-nowrap text-xs tabular-nums text-muted-foreground sm:hidden"
                        >
                          <span>Gemini · week ·</span>
                          <span className={signInQuotaTextClass(geminiWeek.tone)}>
                            {geminiWeek.remainingPercent}% left
                          </span>
                        </span>
                        <span
                          data-harness-sign-in-meter
                          data-quota-tone={geminiWeek.tone}
                          className="hidden shrink-0 items-center justify-end gap-2 sm:inline-flex"
                          title={`Gemini · week: ${geminiWeek.remainingPercent}% left`}
                        >
                          <span className="whitespace-nowrap text-xs text-muted-foreground">Gemini · week</span>
                          <span
                            className={cn(
                              "h-1.5 w-14 shrink-0 overflow-hidden rounded-full [corner-shape:round]",
                              geminiWeek.tone === "alert" && geminiWeek.remainingPercent === 0
                                ? "bg-destructive/20"
                                : "bg-muted dark:bg-input",
                            )}
                            role="meter"
                            aria-label={`Gemini week quota: ${geminiWeek.remainingPercent}% left`}
                            aria-valuenow={geminiWeek.remainingPercent}
                            aria-valuemin={0}
                            aria-valuemax={100}
                          >
                            <span
                              className={cn(
                                "block h-full rounded-full [corner-shape:round]",
                                signInQuotaMeterBarClass(geminiWeek.tone),
                              )}
                              style={{ width: `${geminiWeek.remainingPercent}%` }}
                            />
                          </span>
                          <span
                            className={cn(
                              "min-w-[3.75rem] whitespace-nowrap text-right text-xs tabular-nums",
                              signInQuotaTextClass(geminiWeek.tone),
                            )}
                          >
                            {geminiWeek.remainingPercent}% left
                          </span>
                        </span>
                      </>
                    ) : null}

                    <SignInConfirmButton
                      signInId={signIn.id}
                      usageSignIn={usageSignIn}
                      existingSignInLabel={existingSignInLabel}
                      displayName={displayName}
                      busy={isConfirming}
                      disabled={isReauthing || isRefreshing}
                      onConfirm={onConfirmIdentity ? () => onConfirmIdentity(signIn, usageSignIn) : undefined}
                    />

                    {showReauth ? (
                      <Button
                        type="button"
                        variant={signIn.signedIn && !existingSignInLabel ? "ghost" : "outline"}
                        size="sm"
                        disabled={isReauthing}
                        onClick={() => void onSignInAgain?.(signIn)}
                        data-harness-sign-in-reauth={signIn.id}
                        className={cn(
                          "h-8 shrink-0 gap-1 rounded-full px-2.5 text-xs font-medium [corner-shape:round] [@media(pointer:coarse)]:min-h-11",
                          signIn.signedIn && !existingSignInLabel && "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <LogIn className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        {isReauthing ? "Signing in…" : "Sign in again"}
                      </Button>
                    ) : null}
                  </div>

                  {confirmError ? (
                    <SignInConfirmError
                      signInId={signIn.id}
                      refusal={confirmError}
                      refreshing={isRefreshing}
                      onRefresh={onRefreshSignIn ? () => onRefreshSignIn(signIn, usageSignIn) : undefined}
                      className="order-4 basis-full sm:pl-12"
                    />
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      <p className="text-xs text-muted-foreground" data-machine-sign-ins-link>
        All sign-ins on your computers are managed in{" "}
        {inRouter ? (
          <Link
            to="/admin/harnesses?tab=machines"
            className="underline underline-offset-2 hover:text-foreground"
          >
            Harnesses › Machines
          </Link>
        ) : (
          <a
            href="/admin/harnesses?tab=machines"
            className="underline underline-offset-2 hover:text-foreground"
          >
            Harnesses › Machines
          </a>
        )}
        .
      </p>
    </section>
  );
}
