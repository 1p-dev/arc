/**
 * The operator's view and edits of signed-request destinations: what the
 * `signedRequests.*` RPCs serve (`gateway/server-methods/signed-requests.ts`).
 *
 * A destination and the MCP server bound to it are written together, in one
 * config mutation, so the Meme setup is one form: the destination (origin,
 * paths, profile, label, enabled) and, optionally, the path of its MCP server.
 * The server is written as `mcp.servers.<destination id>` with
 * `auth: "instance-signature"`; a server of that name that is NOT bound to the
 * destination is never overwritten.
 *
 * Every write goes through `mutateConfigFile`, which validates against the
 * config schema, takes the config lock, writes atomically and refreshes the
 * running gateway, so a disabled destination stops the next request.
 */

import type { A2aIdentityResult } from "../a2a/identity.js";
import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import type { SignedRequestDestinationConfig } from "../config/types.signed-requests.js";
import { validateConfigObjectWithPlugins } from "../config/validation.js";
import { isConfigWriteConflictError } from "../config/write-transaction.js";
import {
  normalizeDestinationOrigin,
  requestPathAllowed,
  SIGNED_REQUEST_DESTINATION_ID_PATTERN,
} from "./destination-rules.js";
import { listSignedRequestDestinations } from "./destinations.js";
import { INSTANCE_SIGNATURE_MCP_AUTH, ownField, signatureBoundDestination } from "./mcp-auth.js";
import { SIGNED_REQUEST_PROFILE_IDS, type SignedRequestProfileId } from "./profiles.js";

export type SignedRequestDestinationView = SignedRequestDestinationConfig & {
  id: string;
  /** MCP servers bound to this destination, by name and URL. */
  mcpServers: Array<{ name: string; url: string }>;
};

export type SignedRequestsStatus = {
  /** What a service needs to link this instance: the raw public key, base64url, and its key id. Public. */
  instance: { keyId: string; publicKey: string } | { unavailable: true };
  destinations: SignedRequestDestinationView[];
  profiles: SignedRequestProfileId[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundServers(config: unknown, destinationId: string): Array<{ name: string; url: string }> {
  const servers = ownField(ownField(config, "mcp"), "servers");
  if (!isRecord(servers)) {
    return [];
  }
  return Object.entries(servers).flatMap(([name, server]) => {
    const url = ownField(server, "url");
    return signatureBoundDestination(server) === destinationId && typeof url === "string" ? [{ name, url }] : [];
  });
}

export function signedRequestsStatus(config: PlayerOneConfig, identity: A2aIdentityResult): SignedRequestsStatus {
  return {
    instance: identity.ok
      ? { keyId: identity.identity.keyId, publicKey: identity.identity.publicKey }
      : { unavailable: true },
    destinations: Object.entries(listSignedRequestDestinations(config))
      .map(([id, destination]) => ({ ...destination, id, mcpServers: boundServers(config, id) }))
      .toSorted((a, b) => a.id.localeCompare(b.id)),
    profiles: [...SIGNED_REQUEST_PROFILE_IDS],
  };
}

export type SignedRequestDestinationInput = {
  id: string;
  origin: string;
  pathPrefixes: string[];
  profile: string;
  label: string;
  enabled: boolean;
  /** The bound MCP server's path on the destination's origin; null or empty removes the binding. Absent leaves it. */
  mcpPath?: string | null;
};

export type SignedRequestsWriteResult = { ok: true; changed: boolean } | { ok: false; error: string };

/** Run one change under the config lock; a refusal decided inside is returned, not thrown. */
async function mutate(
  label: string,
  change: (config: Record<string, any>) => { error: string } | { changed: boolean },
): Promise<SignedRequestsWriteResult> {
  const decided: { error: string | null; changed: boolean } = { error: null, changed: false };
  try {
    await mutateConfigFile(
      (fresh) => {
        decided.error = null;
        const outcome = change(fresh);
        if ("error" in outcome) {
          decided.error = outcome.error;
          return SKIP_WRITE;
        }
        decided.changed = outcome.changed;
        if (!outcome.changed) {
          return SKIP_WRITE;
        }
        const validated = validateConfigObjectWithPlugins(fresh);
        if (!validated.ok) {
          const issue = validated.issues[0];
          decided.error = `The destination is not valid (${issue.path}: ${issue.message}).`;
          return SKIP_WRITE;
        }
        return true;
      },
      { label },
    );
  } catch (error) {
    if (!isConfigWriteConflictError(error)) {
      throw error;
    }
    return { ok: false, error: "Not changed: another process was writing the config at the same time. Try again." };
  }
  return decided.error ? { ok: false, error: decided.error } : { ok: true, changed: decided.changed };
}

function pruneEmpty(config: Record<string, any>): void {
  if (isRecord(config.signedRequests?.destinations) && Object.keys(config.signedRequests.destinations).length === 0) {
    delete config.signedRequests.destinations;
  }
  if (isRecord(config.signedRequests) && Object.keys(config.signedRequests).length === 0) {
    delete config.signedRequests;
  }
  if (isRecord(config.mcp?.servers) && Object.keys(config.mcp.servers).length === 0) {
    delete config.mcp.servers;
  }
  if (isRecord(config.mcp) && Object.keys(config.mcp).length === 0) {
    delete config.mcp;
  }
}

export async function setSignedRequestDestination(
  input: SignedRequestDestinationInput,
): Promise<SignedRequestsWriteResult> {
  if (!SIGNED_REQUEST_DESTINATION_ID_PATTERN.test(input.id)) {
    return { ok: false, error: "The id must be lowercase letters, digits and hyphens, such as meme-us." };
  }
  const origin = normalizeDestinationOrigin(input.origin);
  if (!origin) {
    return { ok: false, error: "The origin must be an https origin such as https://us.meme.1p.dev, with no path." };
  }
  if (!(SIGNED_REQUEST_PROFILE_IDS as readonly string[]).includes(input.profile)) {
    return { ok: false, error: `The profile must be one of ${SIGNED_REQUEST_PROFILE_IDS.join(", ")}.` };
  }
  const destination: SignedRequestDestinationConfig = {
    origin,
    pathPrefixes: [...input.pathPrefixes],
    profile: input.profile as SignedRequestProfileId,
    label: input.label.trim(),
    enabled: input.enabled,
  };
  const mcpPath = input.mcpPath === undefined ? undefined : (input.mcpPath ?? "").trim();
  if (mcpPath) {
    let url: URL;
    try {
      url = new URL(mcpPath, origin);
    } catch {
      return { ok: false, error: "The MCP path is not a valid path." };
    }
    if (!mcpPath.startsWith("/") || url.origin !== origin || url.search || url.hash) {
      return { ok: false, error: "The MCP path must be a path on the destination's origin, such as /owner/mcp." };
    }
    if (!requestPathAllowed(url.pathname, destination.pathPrefixes)) {
      return { ok: false, error: "The MCP path must be under one of the destination's paths." };
    }
  }
  return await mutate("signed-requests/set", (config) => {
    config.signedRequests ??= {};
    config.signedRequests.destinations ??= {};
    const before = JSON.stringify(config.signedRequests.destinations[input.id] ?? null);
    config.signedRequests.destinations[input.id] = destination;
    let changed = before !== JSON.stringify(destination);
    if (mcpPath !== undefined) {
      config.mcp ??= {};
      config.mcp.servers ??= {};
      const servers: Record<string, unknown> = config.mcp.servers;
      const existing = servers[input.id];
      const boundHere = signatureBoundDestination(existing) === input.id;
      if (existing !== undefined && !boundHere) {
        return { error: `An MCP server named ${input.id} already exists and is not bound to this destination.` };
      }
      for (const name of boundServers(config, input.id).map((server) => server.name)) {
        if (name !== input.id) {
          delete servers[name];
          changed = true;
        }
      }
      if (mcpPath) {
        const next = {
          url: new URL(mcpPath, origin).toString(),
          auth: INSTANCE_SIGNATURE_MCP_AUTH,
          destination: input.id,
        };
        changed ||= JSON.stringify(existing ?? null) !== JSON.stringify(next);
        servers[input.id] = next;
      } else if (existing !== undefined) {
        delete servers[input.id];
        changed = true;
      }
    }
    pruneEmpty(config);
    return { changed };
  });
}

/** Remove a destination and every MCP server bound to it. */
export async function removeSignedRequestDestination(id: string): Promise<SignedRequestsWriteResult> {
  return await mutate("signed-requests/remove", (config) => {
    const destinations = config.signedRequests?.destinations;
    let changed = false;
    if (isRecord(destinations) && Object.hasOwn(destinations, id)) {
      delete destinations[id];
      changed = true;
    }
    for (const { name } of boundServers(config, id)) {
      delete config.mcp.servers[name];
      changed = true;
    }
    pruneEmpty(config);
    return { changed };
  });
}
