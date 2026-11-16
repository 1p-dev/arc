// The plain-language note that travels with every backup set (`info.txt` in
// the single file, `export-<id>-info.txt` beside the parts): what the files
// are, when they were made, what they hold and how to restore them, for
// someone who finds them in a folder months later. Never encrypted, so it
// holds nothing sensitive: counts by kind only, never a name, path, address,
// account or secret. English: the runtime has no way to render a file in the
// operator's own language.

import type { EntityType } from "./manifest.js";

/** What the note is written from: the finished set's manifest and the parts as written. */
export interface BackupInfoInput {
  /** When the backup was made. */
  createdAt: Date;
  /** The operator's IANA zone, or UTC. */
  timeZone: string;
  /** The Player One release that made it, e.g. `0.3.278`. */
  version: string;
  /** True for a backup of the whole instance, false for chosen items. */
  wholeInstance: boolean;
  /** Entities per kind. */
  counts: Partial<Record<EntityType, number>>;
  /**
   * Of those, the projects' home Workspaces that were not chosen and travel as
   * their record only, empty, because a project the restore creates needs its home.
   */
  emptyHomes?: number;
  /** Of those, per kind, the ones not chosen but carried because a chosen item uses them. */
  usedByChosen?: Partial<Record<EntityType, number>>;
  /** Projects the backup carries. */
  projects: number;
  includesSecrets: boolean;
  encrypted: boolean;
  partCount: number;
  /** Bytes of every part together. */
  totalBytes: number;
}

/**
 * Each kind's words, singular and plural, in the order the note lists them.
 * Kinds not here are not counted. Teams are not a kind: they travel only
 * inside a full backup's `instance` part, and a single project's export does
 * not carry them in this version.
 */
const KIND_WORDS: ReadonlyArray<[EntityType, string, string]> = [
  ["agent", "agent", "agents"],
  ["skill", "shared skill", "shared skills"],
  ["projectSkill", "project skill", "project skills"],
  ["workspace", "workspace", "workspaces"],
  ["memorySystem", "Memory Space", "Memory Spaces"],
  ["flow", "flow", "flows"],
  ["job", "job", "jobs"],
  ["flowProvider", "flow provider", "flow providers"],
  ["scheduledTask", "scheduled task", "scheduled tasks"],
  ["contactList", "contact list", "contact lists"],
  ["chat", "chat", "chats"],
  ["systemNote", "note on a built-in skill", "notes on built-in skills"],
];

function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;
}

/** A size in decimal units, as the Backups page writes every size. */
function size(bytes: number): string {
  if (bytes >= 1e9) {
    return `${(bytes / 1e9).toFixed(2)} GB`;
  }
  if (bytes >= 1e6) {
    return `${(bytes / 1e6).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1e3))} kB`;
}

function when(date: Date, timeZone: string): string {
  const format = (zone: string) =>
    new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: zone,
      timeZoneName: "short",
    }).format(date);
  try {
    return format(timeZone);
  } catch {
    return format("UTC");
  }
}

/** A release such as `0.3.278` or `0.3.278-rc.1`; anything else is shown as unknown. */
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,32})?$/;

/** The note itself, plain text with a line per fact. */
export function backupInfoText(input: BackupInfoInput): string {
  const holds = [
    ...(input.projects > 0 ? [count(input.projects, "project", "projects")] : []),
    ...KIND_WORDS.filter(([kind]) => (input.counts[kind] ?? 0) > 0).map(([kind, one, many]) =>
      count(input.counts[kind] ?? 0, one, many),
    ),
  ];
  const used = KIND_WORDS.filter(([kind]) => (input.usedByChosen?.[kind] ?? 0) > 0).map(([kind, one, many]) =>
    count(input.usedByChosen?.[kind] ?? 0, one, many),
  );
  const emptyHomes = input.emptyHomes ?? 0;
  const lines = [
    "A Player One backup",
    "",
    `Made: ${when(input.createdAt, input.timeZone)}`,
    `Player One version: ${VERSION_RE.test(input.version) ? input.version : "unknown"}`,
    `Covers: ${input.wholeInstance ? "the whole instance, with its settings" : "chosen items"}`,
    `Holds: ${holds.length > 0 ? holds.join(", ") : "nothing counted"}`,
    ...(!input.wholeInstance && emptyHomes > 0
      ? [
          `Of these, not chosen: ${count(emptyHomes, "project's home Workspace", "projects' home Workspaces")}, empty (a project the restore creates needs its home; its files travel only when it is chosen)`,
        ]
      : []),
    ...(!input.wholeInstance && used.length > 0
      ? [`Of these, not chosen but carried because the chosen items use them: ${used.join(", ")}`]
      : []),
    `Secrets: ${input.includesSecrets ? "included (passwords, API keys, connected accounts and sign-ins)" : "not included"}`,
    input.encrypted
      ? "Encryption: encrypted with a passphrase, using age (.age files). The passphrase is not stored anywhere, so without it this backup cannot be opened."
      : "Encryption: not encrypted. It still holds every chat, contact and file it covers, so keep it somewhere safe.",
    `Parts: ${count(input.partCount, "part", "parts")}, ${size(input.totalBytes)} in all`,
    "",
    "To restore: keep every part, the manifest and this file together. In Player One, open Backups, then Restore, and drop them all in, or drop the single file if you downloaded the backup as one.",
    "",
  ];
  return lines.join("\n");
}
