/**
 * The ref every memory space is shown by (Frank, 2026-11-20: one ref for
 * every memory space, the new one in every output). The grammar is the
 * canon's (`canon/memory-space-ref.ts`); this module says which ref a space
 * in the registry has:
 *
 * - a fold space: `fold-space:<space id>`;
 * - a project on a Fold Community server: `fold-community://<host>[:<port>]/<project id>`,
 *   the server from the memory account's stored address;
 * - one of this instance's own spaces: `arc://<host>[:<port>]/<memory id>`,
 *   the host being the instance's public origin (`gateway/public-url.ts`),
 *   never an internal, private or loopback address. With no public origin the
 *   instance's spaces have no ref and are shown by their slug, as before.
 *
 * A ref says where and grants nothing; resolving one is `resolve-ref.ts`'s.
 */

import type { MemorySpaceRefLines } from "../canon/memory-space-ref-location.js";
import { memorySpaceRefServerOfUrl, type MemorySpaceRefServer } from "../canon/memory-space-ref-server.js";
import { formatMemorySpaceRef, type MemorySpaceRef } from "../canon/memory-space-ref.js";
import { resolvePublicOrigin } from "../gateway/public-url.js";
import { isBlockedHostnameOrIp } from "../infra/net/ssrf.js";
import { readStoredMemoryAccount } from "../memory-providers/accounts/store.js";
import { FOLD_CLOUD_ID } from "../memory-providers/fold-cloud/declares.js";
import { FOLD_COMMUNITY_ID } from "../memory-providers/fold-community/declares.js";
import type { MemorySpace } from "./registry.js";

/** What a ref needs that the registry row does not hold. Defaults read the instance's own. */
export type RefDeps = {
  /** The instance's public origin, or undefined when it has none. */
  publicOrigin: () => string | undefined;
  /** A memory account's stored address, by its id. */
  accountUrl: (accountId: string) => string | undefined;
};

export const DEFAULT_REF_DEPS: RefDeps = {
  publicOrigin: () => resolvePublicOrigin(),
  accountUrl: (accountId) => readStoredMemoryAccount(accountId)?.url,
};

/**
 * A server a ref may name: a public host. Loopback, link-local, private and
 * `.local`/`.internal` names are refused, since no other system can reach
 * them and a ref is for other systems.
 */
export function publicRefServer(url: string | undefined): MemorySpaceRefServer | null {
  if (!url) {
    return null;
  }
  const server = memorySpaceRefServerOfUrl(url);
  if (!server.ok || isBlockedHostnameOrIp(server.value.host)) {
    return null;
  }
  return server.value;
}

/** The server part of this instance's own refs, or null when it has no public origin. */
export function instanceRefServer(deps: RefDeps = DEFAULT_REF_DEPS): MemorySpaceRefServer | null {
  return publicRefServer(deps.publicOrigin());
}

/** A connected space's server: its account's stored address, as the account was added. */
function accountServer(accountId: string, deps: RefDeps): MemorySpaceRefServer | null {
  const url = deps.accountUrl(accountId);
  if (!url) {
    return null;
  }
  const server = memorySpaceRefServerOfUrl(url);
  return server.ok ? server.value : null;
}

/** The parts of a space's ref, or null when it has none here (no public origin, no account address). */
export function memorySpaceRefParts(
  space: Pick<MemorySpace, "kind" | "provider" | "spaceId"> & { account?: string },
  deps: RefDeps = DEFAULT_REF_DEPS,
): MemorySpaceRef | null {
  if (space.kind === "instance") {
    const server = instanceRefServer(deps);
    return server ? { scheme: "arc", server, spaceId: space.spaceId } : null;
  }
  if (space.provider === FOLD_CLOUD_ID) {
    return { scheme: "fold-space", spaceId: space.spaceId };
  }
  if (space.provider === FOLD_COMMUNITY_ID && space.account) {
    const server = accountServer(space.account, deps);
    return server ? { scheme: FOLD_COMMUNITY_ID, server, spaceId: space.spaceId } : null;
  }
  return null;
}

/** A space's ref, or a file inside it with `path` and optional lines; null when the space has no ref here. */
export function memorySpaceRef(
  space: Pick<MemorySpace, "kind" | "provider" | "spaceId"> & { account?: string },
  file?: { path: string; lines?: MemorySpaceRefLines },
  deps: RefDeps = DEFAULT_REF_DEPS,
): string | null {
  const parts = memorySpaceRefParts(space, deps);
  if (!parts) {
    return null;
  }
  // A path the grammar refuses (a name with a character a ref cannot carry)
  // has no file ref; the caller names the file by its path beside the space's.
  const formatted = formatMemorySpaceRef(file ? { ...parts, file } : parts);
  return formatted.ok ? formatted.value : null;
}

/** The ref a space an account lists would have once connected: by its provider, the account's address and its id. */
export function listedSpaceRef(provider: MemorySpace["provider"], accountUrl: string, spaceId: string): string | null {
  return memorySpaceRef(
    { kind: "connected", provider, spaceId: spaceId.toLowerCase(), account: "listing" },
    undefined,
    { ...DEFAULT_REF_DEPS, accountUrl: () => accountUrl },
  );
}
