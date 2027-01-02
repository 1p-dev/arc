/**
 * Fold Community: the open-source, self-hosted Fold. Bundled with an instance,
 * where it keeps the instance's own Memory Spaces in order with Engram and
 * takes their saves, or a server the tenant runs, whose projects are searched
 * and read and take no saves (section 02's table).
 */

import { getClientForSource, type ContextSource } from "../../context-sources/service.js";
import { listInstanceFoldEndpoints } from "../../knowledge/fold-instance-endpoints.js";
import type { SaveSystem } from "../../memory-save/types.js";
import type { AddableProvider, SpaceProvider } from "../types.js";
import { createFoldBackend } from "./backend.js";
import { foldCommunityCopyOut } from "./copy-out.js";
import { FOLD_COMMUNITY_ID, FOLD_COMMUNITY_SOURCE_BACKEND, foldCommunityDeclares } from "./declares.js";
import { foldCommunityDescribe } from "./describe.js";
import { identifyFoldCommunityProject } from "./identify.js";
import { STANDARD_NOTE_PATH } from "./note-path.js";
import { foldCommunitySpaces } from "./spaces.js";

/** This instance's Memory Spaces, as a memory system in `save_memory`'s answer.
 *  A Space's own guide and guarded target are `save-how.ts`'s. */
export const INSTANCE_SAVE_SYSTEM: SaveSystem = {
  id: "instance",
  name: "this instance's Memory Spaces",
  outside: false,
  how: `Create a dated note with \`workspace_write_file({"memorySpace":"<slug>","path":"${STANDARD_NOTE_PATH}"})\`, giving the location's slug, and its own path where it lists one; Engram files it during sleep. Where a location says "Own writing rules", read them once in this chat first: \`save_memory({ target_slug: "<slug>" })\`, which gives a space's full guide (READ.md, WRITE.md, target).`,
};

/** Why a source can be neither searched nor read when no client can be built for it. */
export const NO_FOLD_CLIENT =
  "no Fold client could be built for this source -- its endpoint credential is missing or unreadable";

/**
 * The Fold project this source is searched against: the durable UUID when the
 * row carries one, else whatever legacy reference it has. Empty when the source
 * names none, which is one of the two ways a strand used to disappear.
 *
 * Exported because the answer names it when a source is queried and comes back
 * empty: "searched project <ref>, nothing matched" is one step from the
 * operator's own `POST /projects/<id>/search`, whereas "no results" is not.
 */
export function foldSourceProjectRef(source: ContextSource): string {
  const config = source.config as { slug?: string; projectId?: string };
  return source.foldProjectId ?? config.projectId ?? config.slug ?? "";
}

export const foldCommunityProvider: SpaceProvider & AddableProvider = {
  id: FOLD_COMMUNITY_ID,
  name: "Fold Community",
  description: "The open-source Fold: the one bundled with this instance, or a server you run.",
  declares: foldCommunityDeclares,
  own: {
    runs: "instance",
    bills: "included",
    takesSaves: true,
    id: "instance:fold-community",
    name: "Fold Community on this instance",
    // The instance has its own when it runs a Fold beside itself.
    present: () => listInstanceFoldEndpoints().some((endpoint) => endpoint.label === "local"),
  },
  added: {
    runs: "outside",
    bills: "free",
    takesSaves: false,
    connect: "address-and-key",
    selfRun: true,
    keyHint: "Give the server's API key.",
    accountName: (host) => `Fold Community at ${host}`,
  },
  // A project is named by its id or its slug, so a connect asks the server which project a name is.
  spaces: { ...foldCommunitySpaces, identify: identifyFoldCommunityProject },
  describe: foldCommunityDescribe,
  copyOut: foldCommunityCopyOut,
  // Rows written before Fold had a second backend carry none, and are Fold Community's.
  sourceBackend: FOLD_COMMUNITY_SOURCE_BACKEND,
  async open(space) {
    const client = await getClientForSource(space);
    if (!client) {
      return { unavailable: NO_FOLD_CLIENT };
    }
    // Durable UUID wins so a Fold-side rename cannot silently break recall.
    // Legacy discovered rows may still have only the slug.
    const projectRef = foldSourceProjectRef(space);
    if (!projectRef) {
      return { unavailable: "the source carries no Fold project id or slug to search" };
    }
    return { backend: createFoldBackend(client, projectRef) };
  },
  save: INSTANCE_SAVE_SYSTEM,
};
