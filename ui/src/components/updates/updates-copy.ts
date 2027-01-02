/**
 * Formatting and customer-facing copy helpers for the Phase 1 update notice,
 * its three dialogs, and Admin › Installation › Runtime › Updates.
 *
 * Rules held here:
 * - Always "installation", never "instance".
 * - Real dates for model lists (e.g. "14 Dec 2026", "14 Dec → 24 Dec 2026"),
 *   never internal revision numbers.
 * - No long dashes ("—") in customer-facing text.
 * - Every sentence is true in the state it is shown in.
 */

import { EXACT_SEMVER_RE, type ModelsPreviewRetiredItem, type UpdatesStatusSnapshot } from "@/gateway/updatesApi";
import { humanTime } from "@/lib/human-time";

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MINUTE_MS = 60_000;
const RELEASE_NOTES_HOSTS = new Set(["github.com", "1p.dev", "updates.1p.dev"]);
const DEV_VERSION_RE = /-dev(?:[.-]|$)/i;

/** Strips a leading "v" so sentences like "Arc 4.1.1 is available." stay consistent. */
export function formatVersionPlain(version: string): string {
  return version.trim().replace(/^v/i, "");
}

/** Ensures a single leading "v" for tags and commands (e.g. "v4.1.1"). */
export function formatVersionTag(version: string): string {
  const plain = formatVersionPlain(version);
  return plain ? `v${plain}` : "";
}

/** True only when the runtime explicitly reports a Docker Compose installation (`installKind === "compose"`). */
export function usesComposeUpgradeCommand(status: Pick<UpdatesStatusSnapshot, "installKind">): boolean {
  return status.installKind === "compose";
}

/** The host upgrade command matching `deploy/install.sh` and `deploy/upgrade.sh` (Compose installs with exact semver only). */
export function formatUpgradeCommand(version: string): string | null {
  const plain = formatVersionPlain(version);
  if (!EXACT_SEMVER_RE.test(plain)) return null;
  return `cd ~/arc && ./upgrade.sh v${plain}`;
}

/** Allows only HTTPS release-notes links on trusted 1p hosts (or `github.com/1p-dev/...`) with no credentials or custom port. */
export function safeReleaseNotesUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password || parsed.port !== "") return null;
    const host = parsed.hostname.toLowerCase();
    if (!RELEASE_NOTES_HOSTS.has(host)) return null;
    if (host === "github.com" && !parsed.pathname.toLowerCase().startsWith("/1p-dev/")) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseIsoUtcParts(iso: string | null | undefined): { day: number; month: string; year: number } | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return {
    day: date.getUTCDate(),
    month: SHORT_MONTHS[date.getUTCMonth()],
    year: date.getUTCFullYear(),
  };
}

/** Formats an ISO date or timestamp as "14 Dec 2026" (UTC, so dates never shift a day across time zones). */
export function formatModelListDate(iso: string | null | undefined): string | null {
  const parts = parseIsoUtcParts(iso);
  if (!parts) return null;
  return `${parts.day} ${parts.month} ${parts.year}`;
}

/** Formats two model-list dates as "14 Dec → 24 Dec 2026" (or full dates when years differ). */
export function formatModelDateRange(
  currentIso: string | null | undefined,
  availableIso: string | null | undefined,
): string | null {
  const from = parseIsoUtcParts(currentIso);
  const to = parseIsoUtcParts(availableIso);
  if (from && to) {
    if (from.year === to.year) {
      return `${from.day} ${from.month} → ${to.day} ${to.month} ${to.year}`;
    }
    return `${from.day} ${from.month} ${from.year} → ${to.day} ${to.month} ${to.year}`;
  }
  if (to) return `${to.day} ${to.month} ${to.year}`;
  if (from) return `${from.day} ${from.month} ${from.year}`;
  return null;
}

/** Relative time for "Last checked ...": uses "1 minute ago" / "4 minutes ago" under an hour, then `humanTime`. */
export function formatLastChecked(iso: string | null | undefined, nowMs: number = Date.now()): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const diffMinutes = (nowMs - ms) / MINUTE_MS;
  if (diffMinutes < 1) return "just now";
  if (diffMinutes < 60) {
    const mins = Math.floor(diffMinutes);
    return mins === 1 ? "1 minute ago" : `${mins} minutes ago`;
  }
  return humanTime(ms, nowMs) || null;
}

/** Cleans a waiting model summary from `latest.json` so no long dash or double full stop is rendered. */
export function cleanSummaryFragment(summary: string | null | undefined): string | null {
  if (!summary) return null;
  const normalized = summary
    .replace(/\s*\u2014\s*/g, ": ")
    .replace(/\.+$/, "")
    .trim();
  return normalized.length > 0 ? normalized : null;
}

/** Inline card heading in Admin › Runtime › Updates when a new model list is waiting. */
export function pendingModelsCardTitle(publishedAt: string | null | undefined): string {
  const date = formatModelListDate(publishedAt);
  return date ? `Model list from ${date} is ready` : "New model list is ready";
}

/** Inline card body in Admin › Runtime › Updates (never claims "No provider files downloaded yet."). */
export function pendingModelsCardSummary(summary: string | null | undefined): string | null {
  const clean = cleanSummaryFragment(summary);
  return clean ? `${clean}.` : null;
}

/** True only when both Arc and models are checked, version comparison works, the last check succeeded, no check is running, and nothing is waiting. */
export function isKnownUpToDateForBoth(status: UpdatesStatusSnapshot): boolean {
  if (status.isHosted || status.needsChoice || status.checking) return false;
  const currentArc = status.currentArcVersion.trim();
  if (!currentArc || currentArc === "0.0.0" || DEV_VERSION_RE.test(currentArc)) {
    return false;
  }
  if (status.policy.arc === "off" || status.policy.models === "off" || status.policy.modelsLockedByEnv) {
    return false;
  }
  if (!status.lastCheckedAt || status.lastError !== null || status.lastErrorKind !== null) {
    return false;
  }
  return status.pendingArc === null && status.pendingModels === null;
}

/**
 * Structured description for the Admin › Runtime › Updates `SectionHeader`.
 * Hosted installations return `null` (no description under the section title).
 */
export type UpdatesSectionDescription =
  | { kind: "none" }
  | { kind: "plain"; text: string }
  | { kind: "feed"; includesModels: boolean; lastChecked: string | null };

export function describeUpdatesSection(
  status: UpdatesStatusSnapshot,
  nowMs: number = Date.now(),
): UpdatesSectionDescription {
  if (status.isHosted) {
    return { kind: "none" };
  }
  if (status.needsChoice) {
    return { kind: "plain", text: "Not chosen yet. New versions and notices wait until you choose." };
  }
  if (status.policy.arc === "off" && status.policy.models === "off") {
    return { kind: "plain", text: "Checks are off. Press Check now to check once." };
  }
  const lastChecked = formatLastChecked(status.lastCheckedAt, nowMs);
  if (isKnownUpToDateForBoth(status) && lastChecked) {
    const arcTag = formatVersionTag(status.currentArcVersion);
    const modelsDate = formatModelListDate(status.currentModelsDate);
    const parenthetical = modelsDate ? `Arc ${arcTag}, model list ${modelsDate}` : `Arc ${arcTag}`;
    return { kind: "plain", text: `Up to date (${parenthetical}) · Last checked ${lastChecked}.` };
  }
  const includesModels = status.policy.models !== "off" && !status.policy.modelsLockedByEnv;
  return { kind: "feed", includesModels, lastChecked };
}

/** Help line under "New versions of Arc" in Admin › Runtime › Updates. */
export function arcRowHelp(status: UpdatesStatusSnapshot): string {
  if (status.isHosted) {
    return "Managed by your hosting platform.";
  }
  const first = `Currently running ${formatVersionTag(status.currentArcVersion)}.`;
  if (status.needsChoice) {
    return first;
  }
  if (status.policy.arc === "off") {
    return `${first} No checks for new versions, and no notices from 1p.`;
  }
  if (usesComposeUpgradeCommand(status)) {
    return `${first} Checks for newer signed releases and notices from 1p, and shows the upgrade command.`;
  }
  return `${first} Checks for newer signed releases and notices from 1p.`;
}

/** Help line under "Model list" in Admin › Runtime › Updates (desktop full form). */
export function modelsRowHelp(status: UpdatesStatusSnapshot): string {
  const date = formatModelListDate(status.currentModelsDate);
  let first: string;
  if (date && status.currentModelsSource === "bundled") {
    first = `Using the ${date} model list (shipped with Arc).`;
  } else if (date) {
    first = `Using the ${date} model list.`;
  } else if (status.currentModelsSource === "bundled") {
    first = "Using the model list shipped with Arc.";
  } else {
    first = "Using the current model list.";
  }

  if (status.policy.modelsLockedByEnv) {
    return `${first} Turned off by PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off in this installation's environment.`;
  }
  if (status.policy.models === "auto") {
    return `${first} New lists are applied automatically, with no restart.`;
  }
  if (status.policy.models === "off") {
    return `${first} New lists aren't checked for.`;
  }
  return `${first} Applies live with no restart once approved.`;
}

/** Short phone subtitle for the Model list row on `< 640px` screens (screen reader hears `modelsRowHelp`). */
export function modelsRowPhoneSummary(status: UpdatesStatusSnapshot): string | null {
  if (status.policy.modelsLockedByEnv) return null;
  const date = formatModelListDate(status.currentModelsDate);
  if (!date) return null;
  const pendingDate = status.pendingModels ? parseIsoUtcParts(status.pendingModels.publishedAt) : null;
  if (pendingDate) {
    return `${date} list · ${pendingDate.day} ${pendingDate.month} update ready`;
  }
  return `${date} list`;
}

/** Body text for the offline warning notice (`lastErrorKind === "network"`). */
export function offlineNoticeBody(status: UpdatesStatusSnapshot): string {
  const arcTag = formatVersionTag(status.currentArcVersion);
  const modelsDate = formatModelListDate(status.currentModelsDate);
  const keeping = modelsDate
    ? `Keeping Arc ${arcTag} and the ${modelsDate} model list.`
    : `Keeping Arc ${arcTag} and your current model list.`;
  if (status.policy.pollingEnabled) {
    return `${keeping} The next scheduled check will try again automatically.`;
  }
  return keeping;
}

/**
 * Retired-model explanation in "Review model list updates" (true for both
 * pay-per-use and subscription accounts).
 */
export function retiredModelLine(item: Pick<ModelsPreviewRetiredItem, "successorName" | "costsMore">): string {
  if (!item.successorName) {
    return "Pinned chats stop on their next message and ask what to pick.";
  }
  const costNote = item.costsMore ? " (costs more, or uses up a plan faster)" : "";
  return `Pinned chats move to ${item.successorName} on the same account${costNote}. If that account doesn't have it, the chat stops and asks.`;
}
