import { lookupSignInQuota, type MachineQuotaSnapshot, type MachineSignInRecord } from "@/gateway/harnessManager";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";

export function signInHomeOf(signIn: Pick<MachineSignInRecord, "home" | "storeId">): string | undefined {
  const direct = signIn.home?.trim();
  if (direct) return direct;
  return signIn.storeId.startsWith("home:") ? signIn.storeId.slice("home:".length).trim() || undefined : undefined;
}

export function signInDefaultName(signIn: Pick<MachineSignInRecord, "machine" | "home" | "storeId">): string {
  const home = signInHomeOf(signIn);
  return home ? `~/${home}` : signIn.machine;
}

export function signInPlaceContext(signIn: Pick<MachineSignInRecord, "home" | "storeId" | "storeKind">): string {
  const home = signInHomeOf(signIn);
  if (home) return `~/${home}`;
  if (signIn.storeKind === "isolated-file" || signIn.storeId === "file") return "Windows";
  return "default home";
}

export function signInPlaceLabel(signIn: Pick<MachineSignInRecord, "machine" | "home" | "storeId">): string {
  const home = signInHomeOf(signIn);
  return home ? `${signIn.machine} (~/${home})` : signIn.machine;
}

/**
 * Same eligibility rules `MachinesTab` + `startHarnessMachineSignInReauth` enforce:
 * an existing store on an online paired computer with the harness installed, never the shared desktop store,
 * never when `reauthAllowed === false`, and never a `home:*` store on Windows (`isolated-file`) or with no agents.
 */
export function canReauthMachineSignIn(signIn: MachineSignInRecord | undefined): signIn is MachineSignInRecord {
  if (!signIn) return false;
  if (!signIn.harness?.trim() || !signIn.machine?.trim() || !signIn.storeId?.trim()) return false;
  if (signIn.reauthAllowed === false) return false;
  const storeId = signIn.storeId.trim().toLowerCase();
  if (storeId === "desktop" || signIn.storeKind === "desktop-shared") return false;
  if (signIn.probeStatus === "offline" || signIn.probeStatus === "not_installed") return false;
  if (storeId.startsWith("home:") || Boolean(signInHomeOf(signIn))) {
    if (signIn.storeKind === "isolated-file") return false;
    if (!Array.isArray(signIn.agentIds) || signIn.agentIds.length === 0) return false;
  }
  return true;
}

export function findSignInUsageSnapshot(
  snapshots: readonly ProviderUsageSnapshot[],
  signIn: Pick<MachineSignInRecord, "profileId" | "nodeId" | "home" | "storeId">,
): ProviderUsageSnapshot | undefined {
  if (signIn.profileId) {
    const byId = snapshots.find((snap) => snap.profileId === signIn.profileId);
    if (byId) return byId;
  }
  const home = signInHomeOf(signIn);
  return snapshots.find(
    (snap) => snap.signIn?.nodeId === signIn.nodeId && (snap.signIn.home?.trim() || undefined) === home,
  );
}

export type SignInUsageTone = "quiet" | "automatic" | "alert";

export type SignInWeekQuota = {
  remainingPercent: number;
  tone: SignInUsageTone;
  blocked: boolean;
  holdingStarts: boolean;
};

/**
 * Classifies one remaining-percent reading under the shared sign-in usage rule:
 * - alert (red): 0% left or blocked
 * - automatic (warning): <= 20% left, or holding starts
 * - quiet (normal): healthy (> 20% left, not blocked, not holding starts)
 */
export function signInRemainingTone(params: {
  remainingPercent: number;
  holdingStarts?: boolean;
  blocked?: boolean;
}): SignInUsageTone {
  const pct = Math.max(0, Math.min(100, Math.round(params.remainingPercent)));
  if (params.blocked || pct <= 0) return "alert";
  if (params.holdingStarts || pct <= 20) return "automatic";
  return "quiet";
}

export function signInQuotaMeterBarClass(tone: SignInUsageTone): string {
  if (tone === "alert") return "bg-destructive";
  if (tone === "automatic") return "bg-[hsl(var(--status-warn))]";
  return "bg-primary";
}

export function signInQuotaTextClass(tone: SignInUsageTone): string {
  if (tone === "alert") return "font-medium text-destructive";
  if (tone === "automatic") return "font-medium text-[hsl(var(--tone-warning-fg))]";
  return "text-muted-foreground";
}

export function geminiWeekRemainingQuota(
  signIn: MachineSignInRecord,
  quotaByKey: Readonly<Record<string, MachineQuotaSnapshot>>,
  usage: ProviderUsageSnapshot | undefined,
): SignInWeekQuota | null {
  const windows = usage?.windows ?? [];
  const usageWeek =
    windows.find((w) => /gemini/iu.test(w.label) && /week/iu.test(w.label)) ??
    windows.find((w) => /week/iu.test(w.label));
  const quota = lookupSignInQuota(quotaByKey, signIn);
  if (quota?.status === "ok" && quota.groups.length > 0) {
    const gemini = quota.groups.find((group) => group.name.toLowerCase().includes("gemini")) ?? quota.groups[0];
    const weekly = gemini?.buckets.find(
      (bucket) => bucket.window.toLowerCase().includes("week") || bucket.id.toLowerCase().includes("weekly"),
    );
    if (weekly) {
      const rawRemaining = Number.isFinite(weekly.remainingPercent)
        ? weekly.remainingPercent
        : Number.isFinite(weekly.usedPercent)
          ? 100 - weekly.usedPercent
          : NaN;
      if (Number.isFinite(rawRemaining)) {
        const remainingPercent = Math.max(0, Math.min(100, Math.round(rawRemaining)));
        const blocked = usageWeek?.blocked === true;
        const holdingStarts =
          gemini.holdingStarts === true &&
          (gemini.buckets.length <= 1 || remainingPercent <= Math.round(gemini.minRemainingPercent));
        return {
          remainingPercent,
          blocked,
          holdingStarts,
          tone: signInRemainingTone({ remainingPercent, holdingStarts, blocked }),
        };
      }
    }
  }
  if (usageWeek && Number.isFinite(usageWeek.usedPercent)) {
    const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - usageWeek.usedPercent)));
    const blocked = usageWeek.blocked === true;
    return {
      remainingPercent,
      blocked,
      holdingStarts: false,
      tone: signInRemainingTone({ remainingPercent, blocked }),
    };
  }
  return null;
}
