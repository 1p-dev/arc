import {
  lookupSignInQuota,
  type MachineListItem,
  type MachineQuotaGroup,
  type MachineQuotaSnapshot,
  type MachineSignInRecord,
  type MachinesViewData,
} from "@/gateway/harnessManager";
import { formatTimeUntil } from "@/lib/duration";

export type QuotaReasonCode = NonNullable<MachineQuotaSnapshot["reason"]>;

const QUOTA_REASON_LABELS: Record<QuotaReasonCode, string> = {
  unsupported_version: "needs agy 1.5.30+",
  not_installed: "agy not installed",
  offline: "machine offline",
  command_failed: "could not check",
  not_read_yet: "not checked yet",
};

export function quotaReasonLabel(reason: MachineQuotaSnapshot["reason"]): string {
  return reason ? (QUOTA_REASON_LABELS[reason] ?? reason) : "unavailable";
}

export function formatQuotaReset(resetAt: number | undefined, now: number): string | null {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= now) return null;
  const delta = formatTimeUntil(resetAt, now);
  return delta ? `in ${delta}` : null;
}

export function extractGroupBuckets(group: MachineQuotaGroup): {
  weekly?: { remainingPercent: number; resetAt?: number };
  fiveHour?: { remainingPercent: number; resetAt?: number };
} {
  let weekly: { remainingPercent: number; resetAt?: number } | undefined;
  let fiveHour: { remainingPercent: number; resetAt?: number } | undefined;
  for (const b of group.buckets) {
    const win = b.window.toLowerCase();
    const id = b.id.toLowerCase();
    if (!weekly && (win.includes("week") || id.includes("weekly"))) {
      weekly = { remainingPercent: b.remainingPercent, resetAt: b.resetAt };
    } else if (!fiveHour && (win.includes("5h") || win.includes("5-hour") || id.includes("5h"))) {
      fiveHour = { remainingPercent: b.remainingPercent, resetAt: b.resetAt };
    }
  }
  return { weekly, fiveHour };
}

export function shortQuotaGroupName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("gemini")) return "Gemini";
  if (lower.includes("claude") && lower.includes("gpt")) return "Claude & GPT";
  return name;
}

export function machineSupportsHarnesses(machine: MachineListItem): boolean {
  if (machine.kind === "damaged") return false;
  if (machine.kind === "local" || machine.kind === "sidekick") return true;
  if (machine.runsCommands === false) return false;
  return machine.setup.some((s) => s.kind === "harness" && s.installed);
}

export function machineOsLabel(machine: MachineListItem): string {
  if (machine.osLabel?.trim()) return machine.osLabel.trim();
  if (machine.kind === "local") return "This server";
  if (machine.platform?.trim()) return machine.platform.trim();
  if (machine.kind === "ssh") return "SSH server";
  return "Paired computer";
}

export function machineConnectionKind(
  machine: MachineListItem,
): "online" | "offline" | "ssh" | "damaged" {
  if (machine.kind === "damaged" || machine.connectionState === "damaged") return "damaged";
  if (machine.kind === "ssh" || machine.connectionState === "unprobed") return "ssh";
  if (machine.connectionState === "online" || machine.online) return "online";
  return "offline";
}

export function isDesktopSignInStore(signIn: Pick<MachineSignInRecord, "storeId" | "storeKind">): boolean {
  return signIn.storeId === "desktop" || signIn.storeKind === "desktop" || signIn.storeKind === "desktop-shared";
}

export function signInIsolationLabel(
  signIn: Pick<MachineSignInRecord, "isolated" | "storeId" | "storeKind" | "agentIds" | "label">,
): string {
  if (signIn.isolated) return "Isolated store";
  if (isDesktopSignInStore(signIn) && signIn.agentIds.length === 0) {
    return signIn.label?.trim() || "Desktop app (not used by coders)";
  }
  return "Shared with desktop app";
}

export function signInHasWarning(
  signIn: MachineSignInRecord,
  quota: MachineQuotaSnapshot | null,
): boolean {
  if (!signIn.isolated && signIn.agentIds.length > 0) return true;
  if (quota?.status === "ok" && quota.groups.some((g) => g.holdingStarts || g.minRemainingPercent <= 0)) {
    return true;
  }
  return false;
}

export function countMachineWarnings(data: MachinesViewData | null): number {
  if (!data || !data.machinesSupported) return 0;
  let count = 0;
  for (const m of data.machines) {
    if (m.kind === "damaged" || m.connectionState === "damaged") count += 1;
  }
  for (const s of data.signIns) {
    const quota = lookupSignInQuota(data.quotaByKey, s);
    if (signInHasWarning(s, quota)) count += 1;
  }
  return count;
}
