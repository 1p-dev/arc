/**
 * Fold's describe part: a fold space's own guide is its `OVERVIEW.md`, the
 * guidance file Fold keeps at the space's root and whose first sentence its
 * listing gives as the space's summary. Read only when the listing gave none.
 */

import { createFoldSpacesClient } from "../../knowledge/fold-spaces/client.js";
import type { DescribePart } from "../types.js";

/** Fold's overview guidance file, at the space's root. */
export const FOLD_SPACE_GUIDE_FILES = ["OVERVIEW.md"] as const;

/** A guide is read for its opening only, so a long one is not worth fetching. */
const GUIDE_MAX_BYTES = 64 * 1024;

export const foldCloudDescribe: DescribePart = {
  async guide(account, spaceId) {
    return await account.key(async (credential) => {
      const client = createFoldSpacesClient({ queryUrl: account.url, token: async () => credential });
      for (const file of FOLD_SPACE_GUIDE_FILES) {
        const text = await client.readFile(spaceId, file, GUIDE_MAX_BYTES).catch(() => null);
        if (text?.trim()) {
          return text;
        }
      }
      return null;
    });
  },
};
