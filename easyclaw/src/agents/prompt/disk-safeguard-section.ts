/**
 * The low-disk safeguard's prompt sections: the mandatory directive and the
 * skill name it force-loads. Split out of builder-hook.ts (plugin-migration
 * chunk 22, the large-file ruling), bodies verbatim by line range.
 */
import type { DiskSafeguardStatus } from "../../infra/resource-disk.js";

export const DISK_SAFEGUARD_SKILL = "heal-diskspace";
const DISK_SAFEGUARD_DIRECTIVE_LINES = [
  "## Low-disk safeguard (mandatory)",
  "Stop ordinary work now and follow the force-loaded `heal-diskspace` skill.",
  "Do not diagnose, inspect, or delete anything until the operator explicitly chooses this chat or a new chat for recovery.",
  "Tell the operator that agent-owned work has stopped. Recommend a new dedicated recovery chat, but let them choose whether to diagnose there or continue here, then wait for their answer.",
];

function humanDiskBytes(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return gib >= 1
    ? `${gib.toFixed(gib >= 10 ? 0 : 1)} GiB`
    : `${Math.round(bytes / 1024 ** 2)} MiB`;
}

export function buildDiskSafeguardDirective(status: DiskSafeguardStatus): string {
  const facts = status.triggerMounts.map((mount) => {
    const freePercent =
      mount.totalBytes > 0
        ? `${((mount.freeBytes / mount.totalBytes) * 100).toFixed(2)}%`
        : "unknown";
    return (
      `${mount.label}: ${humanDiskBytes(mount.freeBytes)} free of ` +
      `${humanDiskBytes(mount.totalBytes)} (${freePercent} free)`
    );
  });
  const entryReading =
    facts.length > 0
      ? `Cached entry reading: ${facts.join("; ")}.`
      : "Cached entry reading: trigger-mount details unavailable.";
  return [...DISK_SAFEGUARD_DIRECTIVE_LINES, entryReading].join("\n\n");
}
