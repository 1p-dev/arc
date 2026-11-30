/**
 * Move the operator's channel addresses and routing from `operator.json` onto
 * their primary contact card in `orchestration.db` once (D1, N-05).
 *
 * WHY. Operator channels now live as ordered `contact_channels` rows on the
 * primary operator contact card (`ensureOperatorCard()`), with routing stored
 * in `operator_channel_routing` (which N-06 reads to seed the `Current` mode).
 * After this migration runs, nothing reads `operator.json` for routing or
 * targets.
 *
 * ROLLBACK SAFETY. `operator.json` is strictly read-only here: it is never
 * written, moved, or deleted, so rolling back to an earlier build still routes
 * from `operator.json` as before.
 *
 * IDEMPOTENT. The underlying `migrateOperatorJsonToContactCard` checks
 * `operator_channel_routing` inside a `BEGIN IMMEDIATE` transaction and merges
 * into any existing `(contactId, channel, normalizedAddress)` row on the
 * operator card without duplicating or modifying unrelated rows.
 */

import {
  hasMigratedOperatorRouting,
  migrateOperatorJsonToContactCard,
  type OperatorChannelConfigPaths,
} from "../channels/operator/store.js";
import type { PlayerOneMigration } from "./types.js";

export const OPERATOR_CHANNELS_TO_CONTACT_CARD_ID = "2026-11-30-operator-channels-to-contact-card";

export function createOperatorChannelsToContactCardMigration(
  deps: { paths?: OperatorChannelConfigPaths } = {},
): PlayerOneMigration {
  return {
    id: OPERATOR_CHANNELS_TO_CONTACT_CARD_ID,
    introducedIn: "4.0.43",
    kind: "boot-once",
    run: ({ log }) => {
      const result = migrateOperatorJsonToContactCard(deps.paths);
      log.info(
        `evt=operator_channels_migrated contactId=${result.contactId} alreadyMigrated=${String(result.alreadyMigrated)} added=${result.addedChannels} updated=${result.updatedChannels} skippedCollisions=${result.skippedCollisions} routingTiers=${result.routingTiers}`,
      );
    },
    verify: () => hasMigratedOperatorRouting(),
  };
}

export const migration: PlayerOneMigration = createOperatorChannelsToContactCardMigration();
