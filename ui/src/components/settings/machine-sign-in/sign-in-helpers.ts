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

export function geminiWeekUsedPercent(
  signIn: MachineSignInRecord,
  quotaByKey: Readonly<Record<string, MachineQuotaSnapshot>>,
  usage: ProviderUsageSnapshot | undefined,
): number | null {
  const quota = lookupSignInQuota(quotaByKey, signIn);
  if (quota?.status === "ok" && quota.groups.length > 0) {
    const gemini = quota.groups.find((group) => group.name.toLowerCase().includes("gemini")) ?? quota.groups[0];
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
