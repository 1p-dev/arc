/**
 * Remove the operator's old Branding fields, once the move onto their card has
 * read them.
 *
 * `2026-09-23-operator-card-from-branding.ts` moved the operator's name, the
 * line under it and their picture from `site-settings.json` onto their contact
 * card and left the old fields where they were. Since then Branding neither
 * reads, writes, sends nor serves them (`platform/site-settings.ts`
 * `LEGACY_OPERATOR_SITE_SETTING_KEYS`, `branding/spec.ts`
 * `LEGACY_USER_AVATAR_FILE`), so what is left of them is dead weight in the
 * settings file, and a copy of the operator's face in the branding directory
 * that nothing points at. This removes both.
 *
 * FOURTEEN DAYS AFTER THE MOVE, NEVER SOONER ({a80}'s ruling, 2026-09-24). A
 * move that failed (and so retries on the next boot) must still find the
 * fields, and so must the build before the move if the operator rolls back to
 * it: it reads the operator's name from these fields and knows nothing of the
 * card. A release number cannot say how long ago the move ran on THIS install,
 * so the move's own marker says it: its `completedAt` must be at least
 * `BRANDING_OPERATOR_FIELDS_KEPT_DAYS` old. Until then the runner's `deferral`
 * step keeps this from running at all: nothing removed, no marker, one info
 * line, asked again on a later boot. The marker is read, never written, and it
 * is the move's, not this one's.
 *
 * WHAT IS REMOVED. `userName`, `userRole` and `userAvatarDataUrl` from the
 * settings file, and from the shared plugin state an older install saved its
 * branding into, each file replaced by rename with every other setting as it
 * was; and `user-avatar.png` from the branding directory. Every step is safe to
 * repeat: a key or a file already gone is nothing to do.
 *
 * NO REDIRECT FOR THE OLD ADDRESS. `/__branding__/user-avatar.png` is an
 * ordinary 404 now, never a redirect to the card's picture: that route is
 * public (the login screen reads its neighbours before sign-in), so a redirect
 * would publish the operator's face, and the unguessable path of the card's
 * picture, to anybody who asked. Nothing in this repository links the old
 * address since the sidebar moved to the card, and a stale tab falls back to
 * Gravatar and initials, as it did for an operator with no picture.
 *
 * NO LITERAL PATHS: the state directory comes from the canon resolver and the
 * files from the modules that own them.
 */

import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { brandingFile } from "../branding/paths.js";
import { LEGACY_USER_AVATAR_FILE } from "../branding/spec.js";
import { resolvePlayerOneStateDir } from "../canon/paths.js";
import { hasLegacyOperatorSiteSettingsSync, removeLegacyOperatorSiteSettingsSync } from "../platform/site-settings.js";
import { OPERATOR_CARD_FROM_BRANDING_ID } from "./2026-09-23-operator-card-from-branding.js";
import { playerOneMigrationMarkerKey } from "./marker-key.js";
import type { PlayerOneMigration } from "./types.js";

export const BRANDING_OPERATOR_FIELDS_CLEANUP_ID = "2026-09-24-branding-operator-fields-cleanup";

/** How long after the move onto the card Branding's copy is kept: the window a rollback is still likely in. */
export const BRANDING_OPERATOR_FIELDS_KEPT_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Why the cleanup must wait, or undefined when it may run: the move's marker
 * is there and was completed at least the kept days ago. A marker without a
 * readable `completedAt` waits for ever, which keeps the fields rather than
 * guessing.
 */
function whyNotYet(db: DatabaseSync, nowMs: number): string | undefined {
  const row = db
    .prepare("SELECT value FROM player_one_meta WHERE key = ?")
    .get(playerOneMigrationMarkerKey(OPERATOR_CARD_FROM_BRANDING_ID)) as { value?: unknown } | undefined;
  if (!row) {
    return `waits for ${OPERATOR_CARD_FROM_BRANDING_ID}, which has not run on this install yet and still has to read these fields`;
  }
  let completedAt: unknown;
  try {
    completedAt = (JSON.parse(String(row.value)) as { completedAt?: unknown }).completedAt;
  } catch {
    completedAt = undefined;
  }
  const completedMs = typeof completedAt === "string" ? Date.parse(completedAt) : Number.NaN;
  if (!Number.isFinite(completedMs)) {
    return `the marker of ${OPERATOR_CARD_FROM_BRANDING_ID} says no readable completedAt, so Branding's copy is kept`;
  }
  const keptUntilMs = completedMs + BRANDING_OPERATOR_FIELDS_KEPT_DAYS * DAY_MS;
  if (nowMs < keptUntilMs) {
    return (
      `keeps Branding's copy of the operator's name, line and picture until ${new Date(keptUntilMs).toISOString()}, ` +
      `${BRANDING_OPERATOR_FIELDS_KEPT_DAYS} days after ${OPERATOR_CARD_FROM_BRANDING_ID} ran, while a rollback to a build that reads them is still likely`
    );
  }
  return undefined;
}

export function createBrandingOperatorFieldsCleanupMigration(
  deps: { stateDir?: () => string; now?: () => number } = {},
): PlayerOneMigration {
  const stateDir = () => (deps.stateDir ?? resolvePlayerOneStateDir)();
  const now = () => (deps.now ?? Date.now)();
  const oldAvatarFile = () => brandingFile(stateDir(), LEGACY_USER_AVATAR_FILE);
  return {
    id: BRANDING_OPERATOR_FIELDS_CLEANUP_ID,
    introducedIn: "0.3.257",
    kind: "boot-once",
    deferral: ({ db }) => whyNotYet(db, now()),
    run: ({ db, log }) => {
      // The runner asked `deferral` first; this holds for a direct call too.
      const waiting = whyNotYet(db, now());
      if (waiting) {
        throw new Error(waiting);
      }
      const removed = removeLegacyOperatorSiteSettingsSync(stateDir());
      const avatar = oldAvatarFile();
      const hadAvatar = fs.existsSync(avatar);
      fs.rmSync(avatar, { force: true });
      // The one line this cleanup leaves.
      log.info(
        `${BRANDING_OPERATOR_FIELDS_CLEANUP_ID}: removed ${removed.length > 0 ? removed.join(", ") : "no settings"}` +
          `${hadAvatar ? ` and ${LEGACY_USER_AVATAR_FILE}` : ""}; the operator's name, line and picture are on their card`,
      );
    },
    verify: () => !hasLegacyOperatorSiteSettingsSync(stateDir()) && !fs.existsSync(oldAvatarFile()),
  };
}

export const migration: PlayerOneMigration = createBrandingOperatorFieldsCleanupMigration();
