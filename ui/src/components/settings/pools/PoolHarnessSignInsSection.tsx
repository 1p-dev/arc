import { AlertTriangle, LogIn, Plus } from "lucide-react";
import { useState } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { MODEL_ROW_DIVIDER, MODEL_ROW_HOVER_FILL } from "@/components/model-row-surface";
import { PlanTag } from "@/components/provider-detail/PlanTag";
import { formatPoolPlanLabel } from "@/lib/accountPoolDisplay";
import { ProviderLogo } from "@/components/ProviderLogo";
import { SectionCount } from "@/components/SectionHeader";
import { AccountRowName } from "@/components/settings/AccountRowName";
import {
  canReauthMachineSignIn,
  findSignInUsageSnapshot,
  geminiWeekRemainingQuota,
  signInDefaultName,
  signInHomeOf,
  signInPlaceContext,
  signInQuotaMeterBarClass,
  signInQuotaTextClass,
} from "@/components/settings/machine-sign-in/sign-in-helpers";
import {
  SignInConfirmButton,
  SignInConfirmError,
  SignInIdentityDetails,
  SignInIdentityTag,
} from "@/components/settings/machine-sign-in/SignInIdentityState";
import {
  findExistingSignInForSeenEmail,
  signInIdentityKindOf,
  type SignInConfirmRefusal,
  type SignInIdentityActionTarget,
  type SignInUsageInfo,
} from "@/components/settings/machine-sign-in/sign-in-identity-helpers";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import type { AccountPool, PoolHarnessSignInRefView } from "@/gateway/accountPools";
import type { MachineQuotaSnapshot, MachineSignInRecord } from "@/gateway/harnessManager";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { availabilityToneClasses, UNAVAILABLE_CONFIG_ROW_CLASSES } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";

function harnessIdForRef(ref: PoolHarnessSignInRefView, record: MachineSignInRecord | undefined): string {
  if (record?.harness?.trim()) return record.harness.trim().toLowerCase();
  if (ref.provider === "google-antigravity") return "antigravity";
  return ref.provider.trim().toLowerCase();
}

function findMatchingMachineSignIn(
  allSignIns: readonly MachineSignInRecord[],
  ref: PoolHarnessSignInRefView,
): MachineSignInRecord | undefined {
  const byProfile = allSignIns.find((s) => s.profileId === ref.profileId);
  if (byProfile) return byProfile;
  return allSignIns.find((s) => s.nodeId === ref.nodeId && (signInHomeOf(s) ?? undefined) === (ref.home ?? undefined));
}

function signInStatusBadge(ref: PoolHarnessSignInRefView): {
  label: string;
  className: string;
  title: string;
} | null {
  if (ref.status === "unavailable") {
    return {
      label: "Unavailable",
      className: availabilityToneClasses("automatic"),
      title: "This sign-in is not currently found on its computer.",
    };
  }
  if (ref.status === "expired") {
    return {
      label: "Signed out",
      className: "bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))] text-destructive",
      title: "This sign-in has expired on its computer.",
    };
  }
  if (ref.status === "needs-verifying") {
    return {
      label: "Needs verifying",
      className: availabilityToneClasses("automatic"),
      title: "This sign-in needs verification on its computer before it can serve.",
    };
  }
  if (!ref.available) {
    return {
      label: "Turned off",
      className: availabilityToneClasses("intent"),
      title: "This sign-in is currently turned off.",
    };
  }
  return null;
}

/**
 * Per-pool "Harness sign-ins" section on Admin > Accounts & Pools (step 2).
 *
 * Reads membership strictly from `pool.harnessSignIns` (`pools.list`), never
 * inferred from agent usage. Offers Add sign-in (machine sign-ins not in this
 * pool), inline Rename, per-row Sign in again when eligible, and Remove from
 * pool (never "Sign out"). Keeps sign-ins whose harness is disallowed by
 * `allowedHarnessesPolicy` visibly listed and marked unavailable.
 */
export function PoolHarnessSignInsSection({
  pool,
  allSignIns,
  quotaByKey,
  usageSnapshots,
  busy = false,
  reauthingId = null,
  confirmingId = null,
  refreshingId = null,
  confirmErrors,
  onAddSignIn,
  onRemoveSignIn,
  onRenameSignIn,
  onSignInAgain,
  onConfirmIdentity,
  onRefreshSignIn,
}: {
  pool: AccountPool;
  allSignIns: readonly MachineSignInRecord[];
  quotaByKey: Readonly<Record<string, MachineQuotaSnapshot>>;
  usageSnapshots: readonly ProviderUsageSnapshot[];
  busy?: boolean;
  reauthingId?: string | null;
  confirmingId?: string | null;
  refreshingId?: string | null;
  confirmErrors?: Readonly<Record<string, SignInConfirmRefusal>>;
  onAddSignIn: (profileId: string) => Promise<void> | void;
  onRemoveSignIn: (profileId: string) => Promise<void> | void;
  onRenameSignIn: (profileId: string, name: string) => Promise<void>;
  onSignInAgain?: (signIn: MachineSignInRecord) => Promise<void> | void;
  onConfirmIdentity?: (signIn: SignInIdentityActionTarget, usageSignIn?: SignInUsageInfo) => Promise<void> | void;
  onRefreshSignIn?: (signIn: SignInIdentityActionTarget, usageSignIn?: SignInUsageInfo) => Promise<void> | void;
}) {
  const inRouter = useInRouterContext();
  const [addOpen, setAddOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  const members = pool.harnessSignIns ?? [];
  const memberIds = new Set(members.map((entry) => entry.profileId));
  const addable = allSignIns.filter(
    (signIn): signIn is MachineSignInRecord & { profileId: string } =>
      Boolean(signIn.profileId?.trim()) && !memberIds.has(signIn.profileId!),
  );

  const policy = pool.allowedHarnessesPolicy;
  const isHarnessDisallowed = (harnessId: string): boolean => {
    if (policy?.mode === "restricted") {
      return !policy.harnesses.includes(harnessId);
    }
    return false;
  };
  const policyInvalid = policy?.mode === "invalid";

  return (
    <section
      aria-labelledby="pool-harness-sign-ins-heading"
      className="space-y-2.5 border-t border-border pt-4"
      data-pool-harness-sign-ins={pool.id}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <h3 id="pool-harness-sign-ins-heading" className="text-sm font-semibold text-foreground">
            Harness sign-ins
          </h3>
          <span className="text-xs tabular-nums text-muted-foreground">
            <SectionCount value={members.length} label={members.length === 1 ? "sign-in" : "sign-ins"} />
          </span>
        </div>

        {addable.length > 0 ? (
          <ResponsivePopover
            open={addOpen}
            onOpenChange={setAddOpen}
            title={`Add sign-in to ${pool.name}`}
            popover={{
              align: "end",
              "data-pool-add-signin-popover": "",
              className:
                "flex w-80 flex-col p-1.5 max-h-[min(24rem,var(--radix-popover-content-available-height,calc(100dvh-24px)))]",
            }}
            sheetClassName="px-2 pb-4"
            trigger={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                aria-expanded={addOpen}
                data-pool-add-signin-trigger
                className="h-8 gap-1.5 rounded-full px-3 text-xs [corner-shape:round] [@media(pointer:coarse)]:min-h-11"
              >
                <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Add sign-in
              </Button>
            }
          >
            {(surface) => (
              <>
                {surface === "popover" ? (
                  <p className="shrink-0 px-2 py-1 text-[11px] font-medium text-muted-foreground">
                    Machine sign-ins not yet in {pool.name}
                  </p>
                ) : (
                  <p className="shrink-0 px-2 pb-1.5 text-xs text-muted-foreground">
                    Machine sign-ins not yet in {pool.name}
                  </p>
                )}
                <ul
                  className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain"
                  aria-label={`Machine sign-ins not in ${pool.name}`}
                >
                  {addable.map((signIn) => {
                    const displayName = signIn.customName?.trim() || signInDefaultName(signIn);
                    const place = signInPlaceContext(signIn);
                    const harnessName = acpHarnessDisplayName(signIn.harness);
                    const logoId = signIn.harness === "antigravity" ? "google-antigravity" : signIn.harness;
                    const disallowed = isHarnessDisallowed(signIn.harness);
                    return (
                      <li key={signIn.profileId}>
                        <button
                          type="button"
                          disabled={busy}
                          data-pool-add-signin-option={signIn.profileId}
                          onClick={() => {
                            setAddOpen(false);
                            void onAddSignIn(signIn.profileId);
                          }}
                          className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:bg-muted disabled:text-muted-foreground [@media(pointer:coarse)]:min-h-11"
                        >
                          <ProviderLogo
                            providerId={logoId}
                            name={harnessName}
                            className="h-6 w-6 shrink-0 rounded-md"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-sm font-medium text-foreground">{displayName}</span>
                              {disallowed ? (
                                <span
                                  className={cn(
                                    "inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-[10px] font-medium",
                                    availabilityToneClasses("intent"),
                                  )}
                                >
                                  Harness not allowed
                                </span>
                              ) : null}
                            </div>
                            <p className="truncate text-xs text-muted-foreground">
                              {harnessName} · {signIn.machine} · {place}
                              {signIn.email ? ` · ${signIn.email}` : ""}
                            </p>
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </ResponsivePopover>
        ) : null}
      </div>

      {pool.harnessSignInRefsError ? (
        <Notice tone="danger" accent role="alert" data-pool-signins-error>
          <AlertTriangle aria-hidden="true" />
          <NoticeTitle>Stored harness sign-ins could not be read</NoticeTitle>
          <NoticeText>{pool.harnessSignInRefsError}</NoticeText>
        </Notice>
      ) : null}

      {members.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-pool-signins-empty>
          No harness sign-ins are in {pool.name} yet.
        </p>
      ) : (
        <ul aria-label={`Harness sign-ins in ${pool.name}`} className="rounded-2xl bg-card shadow-surface">
          {members.map((ref) => {
            const record = findMatchingMachineSignIn(allSignIns, ref);
            const harnessId = harnessIdForRef(ref, record);
            const harnessName = acpHarnessDisplayName(harnessId);
            const computerName = record?.machine || ref.nodeId || "Unknown computer";
            const defaultName = record ? signInDefaultName(record) : ref.home ? `~/${ref.home}` : computerName;
            const customName = record?.customName?.trim() || undefined;
            const displayName = customName || defaultName;
            const homeLabel = record ? signInPlaceContext(record) : ref.home ? `~/${ref.home}` : "default home";
            const usage = record
              ? findSignInUsageSnapshot(usageSnapshots, record)
              : usageSnapshots.find((snap) => snap.profileId === ref.profileId);
            const email = record?.email?.trim() || usage?.signIn?.email?.trim() || undefined;
            const plan = formatPoolPlanLabel({ provider: harnessId }, record?.plan?.trim() || usage?.plan);
            const geminiWeek = record ? geminiWeekRemainingQuota(record, quotaByKey, usage) : null;
            const logoId = ref.provider || (harnessId === "antigravity" ? "google-antigravity" : harnessId);

            const disallowed = isHarnessDisallowed(harnessId);
            const statusBadge = signInStatusBadge(ref);
            const rowUnavailable = disallowed || policyInvalid || !ref.available;
            const showReauth = Boolean(onSignInAgain) && canReauthMachineSignIn(record);
            const isReauthing = Boolean(record) && (record!.reauthInProgress === true || reauthingId === record!.id);
            const canRename = Boolean(record || ref.status !== "unavailable");
            const usageSignIn = usage?.signIn;
            const identityKind = signInIdentityKindOf(usageSignIn);
            const existingSignInLabel = findExistingSignInForSeenEmail(usageSnapshots, usage);
            const showSubtitleEmail = Boolean(email) && identityKind !== "drift";
            const actionTarget: SignInIdentityActionTarget | undefined = record
              ? record
              : usageSignIn
                ? {
                    id: ref.profileId,
                    harness: usageSignIn.harness,
                    machine: usageSignIn.computerName,
                    home: usageSignIn.home ?? ref.home,
                    storeId: usageSignIn.home
                      ? `home:${usageSignIn.home}`
                      : ref.home
                        ? `home:${ref.home}`
                        : "default",
                  }
                : undefined;
            const rowActionId = actionTarget?.id ?? ref.profileId;
            const isConfirming = confirmingId === rowActionId;
            const isRefreshing = refreshingId === rowActionId;
            const confirmError = confirmErrors?.[rowActionId];

            return (
              <li
                key={ref.profileId}
                data-pool-signin-row={ref.profileId}
                data-pool-signin-unavailable={rowUnavailable ? "true" : undefined}
                className={cn(
                  "group relative transition-colors first:rounded-t-2xl last:rounded-b-2xl",
                  MODEL_ROW_DIVIDER,
                  MODEL_ROW_HOVER_FILL,
                  rowUnavailable && UNAVAILABLE_CONFIG_ROW_CLASSES,
                )}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
                  <ProviderLogo
                    providerId={logoId}
                    name={harnessName}
                    className="size-9 shrink-0 rounded-lg border border-border"
                  />

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <AccountRowName
                        name={displayName}
                        customName={customName}
                        defaultName={defaultName}
                        editing={editingId === ref.profileId}
                        onEditingChange={(open) => setEditingId(open ? ref.profileId : null)}
                        onRename={canRename ? (nextName) => onRenameSignIn(ref.profileId, nextName) : undefined}
                      />
                      <SignInIdentityTag usageSignIn={usageSignIn} />
                    </div>
                    <div className="mt-0.5 flex flex-col gap-0.5 text-xs text-muted-foreground">
                      <span className="truncate">
                        {harnessName} · {computerName} · {homeLabel}
                      </span>
                      {showSubtitleEmail || plan ? (
                        <span className="flex flex-wrap items-center gap-1.5">
                          {showSubtitleEmail ? <span className="truncate">{email}</span> : null}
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
                    data-pool-signin-actions
                    className="order-3 flex min-w-0 max-w-full basis-full flex-wrap items-center justify-start gap-1.5 sm:order-2 sm:ml-auto sm:basis-auto sm:justify-end"
                  >
                    {/* Availability tags come first (ui-design) */}
                    {disallowed ? (
                      <span
                        data-pool-signin-disallowed={ref.profileId}
                        className={cn(
                          "inline-flex h-6 shrink-0 items-center rounded-md px-2 text-xs font-medium",
                          availabilityToneClasses("intent"),
                        )}
                        title="This harness is switched off in Allowed harnesses below."
                      >
                        Harness not allowed
                      </span>
                    ) : policyInvalid ? (
                      <span
                        data-pool-signin-policy-invalid={ref.profileId}
                        className={cn(
                          "inline-flex h-6 shrink-0 items-center rounded-md px-2 text-xs font-medium",
                          availabilityToneClasses("automatic"),
                        )}
                        title="Allowed harnesses could not be read; repair or reset it below."
                      >
                        Unavailable
                      </span>
                    ) : null}

                    {statusBadge ? (
                      <span
                        data-pool-signin-status={ref.status}
                        className={cn(
                          "inline-flex h-6 shrink-0 items-center rounded-md px-2 text-xs font-medium",
                          statusBadge.className,
                        )}
                        title={statusBadge.title}
                      >
                        {statusBadge.label}
                      </span>
                    ) : null}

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

                    {actionTarget ? (
                      <SignInConfirmButton
                        signInId={rowActionId}
                        usageSignIn={usageSignIn}
                        existingSignInLabel={existingSignInLabel}
                        displayName={displayName}
                        busy={isConfirming}
                        disabled={isReauthing || isRefreshing || busy}
                        onConfirm={onConfirmIdentity ? () => onConfirmIdentity(actionTarget, usageSignIn) : undefined}
                      />
                    ) : null}

                    {showReauth && record ? (
                      <Button
                        type="button"
                        variant={record.signedIn && !existingSignInLabel ? "ghost" : "outline"}
                        size="sm"
                        disabled={isReauthing || busy}
                        onClick={() => void onSignInAgain?.(record)}
                        data-pool-signin-reauth={ref.profileId}
                        className={cn(
                          "h-8 shrink-0 gap-1 rounded-full px-2.5 text-xs font-medium [corner-shape:round] [@media(pointer:coarse)]:min-h-11",
                          record.signedIn && !existingSignInLabel && "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <LogIn className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        {isReauthing ? "Signing in…" : "Sign in again"}
                      </Button>
                    ) : null}

                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => void onRemoveSignIn(ref.profileId)}
                      aria-label={`Remove from pool: ${displayName}`}
                      data-pool-signin-remove={ref.profileId}
                      className="h-8 shrink-0 rounded-full px-2.5 text-xs font-medium text-muted-foreground [corner-shape:round] hover:bg-accent hover:text-foreground [@media(pointer:coarse)]:min-h-11"
                    >
                      Remove from pool
                    </Button>
                  </div>

                  {confirmError ? (
                    <SignInConfirmError
                      signInId={rowActionId}
                      refusal={confirmError}
                      refreshing={isRefreshing}
                      onRefresh={
                        onRefreshSignIn && actionTarget ? () => onRefreshSignIn(actionTarget, usageSignIn) : undefined
                      }
                      className="order-4 basis-full sm:pl-12"
                    />
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <p className="text-xs text-muted-foreground" data-pool-signin-truth-note>
        A sign-in stays on its computer; the pool only decides who may use it. All sign-ins on your computers are on{" "}
        {inRouter ? (
          <Link to="/admin/harnesses?tab=machines" className="underline underline-offset-2 hover:text-foreground">
            Harnesses › Machines
          </Link>
        ) : (
          <a href="/admin/harnesses?tab=machines" className="underline underline-offset-2 hover:text-foreground">
            Harnesses › Machines
          </a>
        )}
        .
      </p>
    </section>
  );
}
