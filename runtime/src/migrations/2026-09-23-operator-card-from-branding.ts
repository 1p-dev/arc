/**
 * Move the operator's name, role line and picture from Branding onto their
 * contact card, once (operator ruling, 2026-09-23).
 *
 * Until now "who the operator is" lived in `site-settings.json` beside the
 * site's own branding: `userName`, `userRole` and the `userAvatarDataUrl`
 * picture, edited on Admin > User. It now lives on the operator's card
 * (`flowdown/runtime/operator-card.ts`), the primary operator contact in the
 * main list, and every reader reads it there.
 *
 * WHY THIS RUNNER. It is the one mechanism that runs identically on every
 * install: in the runtime process at startup (`gateway/server.impl.ts`), so on
 * a container image (the Docker setup, the tenant image, the second test
 * instance's compose stack) and on bare metal (the host build and systemd)
 * alike, with its marker in `player_one_meta`. Nothing here is a deploy-script step.
 *
 * TWO HALVES. The picture goes through the contact picture pipeline's sniff
 * and re-encode (`a2a/profile/picture-encode.ts`), which is asynchronous, and a
 * migration's `run` is synchronous inside the runner's transaction. So
 * `prepare` (awaited by `preparePlayerOneMigrations()` just before the runner, and
 * only while there is no marker) reads the Branding file and re-encodes the
 * picture in memory; `run` makes every write: the card, the picture in the
 * shared store under the card's key, the name and the line, and one journal
 * line. `prepare` writes nothing, so `verify` answers honestly before `run`.
 *
 * IDEMPOTENT, INTERRUPTED OR NOT. Every write checks the card first: a card
 * that already has a picture keeps it (a picture the operator chose is never
 * replaced, and a pass after an interrupted one writes nothing new), and the
 * name and line are the same values written again. The contacts live in the
 * orchestration store, not in `1p.db`, so they are outside the runner's
 * transaction; that is why each write is safe to repeat.
 *
 * WHAT WINS. Branding's name, when it is not Branding's own default ("User"):
 * that is the name the operator saw in the sidebar and beside their messages,
 * so the card shows what they already see, even over the name an older
 * operator contact carried. The role line fills an empty description. A
 * default name leaves the card's placeholder.
 *
 * READ ONCE, THEN REMOVED. Branding itself no longer reads, writes, sends or
 * serves these fields (`platform/site-settings.ts`
 * `LEGACY_OPERATOR_SITE_SETTING_KEYS`); `readLegacyOperatorSiteSettings` is
 * the one reader left, and it is this migration's. A settings write carries
 * them through untouched until this has run, and the cleanup that follows it
 * (`2026-09-24-branding-operator-fields-cleanup.ts`, which waits for this
 * migration's marker) removes them and the old `/__branding__/user-avatar.png`.
 */

import { a2aSharedAvatarPath, writeA2aSharedAvatarSync } from "../a2a/profile/avatar-store.js";
import type { A2aSharedAvatarType } from "../a2a/profile/avatar-store.js";
import { encodeA2aSharedPicture } from "../a2a/profile/picture-encode.js";
import { decodeDataUrl } from "../branding/source.js";
import { resolvePlayerOneStateDir } from "../canon/paths.js";
import {
  contactAvatarKey,
  getPrimaryContact,
  MAIN_LIST_ID,
  readContactDescription,
  setOperatorContactAvatarRef,
  updateContact,
} from "../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../flowdown/runtime/operator-card.js";
import { DEFAULT_SITE_USER_NAME, readLegacyOperatorSiteSettings } from "../platform/site-settings.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const OPERATOR_CARD_FROM_BRANDING_ID = "2026-09-23-operator-card-from-branding";

/** What Branding said about the operator, read and re-encoded by `prepare`. */
export type OperatorCardFromBrandingPrepared = {
  /** Branding's name, or undefined for its default. */
  name?: string;
  /** Branding's role line as a description stores it, or undefined. */
  description?: string;
  /** Whether Branding held a picture at all. */
  hadPicture: boolean;
  /** That picture after the sniff and re-encode, or undefined when there is none or it was refused. */
  picture?: { bytes: Buffer; type: A2aSharedAvatarType };
};

function readPrepared(context: PlayerOneMigrationContext): OperatorCardFromBrandingPrepared | undefined {
  const value = context.prepared as OperatorCardFromBrandingPrepared | undefined;
  return value && typeof value === "object" && typeof value.hadPicture === "boolean" ? value : undefined;
}

export function createOperatorCardFromBrandingMigration(deps: { stateDir?: () => string } = {}): PlayerOneMigration {
  return {
    id: OPERATOR_CARD_FROM_BRANDING_ID,
    introducedIn: "0.3.257",
    kind: "boot-once",
    prepare: async ({ log }): Promise<OperatorCardFromBrandingPrepared> => {
      const settings = await readLegacyOperatorSiteSettings((deps.stateDir ?? resolvePlayerOneStateDir)());
      const name = settings.userName?.trim();
      const description = readContactDescription(settings.userRole);
      const prepared: OperatorCardFromBrandingPrepared = {
        ...(name && name !== DEFAULT_SITE_USER_NAME ? { name } : {}),
        ...(description ? { description } : {}),
        hadPicture: Boolean(settings.userAvatarDataUrl),
      };
      const bytes = decodeDataUrl(settings.userAvatarDataUrl);
      if (!bytes) {
        return prepared;
      }
      const encoded = await encodeA2aSharedPicture(bytes);
      if (!encoded.ok) {
        log.warn(
          `${OPERATOR_CARD_FROM_BRANDING_ID}: the Branding picture is not an image this store keeps (${encoded.reason})`,
        );
        return prepared;
      }
      return { ...prepared, picture: encoded.picture };
    },
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        // Rolled back and retried on the next boot, which prepares first.
        throw new Error("not prepared: the Branding file was not read on this boot");
      }
      const card = ensureOperatorCard();
      let picture = "none";
      if (prepared.hadPicture) {
        picture = card.avatarRef ? "kept the card's own" : prepared.picture ? "moved" : "refused";
      }
      if (prepared.picture && !card.avatarRef) {
        const key = contactAvatarKey(card.id);
        const stored = writeA2aSharedAvatarSync({ key, bytes: prepared.picture.bytes, type: prepared.picture.type });
        if (!stored) {
          throw new Error("the picture could not be stored");
        }
        setOperatorContactAvatarRef(card.id, a2aSharedAvatarPath(key, stored.modifiedMs));
      }
      const patch: { displayName?: string; description?: string } = {};
      if (prepared.name && card.displayName !== prepared.name) {
        patch.displayName = prepared.name;
      }
      if (prepared.description && !card.description) {
        patch.description = prepared.description;
      }
      if (patch.displayName !== undefined || patch.description !== undefined) {
        updateContact(card.id, patch);
      }
      // The one journal line this move leaves.
      context.log.info(
        `${OPERATOR_CARD_FROM_BRANDING_ID}: operator card ${card.handle} filled from Branding: ` +
          `name ${patch.displayName !== undefined ? "moved" : "unchanged"}, ` +
          `description ${patch.description !== undefined ? "moved" : "unchanged"}, ` +
          `picture ${picture}; Branding's copy goes with the cleanup that follows`,
      );
    },
    verify: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        return false;
      }
      if (!prepared.name && !prepared.description && !prepared.hadPicture) {
        // Nothing in Branding to move (a fresh install): the card itself is
        // `operator-card.ts`'s to create, not this migration's.
        return true;
      }
      const card = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
      if (!card) {
        return false;
      }
      if (prepared.name && card.displayName !== prepared.name) {
        return false;
      }
      if (prepared.description && !card.description) {
        return false;
      }
      // Branding's picture is on the card, or the card had its own. One the
      // pipeline refused leaves the card without, reported as incomplete once.
      return !prepared.hadPicture || Boolean(card.avatarRef);
    },
  };
}

export const migration: PlayerOneMigration = createOperatorCardFromBrandingMigration();
