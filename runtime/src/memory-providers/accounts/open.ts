/**
 * Opening an account's server: the spaces its key or token can reach, which
 * is also how adding an account proves its address and key together. The key
 * stays in the vault and is read for each call through the account's own
 * grant, as a Fold source's is.
 */

import { foldSpaceProbeError } from "../../knowledge/fold-sources/fold-space.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import type { VaultRef } from "../../vault/types.js";
import type { AddedMemoryProviderId } from "./store.js";

/** One space an account can connect: a fold space, or a Fold Community project. */
export type AccountSpace = {
  /** The id the provider names it by: the space id, or the project's durable id. */
  id: string;
  title: string;
  summary: string;
  /** The level the account holds on it, where the provider says. */
  access?: string;
  /** Who owns it, where the provider says. */
  owner?: string;
};

export type AccountAddress = {
  provider: AddedMemoryProviderId;
  url: string;
  credentialRef?: VaultRef;
};

/** The vault principal an account reads its key through. */
export function accountCredentialPrincipal(accountId: string): string {
  return `memory-account:${accountId}`;
}

async function withAccountCredential<T>(
  accountId: string,
  credentialRef: VaultRef | undefined,
  use: (credential: string) => Promise<T>,
): Promise<T> {
  const { withFoldSourceCredential } = await import("../../knowledge/fold-source-credentials.js");
  return withFoldSourceCredential(accountCredentialPrincipal(accountId), credentialRef, undefined, use);
}

/** Every space the account's key can reach. A refusal says what the
 *  provider answered and what to do about it. */
export async function listAccountServerSpaces(accountId: string, address: AccountAddress): Promise<AccountSpace[]> {
  if (address.provider === "fold-cloud") {
    try {
      const { createFoldSpacesClient } = await import("../../knowledge/fold-spaces/client.js");
      const spaces = await withAccountCredential(accountId, address.credentialRef, (credential) =>
        createFoldSpacesClient({ queryUrl: address.url, token: async () => credential }).listSpaces(),
      );
      return spaces.map((space) => ({
        id: space.id,
        title: space.title,
        summary: space.summary,
        access: space.access,
        ...(space.organization ? { owner: space.organization } : {}),
      }));
    } catch (error) {
      throw foldSpaceProbeError(error);
    }
  }
  try {
    const { FoldClient } = await import("../../knowledge/fold-client.js");
    const { projects } = await withAccountCredential(accountId, address.credentialRef, (credential) =>
      new FoldClient(address.url, credential).listProjects(),
    );
    return projects.map((project) => ({
      id: project.id,
      title: project.name || project.slug,
      summary: project.description ?? "",
    }));
  } catch {
    throw new FoldSourcesError(
      "fold_server_unavailable",
      "Player One could not list the projects on that Fold Community server. Check its address and key.",
    );
  }
}
