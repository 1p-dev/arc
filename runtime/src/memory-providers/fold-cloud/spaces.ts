/**
 * Fold's spaces part: the spaces a token reaches, as `GET /v1/spaces` on the
 * query part lists them, each with the level held and who pays. Fold's own
 * levels are the neutral ones (`read`, `contribute`, `edit`, `admin`).
 *
 * Who pays is said only when Fold says it for certain. A space listed through
 * the organisation's Owners (`via: owner`) is the operator's own
 * organisation's, which pays for it. A grant to the person or a team (`direct`,
 * `team`) does not say whose organisation the space is in: an Owner who made a
 * space also holds it by a direct grant. So who pays is left unsaid there, and
 * the space waits for the account's yes like any other. Saying "someone else
 * pays" needs Fold to list the caller's role in each space's organisation.
 */

import { createFoldSpacesClient } from "../../knowledge/fold-spaces/client.js";
import type { FoldSpacesListedSpace } from "../../knowledge/fold-spaces/wire.js";
import { isSpaceLevel, type AccountSpace } from "../space-facts.js";
import type { SpacesPart } from "../types.js";
import { foldListRefusal } from "./list-refusal.js";

export function accountSpaceOf(space: FoldSpacesListedSpace): AccountSpace {
  return {
    id: space.id,
    title: space.title,
    summary: space.summary,
    access: space.access,
    ...(space.organization ? { owner: space.organization } : {}),
    ...(isSpaceLevel(space.access) ? { level: space.access } : {}),
    // Only an Owner's listing says for certain who pays; nothing else is guessed.
    ...(space.via === "owner" ? { payer: "you" as const } : {}),
  };
}

export const foldCloudSpaces: SpacesPart = {
  noun: { one: "space", many: "spaces" },
  reportsHeld: true,
  namesRepositories: false,
  async list(account, options = {}) {
    // Only the listing's own failures are read as Fold's answer; the Vault's pass through as they are.
    const spaces = await account.key(async (credential) => {
      const started = Date.now();
      try {
        return await createFoldSpacesClient({ queryUrl: account.url, token: async () => credential }).listSpaces(
          options.deadlineMs === undefined ? undefined : { timeoutMs: options.deadlineMs },
        );
      } catch (error) {
        throw foldListRefusal(error, account.url, Date.now() - started);
      }
    });
    return spaces.map(accountSpaceOf);
  },
};
