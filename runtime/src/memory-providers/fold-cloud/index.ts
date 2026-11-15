/**
 * Fold: 1p's cloud service (Fold Spaces), whose memory spaces are fold spaces.
 * Its account bills per use through the platform, so it starts as "only when
 * you pick it" until the last step of adding it says yes (section 03). A fold
 * space keeps its storage and its sleep at Fold; Engram never runs on it.
 */

import { createFoldSpacesClient } from "../../knowledge/fold-spaces/client.js";
import { NO_FOLD_CLIENT } from "../fold-community/index.js";
import type { SpaceProvider } from "../types.js";
import { createFoldSpacesBackend, foldSpaceSourceConfig } from "./backend.js";

export const foldCloudProvider: SpaceProvider = {
  id: "fold-cloud",
  name: "Fold",
  description: "1p's cloud memory: fold spaces, kept in order by Fold's own sleep.",
  // Fold cannot yet bound a search by date (fold-spaces plan, section 01).
  declares: { serves: ["notes", "files"], hitOpens: "file-lines", dateFilter: false },
  added: { runs: "outside", bills: "pay_per_use", takesSaves: true, connect: "token" },
  sourceBackend: "fold-spaces",
  async open(space) {
    const config = foldSpaceSourceConfig(space.config);
    if (!config) {
      return { unavailable: NO_FOLD_CLIENT };
    }
    const client = createFoldSpacesClient({
      queryUrl: config.queryUrl,
      // The pasted token is read from the vault for each call and never kept
      // here, so revoking it in the vault takes effect on the next call.
      token: async () => {
        const { withFoldSourceCredential } = await import("../../knowledge/fold-source-credentials.js");
        return withFoldSourceCredential(space.id, config.credentialRef, undefined, (credential) => credential);
      },
    });
    return { backend: createFoldSpacesBackend(client, config.space) };
  },
};
