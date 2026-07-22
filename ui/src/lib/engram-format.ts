import type { EngramMemorySpaceSnapshot } from "@/gateway/engramCoordinatorApi";

export function formatEngramTime(value: number | string | null): string {
  if (value === null) return "Never";
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  if (!Number.isFinite(date.getTime())) return "Unknown";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

export function formatEngramRelative(value: number | string | null, now = Date.now()): string {
  if (value === null) return "Never";
  const timestamp = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(timestamp)) return "Unknown";
  const difference = timestamp - now;
  const absolute = Math.abs(difference);
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (absolute < 60_000) return formatter.format(Math.round(difference / 1_000), "second");
  if (absolute < 3_600_000) return formatter.format(Math.round(difference / 60_000), "minute");
  if (absolute < 86_400_000) return formatter.format(Math.round(difference / 3_600_000), "hour");
  return formatter.format(Math.round(difference / 86_400_000), "day");
}

export function formatEngramDuration(startedAt: number, finishedAt: number | null): string {
  const milliseconds = Math.max(0, (finishedAt ?? Date.now()) - startedAt);
  const seconds = Math.round(milliseconds / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  if (minutes < 60) return remaining === 0 ? `${minutes}m` : `${minutes}m ${remaining}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function formatEngramMemoryFaultGuidance(
  space: Pick<EngramMemorySpaceSnapshot, "sleepEnabled" | "faultScope" | "faultPermanence">,
): string {
  if (space.faultScope === "memory_space" && space.faultPermanence === "permanent") {
    return space.sleepEnabled
      ? "Sleep has been re-enabled since this target-local fault."
      : "Sleep was switched off automatically. Review the fault before re-enabling it.";
  }
  return space.sleepEnabled
    ? "Sleep remains enabled unless you switch it off."
    : "Sleep is switched off.";
}
