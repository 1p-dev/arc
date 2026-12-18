import { useState } from "react";
import { Link } from "react-router-dom";
import { MODEL_ROW_DIVIDER, MODEL_ROW_HOVER_FILL } from "@/components/model-row-surface";
import { ProviderLogo } from "@/components/ProviderLogo";
import { PlanTag } from "@/components/provider-detail/PlanTag";
import { AccountRowName } from "@/components/settings/AccountRowName";
import { usageBarColor } from "@/components/UsageBar";
import {
  lookupSignInQuota,
  type MachineQuotaSnapshot,
  type MachineSignInRecord,
} from "@/gateway/harnessManager";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { cn } from "@/lib/utils";

function signInHomeOf(signIn: Pick<MachineSignInRecord, "home" | "storeId">): string | undefined {
  const direct = signIn.home?.trim();
  if (direct) return direct;
  return signIn.storeId.startsWith("home:") ? signIn.storeId.slice("home:".length).trim() || undefined : undefined;
}

function signInDefaultName(signIn: Pick<MachineSignInRecord, "machine" | "home" | "storeId">): string {
  const home = signInHomeOf(signIn);
  return home ? `~/${home}` : signIn.machine;
}

function signInPlaceContext(signIn: Pick<MachineSignInRecord, "home" | "storeId" | "storeKind">): string {
  const home = signInHomeOf(signIn);
  if (home) return `~/${home}`;
  if (signIn.storeKind === "isolated-file" || signIn.storeId === "file") return "Windows";
  return "default home";
}

function findUsageSnapshot(
  snapshots: readonly ProviderUsageSnapshot[],
  signIn: MachineSignInRecord,
): ProviderUsageSnapshot | undefined {
  if (signIn.profileId) {
    const byId = snapshots.find((snap) => snap.profileId === signIn.profileId);
    if (byId) return byId;
  }
  const home = signInHomeOf(signIn);
  return snapshots.find(
    (snap) =>
      snap.signIn?.nodeId === signIn.nodeId &&
      (snap.signIn.home?.trim() || undefined) === home,
  );
}

function geminiWeekUsedPercent(
  signIn: MachineSignInRecord,
  quotaByKey: Readonly<Record<string, MachineQuotaSnapshot>>,
  usage: ProviderUsageSnapshot | undefined,
): number | null {
  const quota = lookupSignInQuota(quotaByKey, signIn);
  if (quota?.status === "ok" && quota.groups.length > 0) {
    const gemini =
      quota.groups.find((group) => group.name.toLowerCase().includes("gemini")) ?? quota.groups[0];
    const weekly = gemini?.buckets.find(
      (bucket) => bucket.window.toLowerCase().includes("week") || bucket.id.toLowerCase().includes("weekly"),
    );
    if (weekly && Number.isFinite(weekly.usedPercent)) {
      return Math.max(0, Math.min(100, Math.round(weekly.usedPercent)));
    }
  }
  const windows = usage?.windows ?? [];
  const geminiWeek =
    windows.find((w) => /gemini/iu.test(w.label) && /week/iu.test(w.label)) ??
    windows.find((w) => /week/iu.test(w.label));
  if (geminiWeek && Number.isFinite(geminiWeek.usedPercent)) {
    return Math.max(0, Math.min(100, Math.round(geminiWeek.usedPercent)));
  }
  return null;
}

/**
 * Installation-wide "Harness sign-ins" section on Admin > Accounts & Pools,
 * placed below the pool's accounts and API keys and outside every account pool. Lists every machine-held
 * sign-in so operators can see and rename them with the same inline control
 * used on ordinary accounts.
 */
export function HarnessSignInsSection({
  signIns,
  quotaByKey,
  usageSnapshots,
  inRouter,
  onRename,
}: {
  signIns: readonly MachineSignInRecord[];
  quotaByKey: Readonly<Record<string, MachineQuotaSnapshot>>;
  usageSnapshots: readonly ProviderUsageSnapshot[];
  inRouter: boolean;
  onRename: (profileId: string, name: string) => Promise<void>;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);

  if (signIns.length === 0) return null;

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
        <span className="text-xs tabular-nums text-muted-foreground">{countSummary}</span>
      </div>

      <ul aria-label="Harness sign-ins" className="rounded-2xl bg-card shadow-surface">
        {signIns.map((signIn) => {
          const usage = findUsageSnapshot(usageSnapshots, signIn);
          const defaultName = signInDefaultName(signIn);
          const customName = signIn.customName?.trim() || undefined;
          const displayName = customName || defaultName;
          const placeContext = signInPlaceContext(signIn);
          const email = signIn.email?.trim() || usage?.signIn?.email?.trim() || undefined;
          const plan = signIn.plan?.trim() || usage?.plan?.trim() || undefined;
          const geminiUsed = geminiWeekUsedPercent(signIn, quotaByKey, usage);
          const providerLogoId = signIn.harness === "antigravity" ? "google-antigravity" : signIn.harness;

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
              <div className="flex items-center gap-3 px-3 py-2.5">
                <ProviderLogo
                  providerId={providerLogoId}
                  name="Antigravity"
                  className="size-9 shrink-0 rounded-lg border border-border"
                />

                <div className="min-w-0 flex-1">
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

                  <div className="mt-0.5 flex flex-col gap-0.5 text-xs text-muted-foreground sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-1.5 sm:gap-y-1">
                    <span className="truncate">
                      {signIn.machine} · {placeContext}
                    </span>
                    {email || plan ? (
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="hidden sm:inline" aria-hidden="true">
                          ·
                        </span>
                        {email ? <span className="truncate">{email}</span> : null}
                        <PlanTag plan={plan} />
                      </span>
                    ) : null}
                  </div>
                </div>

                {geminiUsed !== null ? (
                  <div className="flex shrink-0 items-center justify-end">
                    <span
                      data-harness-sign-in-meter-phone
                      className="inline-flex whitespace-nowrap text-xs tabular-nums text-muted-foreground sm:hidden"
                    >
                      Gemini {geminiUsed}% wk
                    </span>
                    <span
                      data-harness-sign-in-meter
                      className="hidden shrink-0 items-center justify-end gap-2 sm:inline-flex"
                      title={`Gemini · week: ${geminiUsed}% used`}
                    >
                      <span className="whitespace-nowrap text-xs text-muted-foreground">Gemini · week</span>
                      <span
                        className="h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-muted dark:bg-input"
                        role="meter"
                        aria-label={`Gemini week usage: ${geminiUsed}% used`}
                        aria-valuenow={geminiUsed}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <span
                          className={`block h-full rounded-full ${usageBarColor(geminiUsed)}`}
                          style={{ width: `${geminiUsed}%` }}
                        />
                      </span>
                      <span className="w-8 text-right text-xs tabular-nums text-muted-foreground">
                        {geminiUsed}%
                      </span>
                    </span>
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>

      <p className="text-xs text-muted-foreground" data-machine-sign-ins-link>
        These belong to their computer and don&apos;t go in pools. Sign in again or remove them in{" "}
        {inRouter ? (
          <Link
            to="/admin/harnesses?tab=machines"
            className="underline underline-offset-2 hover:text-foreground"
          >
            Admin › Harnesses › Machines
          </Link>
        ) : (
          <a
            href="/admin/harnesses?tab=machines"
            className="underline underline-offset-2 hover:text-foreground"
          >
            Admin › Harnesses › Machines
          </a>
        )}
        .
      </p>
    </section>
  );
}
