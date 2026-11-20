/**
 * Fold: 1p's cloud service (Fold Spaces), whose memory spaces are fold spaces.
 * Its account bills per use through the platform, so it starts as "only when
 * you pick it" until the last step of adding it says yes (section 03). A fold
 * space keeps its storage and its sleep at Fold; Engram never runs on it.
 */

import { createFoldSpacesClient } from "../../knowledge/fold-spaces/client.js";
import { NO_FOLD_CLIENT } from "../fold-community/index.js";
import type { AddableProvider, SpaceProvider } from "../types.js";
import { createFoldSpacesBackend, foldSpaceSourceConfig } from "./backend.js";
import { foldCloudCopyIn } from "./copy-in.js";
import { FOLD_CLOUD_ID, FOLD_CLOUD_SOURCE_BACKEND, foldCloudDeclares } from "./declares.js";
import { foldCloudDescribe } from "./describe.js";
import { foldCloudMembers } from "./members.js";
import { foldCloudSpaces } from "./spaces.js";

export const foldCloudProvider: SpaceProvider & AddableProvider = {
  id: FOLD_CLOUD_ID,
  name: "Fold",
  description: "1p's cloud memory: fold spaces, kept in order by Fold's own sleep.",
  declares: foldCloudDeclares,
  added: {
    runs: "outside",
    bills: "pay_per_use",
    takesSaves: true,
    connect: "token",
    selfRun: false,
    keyHint: "Paste a personal access token with the fold area.",
    accountName: () => "Fold",
  },
  spaces: foldCloudSpaces,
  describe: foldCloudDescribe,
  members: foldCloudMembers,
  copyIn: foldCloudCopyIn,
  sourceBackend: FOLD_CLOUD_SOURCE_BACKEND,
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
