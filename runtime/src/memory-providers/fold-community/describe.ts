/**
 * Fold Community's describe part: a project's own guide, read through the
 * server with the account's key, first found wins (Frank, 2026-11-20): the
 * repository's `engram/README.md`, then its `engram/memory.md`, then the root
 * `README.md`. Read only when the project's own description is empty.
 */

import { FoldClient } from "../../knowledge/fold-client.js";
import type { DescribePart } from "../types.js";

/** Where a Fold Community project's guide is, in the order they are tried. */
export const FOLD_COMMUNITY_GUIDE_FILES = ["engram/README.md", "engram/memory.md", "README.md"] as const;

export const foldCommunityDescribe: DescribePart = {
  async guide(account, spaceId) {
    return await account.key(async (credential) => {
      const client = new FoldClient(account.url, credential);
      for (const file of FOLD_COMMUNITY_GUIDE_FILES) {
        // A file the project does not hold answers 404, which is the next file's turn.
        const text = await client.readFile(spaceId, file).catch(() => null);
        if (text?.trim()) {
          return text;
        }
      }
      return null;
    });
  },
};
