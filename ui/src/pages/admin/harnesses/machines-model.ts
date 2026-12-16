import {
  lookupSignInQuota,
  type MachineListItem,
  type MachineQuotaGroup,
  type MachineQuotaSnapshot,
  type MachineSignInRecord,
  type MachinesViewData,
} from "@/gateway/harnessManager";
import { formatTimeUntil } from "@/lib/duration";

export function quotaNotReportedText(reason: MachineQuotaSnapshot["reason"]): string {
  if (reason === "offline") return "Quota unavailable while offline.";
  return "Quota not reported by this computer yet.";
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

/**
 * Where a sign-in lives, as the Machines tab names it: the computer, with `(~/<home>)` after it for a sign-in home of
 * an agent's own (store `home:<name>`), so two sign-ins on one computer read apart.
 */
export function signInPlaceLabel(signIn: Pick<MachineSignInRecord, "machine" | "storeId">): string {
  const home = signIn.storeId.startsWith("home:") ? signIn.storeId.slice("home:".length) : "";
  return home ? `${signIn.machine} (~/${home})` : signIn.machine;
}

export function signInIsolationLabel(signIn: Pick<MachineSignInRecord, "label">): string {
  return signIn.label?.trim() || "Isolated store";
}

export function signInHasWarning(
  _signIn: MachineSignInRecord,
  quota: MachineQuotaSnapshot | null,
): boolean {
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
