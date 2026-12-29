// The backup refusal and blocker codes in plain words, for the Backups page
// and its reducer. Each table is exhaustive over its contract type, so a new
// code does not compile until it has words. Pure: the reducer imports it.

import { formatDecimalBytes } from "@/lib/bytes";
import {
  MAX_BACKUP_PASSPHRASE_LENGTH,
  MIN_BACKUP_PASSPHRASE_LENGTH,
  type CollisionResolution,
  type ExportEstimateProgress,
  type ExportFailureCode,
  type FreshCheckStore,
  type HeldItem,
  type MoveRefusal,
  type MoveRefusalDetail,
  type PassphraseRefusalCode,
  type PreviewBlockerCode,
  type PreviewItemProblemCode,
  type ReauthRefusalCode,
  type ReplacedBuiltIns,
  type RestoreAccessStore,
  type RestoreAccessStoreKind,
  type UnlockRefusalCode,
} from "./backupContracts";
import type { PlatformReauthError } from "@/lib/platform-reauth";

/** A failed backup's short reason in a list row; the full message is behind Details. */
export const EXPORT_FAILURE_WORDS: Record<ExportFailureCode, string> = {
  credentialShaped: "A file looked like it held a password or key. Back up with secrets, or remove the file.",
  interrupted: "Arc restarted before the backup finished. Start it again.",
  notDownloadedInTime: "The parts were not downloaded in time, so the backup stopped. Start it again and keep the page open.",
  failed: "The backup stopped before it finished. Start it again.",
};

/** The re-check's refusals, in plain words, whichever proof was sent. Exhaustive over the contract's codes. */
export const REAUTH_REFUSAL_WORDS: Record<ReauthRefusalCode, string> = {
  reauth_required: "Confirm it's you to do this.",
  reauth_failed: "That didn't confirm it's you. Check your password, or sign in again as yourself, then try again.",
  reauth_locked: "Too many failed attempts. Wait 15 minutes, then try again.",
  reauth_unavailable:
    "This needs an administrator, and this connection isn't signed in as one. Sign in to the web UI as an administrator, then try again.",
};

/** Why the sign-in window could not confirm it's you, in plain words. Exhaustive over the gateway's codes. */
export const PLATFORM_REAUTH_ERROR_WORDS: Record<PlatformReauthError, string> = {
  reauth_unsupported:
    "Player One's sign-in service can't confirm a fresh sign-in for this installation yet, so this can't go ahead here for now.",
  access_denied: "Player One didn't let that account into this installation.",
  login_required: "The sign-in didn't finish. Try again.",
  exchange_failed: "The sign-in didn't finish. Try again.",
  sign_in_failed: "The sign-in didn't finish. Try again.",
};

/** Why a backup passphrase was refused, in plain words. */
export const PASSPHRASE_REFUSAL_WORDS: Record<PassphraseRefusalCode, string> = {
  passphrase_required: "Choose a passphrase to encrypt this backup.",
  weak_passphrase: `That passphrase is too short. Use at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`,
  passphrase_too_long: `That passphrase is too long. Use at most ${MAX_BACKUP_PASSPHRASE_LENGTH} characters.`,
};

/** Why `backup.import.unlock` refused, in plain words. */
export const UNLOCK_REFUSAL_WORDS: Record<UnlockRefusalCode, string> = {
  invalid_request: "Arc couldn't check the passphrase. Start the restore again.",
  passphrase_required: "Enter the backup's passphrase.",
  wrong_passphrase: "That passphrase is wrong. Try again.",
  too_many_attempts: "Too many wrong passphrases for this backup. Wait 15 minutes, then try again.",
  not_encrypted: "This backup isn't encrypted, so it needs no passphrase.",
  no_part: "There's no part of this backup here yet to check the passphrase against. Add the parts first.",
  integrity: "A part of this backup is damaged, so the passphrase can't be checked. Download that part again.",
  unsupported: "This backup is encrypted in a way this version of Arc can't open. Update Arc, then try again.",
};

/** Why a move or pull cannot go ahead, in plain words. Exhaustive over the contract's refusals. */
export const MOVE_REFUSAL_WORDS: Record<MoveRefusal, string> = {
  invalid_code: "That isn't a working move code. Ask for a new code on the old instance.",
  expired: "That code has expired. Ask for a new code on the old instance.",
  revoked: "That code was revoked. Ask for a new code on the old instance.",
  already_claimed: "That code has already been used. Ask for a new code on the old instance.",
  own_code: "That code is from this instance. Paste it on the new instance instead.",
  unreachable: "Can't reach the old instance. Check it is running and online, then try again.",
  no_public_address: "The old instance has no public address, so it can't send a move. Download the backup there instead.",
  part_too_large: "Part of this backup is too large to move. Download the backup instead.",
  too_new: "This backup is from a newer version of Arc. Update this instance first.",
};

/** What stops a restore, in plain words. Exhaustive over the contract's blockers. */
export const PREVIEW_BLOCKER_WORDS: Record<PreviewBlockerCode, string> = {
  missing_parts: "Some parts of the backup are missing.",
  foreign_part: "A part comes from a different backup.",
  integrity: "A part is damaged. Download it again.",
  passphrase_required: "This backup is encrypted. Enter its passphrase.",
  wrong_passphrase: "That passphrase is wrong.",
  too_new: "This backup is from a newer version of Arc. Update this instance first.",
  too_old: "This backup is too old for this version of Arc.",
  not_fresh: "A full restore needs a new, empty instance.",
  wont_fit: "This backup won't fit on this instance.",
  check_failed: "Arc could not check that this instance can take this backup. Try again in a moment.",
};

/** Why an item of the backup is left out of the restore, in plain words. Exhaustive over the contract's codes. */
export const PREVIEW_ITEM_PROBLEM_WORDS: Record<PreviewItemProblemCode, string> = {
  missing_file: "its file isn't in the backup",
  checksum_mismatch: "its file was changed after the backup was made",
  too_large: "its file is larger than a restore can read",
  unsafe_path: "it points outside the backup",
};

/**
 * What importing a backup in the oldest format does. It has no plan to count,
 * so the review and the password check say this instead of zeros. `rules` are
 * the rule for items already here and every exception to it.
 */
export function wholeBackupImportWords(rules: readonly CollisionResolution[], missingSomething: boolean): string {
  const keeps = rules.includes("skip");
  const overwrites = rules.includes("overwrite");
  const words = !overwrites
    ? "What isn't here yet is added. Some items already here can still be overwritten."
    : !keeps
      ? "What isn't here yet is added, and items already here are overwritten."
      : "What isn't here yet is added. Items already here are kept or overwritten, as you chose for each. Some you keep can still be overwritten.";
  return missingSomething ? `${words} Items missing something they need are left out.` : words;
}

/** How the fresh check's findings are grouped for the operator. */
export type FreshFindingGroup = "work" | "accounts" | "added" | "history";

/** Each group's heading, in the order the page lists them. */
export const FRESH_FINDING_GROUP_WORDS: Record<FreshFindingGroup, string> = {
  work: "Your work",
  accounts: "Accounts and keys",
  added: "Things added to Arc",
  history: "Settings and history",
};

/** What the fresh check found in each store it reads, in the operator's words, and the group it is listed under. Exhaustive over the contract's stores. */
export const FRESH_STORE_WORDS: Record<FreshCheckStore, { one: string; many: string; group: FreshFindingGroup }> = {
  teams: { one: "team", many: "teams", group: "work" },
  channels: { one: "messaging channel account", many: "messaging channel accounts", group: "accounts" },
  providerAccounts: { one: "AI provider account", many: "AI provider accounts", group: "accounts" },
  providerConnections: { one: "provider you set up", many: "providers you set up", group: "accounts" },
  apiKeys: { one: "API key", many: "API keys", group: "accounts" },
  vaultItems: { one: "item in the vault", many: "items in the vault", group: "accounts" },
  a2aPairings: { one: "paired Arc instance", many: "paired Arc instances", group: "accounts" },
  webhookEndpoints: { one: "webhook", many: "webhooks", group: "added" },
  phoneLines: { one: "phone line", many: "phone lines", group: "added" },
  hostedSites: { one: "hosted site", many: "hosted sites", group: "added" },
  dynamicTools: { one: "tool an agent built", many: "tools agents built", group: "added" },
  installedHooks: { one: "installed hook", many: "installed hooks", group: "added" },
  installedPlugins: { one: "installed plugin", many: "installed plugins", group: "added" },
  teamChat: { one: "team chat thread", many: "team chat threads", group: "history" },
  modelRouting: { one: "model routing setting", many: "model routing settings", group: "history" },
};

/** Said above the built-in items a full restore replaces, before the operator confirms. */
export const REPLACED_BUILT_INS_WORDS =
  "A full restore puts the backup's versions of these in place of the ones this instance started with:";

/** Said below them: Engram is never written (ruled 2026-10-01). */
export const ENGRAM_KEPT_WORDS = "Engram stays as it is here.";

/** Each group of replaced built-in items: its heading, and the items it replaces in words. Exhaustive over the contract's groups, in the order the review lists them. */
export const REPLACED_BUILT_IN_WORDS: Record<keyof ReplacedBuiltIns, { heading: string; words: (names: string, count: number) => string }> = {
  agents: { heading: "Agents", words: (names, count) => `${names}, with ${count === 1 ? "its" : "their"} settings and files` },
  memorySpaces: { heading: "Memory", words: (names) => names },
  contactLists: { heading: "Contacts", words: (names, count) => `everyone in the ${names} ${count === 1 ? "list" : "lists"}` },
  workspaces: { heading: "Workspaces", words: (names, count) => `${names}, with ${count === 1 ? "its" : "their"} files` },
};

/** An account or pool set on one chat may not travel; the backup does not say which chats had one. The agent's card says the same (runtime `import-pool-lines.ts`). */
const CHAT_CHOICE_WORDS =
  "If a chat in this backup had an account or account pool of its own, that choice may not come with it. The chat then follows";
export const CHAT_CHOICE_IMPORT_WORDS = `${CHAT_CHOICE_WORDS} this Arc's account pool settings.`;
export const CHAT_CHOICE_RESTORE_WORDS = `${CHAT_CHOICE_WORDS} the account pool settings restored from the backup.`;

/** Said on the preview of a backup whose parts are not encrypted: nothing proves who made it. */
export const UNENCRYPTED_BACKUP_WORDS =
  "This backup is not encrypted, so it could have been changed. Only restore a backup you made.";

/** Said when a backup asks for writes a restore never makes (an `integrity` blocker on the instance part). */
export const UNRESTORABLE_BACKUP_WORDS =
  "This backup asks to change parts of Arc that a restore never touches, so it can't be restored whole. Only restore a backup you made.";

/** Said before Go live when it will restart Player One, and after, while it does. */
export const GO_LIVE_RESTART_WORDS =
  "Arc restarts once when you go live, so the restored plugins and hooks load. This page reconnects by itself.";

/** What a full restore brings that runs code or grants access, in plain words. Exhaustive over the contract's kinds. */
export const RESTORE_ACCESS_STORE_WORDS: Record<
  RestoreAccessStoreKind,
  { one: string; many: string; notRestored: string }
> = {
  plugins: { one: "plugin", many: "plugins", notRestored: "Not restored. Install them again afterwards." },
  hooks: { one: "hook", many: "hooks", notRestored: "Not restored. Set them up again afterwards." },
  hostedApps: { one: "hosted app", many: "hosted apps", notRestored: "Not restored. Host them again afterwards." },
  mcpServers: { one: "MCP server", many: "MCP servers", notRestored: "Not restored. Add them again afterwards." },
  execPermissionMode: {
    one: "command permission mode",
    many: "command permission modes",
    notRestored: "Not restored. Choose it again afterwards.",
  },
  apiKeys: { one: "API key", many: "API keys", notRestored: "They arrive revoked. Issue new keys afterwards." },
  a2aPairings: {
    one: "A2A pairing",
    many: "A2A pairings",
    notRestored: "They stay behind, because this instance has another address. Pair again afterwards.",
  },
  secretProviders: {
    one: "secret provider that runs a program",
    many: "secret providers that run a program",
    notRestored: "Not restored. Set them up again afterwards.",
  },
};

/** How a store arrives, in plain words. Exhaustive over the contract's arrivals. */
export const RESTORE_ARRIVAL_WORDS: Record<RestoreAccessStore["arrival"], string> = {
  paused: "Switched off until you press Go live.",
  live: "Switched on as soon as Arc restarts.",
  notRestored: "Not restored.",
};

/** One line of "This restore brings": the count and names, then how it arrives. */
export function describeRestoreAccessStore(store: RestoreAccessStore): { title: string; arrival: string } {
  const words = RESTORE_ACCESS_STORE_WORDS[store.kind];
  const names = store.examples.length > 0 ? `: ${store.examples.join(", ")}${store.count > store.examples.length ? ", …" : ""}` : "";
  const title =
    store.kind === "execPermissionMode"
      ? `Command permission mode${names}`
      : `${store.count.toLocaleString()} ${store.count === 1 ? words.one : words.many}${names}`;
  return { title, arrival: store.arrival === "notRestored" ? words.notRestored : RESTORE_ARRIVAL_WORDS[store.arrival] };
}

/** What a restore holds until Go live, in plain words. Exhaustive over the contract's kinds. */
export const HELD_ITEM_WORDS: Record<HeldItem["kind"], { one: string; many: string }> = {
  channelAccount: { one: "channel account", many: "channel accounts" },
  scheduledTask: { one: "scheduled task", many: "scheduled tasks" },
  flowTrigger: { one: "flow trigger", many: "flow triggers" },
  webhook: { one: "webhook", many: "webhooks" },
  phoneLine: { one: "phone line", many: "phone lines" },
  hooks: { one: "hook setting", many: "hook settings" },
  hostedApp: { one: "hosted app", many: "hosted apps" },
  installedCode: { one: "installed plugin or hook", many: "installed plugins and hooks" },
  secretProvider: { one: "secret provider that runs a program", many: "secret providers that run a program" },
  a2aGrant: { one: "A2A pairing", many: "A2A pairings" },
};

/** Longest archive-supplied name shown inline before it is cut with an ellipsis. */
export const BACKUP_NAME_LIMIT = 40;

/**
 * Cleans an archive-supplied name the same way the confirm card's `quoted()`
 * does: NFKC, control/format/bidi/separator chars replaced with spaces,
 * markdown/link syntax and quote characters stripped, URLs removed, whitespace
 * collapsed, and length capped at 40 code points.
 */
export function cleanBackupName(name: string): string {
  // Preserve a single trailing ellipsis across NFKC (which otherwise expands
  // `\u2026` to `...` and turns an already-capped 40-char name into `.…`).
  const trimmed = name.trimEnd();
  const trailingEllipsis = trimmed.endsWith("\u2026");
  const source = trailingEllipsis ? trimmed.slice(0, -1) : name;
  const plain = source
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[*_`[\]()<>#|~\\!"'\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F\u00AB\u00BB\u2039\u203A]/gu, "")
    // After markdown is gone, so "ht*tp://" cannot become a link once "*" is dropped.
    .replace(/https?:\/\/\S*|www\.\S*/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const points = [...plain];
  if (points.length > BACKUP_NAME_LIMIT) {
    return `${points.slice(0, BACKUP_NAME_LIMIT - 1).join("").trimEnd()}\u2026`;
  }
  if (trailingEllipsis && points.length > 0) {
    const stem =
      points.length >= BACKUP_NAME_LIMIT ? points.slice(0, BACKUP_NAME_LIMIT - 1).join("").trimEnd() : plain;
    return `${stem}\u2026`;
  }
  return plain;
}

/** Wraps a cleaned archive-supplied name in curly quotation marks (“ ”). */
export function quoteBackupName(name: string): string {
  return `\u201C${cleanBackupName(name) || "unnamed"}\u201D`;
}

function quoteHeldTarget(name: string | undefined, fallbackId: string): string {
  const fromName = name ? cleanBackupName(name) : "";
  return fromName ? `\u201C${fromName}\u201D` : quoteBackupName(fallbackId);
}

const GO_LIVE_QUOTED_ITEM =
  /^(scheduled task|flow|webhook|plugin|hook|A2A pairing|channel)\s+\u201C([^\u201D]*)\u201D:\s*(.*)$/;
const GO_LIVE_ITEM_PREFIX = /^(scheduled task|flow|webhook|plugin|hook|A2A pairing|channel)\s+/;
const GO_LIVE_OWN_GROUP_PREFIX = /^(channels|phone lines|hooks|hosted apps|tidying up|restart):\s*(.*)$/;

function cleanGoLiveReason(reason: string): string {
  return reason
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[*_`[\]()<>#|~\\]/gu, "")
    .replace(/https?:\/\/\S*|www\.\S*/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Ensures Go live failure strings keep backup item names and fallback ids cleaned and in “ ”. */
export function formatGoLiveFailure(entry: string): string {
  const normalized = entry.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  const alreadyQuoted = GO_LIVE_QUOTED_ITEM.exec(normalized);
  if (alreadyQuoted) {
    const [, kind, rawName, rawReason] = alreadyQuoted;
    const reason = cleanGoLiveReason(rawReason);
    return reason ? `${kind} ${quoteBackupName(rawName)}: ${reason}` : `${kind} ${quoteBackupName(rawName)}`;
  }
  const ownGroup = GO_LIVE_OWN_GROUP_PREFIX.exec(normalized);
  if (ownGroup) {
    const [, label, rawReason] = ownGroup;
    const reason = cleanGoLiveReason(rawReason);
    return reason ? `${label}: ${reason}` : label;
  }
  const itemPrefix = GO_LIVE_ITEM_PREFIX.exec(normalized);
  if (itemPrefix) {
    const kind = itemPrefix[1];
    const rest = normalized.slice(itemPrefix[0].length);
    const sep = rest.indexOf(": ");
    const colon = sep >= 0 ? sep : rest.indexOf(":");
    if (colon >= 0) {
      const rawName = rest.slice(0, colon);
      const rawReason = rest.slice(colon + 1);
      const reason = cleanGoLiveReason(rawReason);
      return reason ? `${kind} ${quoteBackupName(rawName)}: ${reason}` : `${kind} ${quoteBackupName(rawName)}`;
    }
    return `${kind} ${quoteBackupName(rest)}`;
  }
  return quoteBackupName(normalized);
}

/** The name of one held item, as the Done screen lists it. */
export function describeHeldItem(item: HeldItem): string {
  switch (item.kind) {
    case "channelAccount":
      return `${quoteBackupName(item.channel)} (${quoteBackupName(item.accountId)})`;
    case "scheduledTask":
    case "webhook":
    case "phoneLine":
    case "hostedApp":
      return quoteHeldTarget(item.name, item.id);
    case "flowTrigger":
      return quoteHeldTarget(item.name, item.flowId);
    case "hooks":
      return item.flags.map((flag) => (flag === "enabled" ? "incoming hooks" : "event hooks")).join(" and ");
    case "installedCode":
      return `${quoteBackupName(item.name)} (${item.store === "plugins" ? "plugin" : "hook"})`;
    case "secretProvider":
      return quoteBackupName(item.name);
    case "a2aGrant":
      return quoteBackupName(item.grantId);
  }
}

/** True when Go live will restart Player One: held plugins and hooks, event hooks and program-running secret providers take effect only at start. */
export function goLiveRestarts(items: readonly HeldItem[]): boolean {
  return items.some(
    (item) =>
      item.kind === "installedCode" ||
      item.kind === "secretProvider" ||
      (item.kind === "hooks" && item.flags.includes("internal.enabled")),
  );
}

/** A move refusal in words, naming the part when the refusal is about one. */
export function describeMoveRefusal(refusal: MoveRefusal, detail: MoveRefusalDetail | null = null): string {
  if (refusal === "part_too_large" && detail) {
    return `Part ${detail.partNumber} (${formatDecimalBytes(detail.bytes)}) is larger than a move can carry. Download the backup instead.`;
  }
  return MOVE_REFUSAL_WORDS[refusal];
}

export function wordsFor(table: Record<string, string>, code: string): string | null {
  return Object.prototype.hasOwnProperty.call(table, code) ? table[code] : null;
}

/** "Measuring… 120 of 3,400 items, 18,200 files so far." */
export function measuringWords(progress: ExportEstimateProgress): string {
  const number = new Intl.NumberFormat("en-GB");
  const items =
    progress.entitiesTotal > 0
      ? `${number.format(progress.entitiesDone)} of ${number.format(progress.entitiesTotal)} items`
      : "listing what to back up";
  const files = progress.files > 0 ? `, ${number.format(progress.files)} files so far` : "";
  return `Measuring… ${items}${files}.`;
}
