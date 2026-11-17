/**
 * Fold's spaces part: the spaces a token reaches, as `GET /v1/spaces` on the
 * query part lists them, each with the level held and who pays. Fold's own
 * levels are the neutral ones (`read`, `contribute`, `edit`, `admin`). A space
 * listed through the organisation's Owners (`via: owner`) is paid for by the
 * operator's own organisation; one held by a grant to the person or a team is
 * paid for by the organisation that owns it (fold-enterprise docs,
 * agents-and-mcp.md; Fold's sharing plan: "the space's owner pays").
 */

import { foldSpaceProbeError } from "../../knowledge/fold-sources/fold-space.js";
import { createFoldSpacesClient } from "../../knowledge/fold-spaces/client.js";
import type { FoldSpacesListedSpace } from "../../knowledge/fold-spaces/wire.js";
import { isSpaceLevel, type AccountSpace } from "../space-facts.js";
import type { SpacesPart } from "../types.js";

export function accountSpaceOf(space: FoldSpacesListedSpace): AccountSpace {
  return {
    id: space.id,
    title: space.title,
    summary: space.summary,
    access: space.access,
    ...(space.organization ? { owner: space.organization } : {}),
    ...(isSpaceLevel(space.access) ? { level: space.access } : {}),
    // Fold says how the level was given; when it does not, who pays is not guessed.
    ...(space.via ? { payer: space.via === "owner" ? ("you" as const) : ("other" as const) } : {}),
  };
}

export const foldCloudSpaces: SpacesPart = {
  noun: { one: "space", many: "spaces" },
  async list(account) {
    try {
      const spaces = await account.key((credential) =>
        createFoldSpacesClient({ queryUrl: account.url, token: async () => credential }).listSpaces(),
      );
      return spaces.map(accountSpaceOf);
    } catch (error) {
      throw foldSpaceProbeError(error);
    }
  },
};
