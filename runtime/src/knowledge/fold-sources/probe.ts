/**
 * Opening a Fold source's space with the source's own credential, the way
 * search opens it later: a Fold Community project with its captured key, or
 * with the instance's own token for an endpoint this instance registers; a
 * fold space with its token. The Fold Sources service proves a plain source
 * through these before it is saved (`default-service.ts`), and a memory
 * provider proves its own index record the same way
 * (`memory-providers/accounts/index-record-write.ts`).
 *
 * No project is passed to the vault: the source's grant is what reads the
 * key, and a source used in several projects belongs to none of them.
 */

import type { VaultRef } from "../../vault/types.js";
import type { FoldProject } from "../fold-client.js";
import type { FoldSpacesSpace } from "../fold-spaces/wire.js";
import { foldSpaceProbeError, requireFoldSpaceCredential, type FoldSourceBackend } from "./fold-space.js";
import { FoldSourcesError } from "./types.js";

/** The Fold Community project behind a source, read with the source's credential. */
export async function probeFoldProject(input: {
  sourceId: string;
  endpointUrl: string;
  foldProjectId: string;
  credentialRef?: VaultRef;
  projectId?: string;
}): Promise<FoldProject> {
  const { withFoldSourceCredential } = await import("../fold-source-credentials.js");
  const { FoldClient } = await import("../fold-client.js");
  const { resolveFoldEndpointCredentialForUrl } = await import("../fold-endpoint-credentials.js");
  // A captured credential wins. Without one, an endpoint this instance
  // registers is opened with the instance's own token, which is what makes
  // a project on our own Fold addable with nothing to paste.
  return withFoldSourceCredential(input.sourceId, input.credentialRef, input.projectId, async (credential) =>
    new FoldClient(
      input.endpointUrl,
      credential || ((await resolveFoldEndpointCredentialForUrl(input.endpointUrl))?.token ?? ""),
    ).getProject(input.foldProjectId),
  );
}

/** A fold space's status, read with the source's own token. */
export async function probeFoldSpace(input: {
  sourceId: string;
  queryUrl: string;
  space: string;
  credentialRef: VaultRef;
  projectId?: string;
}): Promise<FoldSpacesSpace> {
  const { withFoldSourceCredential } = await import("../fold-source-credentials.js");
  const { createFoldSpacesClient } = await import("../fold-spaces/client.js");
  return withFoldSourceCredential(input.sourceId, input.credentialRef, input.projectId, (credential) =>
    createFoldSpacesClient({ queryUrl: input.queryUrl, token: async () => credential }).getSpace(input.space),
  );
}

/**
 * Opens the source's space on the service its backend names, which proves the
 * address, the id and the key together, and returns what the row keeps of it.
 * A refusal says what to check.
 */
export async function openFoldSourceSpace(input: {
  backend: FoldSourceBackend;
  sourceId: string;
  endpointUrl: string;
  foldProjectId: string;
  credentialRef?: VaultRef;
}): Promise<{ slug: string; provider?: string; rootPath?: string }> {
  if (input.backend === "fold-spaces") {
    let space: FoldSpacesSpace;
    try {
      space = await probeFoldSpace({
        sourceId: input.sourceId,
        queryUrl: input.endpointUrl,
        space: input.foldProjectId,
        credentialRef: requireFoldSpaceCredential(input.credentialRef),
      });
    } catch (error) {
      throw foldSpaceProbeError(error);
    }
    if (space.id !== input.foldProjectId) {
      throw new FoldSourcesError("fold_project_mismatch", "Fold returned a different space.");
    }
    // The space id is the slug, so an agent reads it as `fold:<space id>`.
    return { slug: space.id };
  }
  let project: FoldProject;
  try {
    project = await probeFoldProject(input);
  } catch {
    throw new FoldSourcesError(
      "fold_project_unavailable",
      "Arc could not open that Fold project. Check the address, the project id and the key.",
    );
  }
  if (project.id !== input.foldProjectId) {
    throw new FoldSourcesError("fold_project_mismatch", "Fold returned a different project ID.");
  }
  return { slug: project.slug, provider: project.provider, rootPath: project.root_path };
}
