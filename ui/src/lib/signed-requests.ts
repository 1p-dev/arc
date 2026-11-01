/**
 * Signed connections: the services this installation signs its requests to
 * with its own Ed25519 identity (runtime `signed-requests/`, served by
 * `gateway/server-methods/signed-requests.ts`).
 *
 * `status` is a read. `destination.set` and `destination.remove` are the
 * operator's alone: the runtime answers them only from a person's own page,
 * so they are called from a click on the MCP page and from nowhere else.
 * Every call answers the same status, which the page renders as it is.
 *
 * The id, origin and path rules are the runtime's; the page sends what was
 * typed and shows the runtime's refusal, rather than keeping a second copy.
 */

/** The method names, pinned against the runtime's own copy by the page's test. */
export const SIGNED_REQUESTS_METHODS = {
  status: "signedRequests.status",
  set: "signedRequests.destination.set",
  remove: "signedRequests.destination.remove",
} as const;

/** This installation's public identity, or that it could not be read. Public: it is what a service is given. */
export type SignedRequestsInstance = { keyId: string; publicKey: string } | { unavailable: true };

export type SignedRequestDestination = {
  id: string;
  label: string;
  origin: string;
  pathPrefixes: string[];
  profile: string;
  enabled: boolean;
  /** The MCP servers bound to this destination, every request to which is signed. */
  mcpServers: Array<{ name: string; url: string }>;
};

export type SignedRequestsStatus = {
  instance: SignedRequestsInstance;
  destinations: SignedRequestDestination[];
  profiles: string[];
};

/** What `destination.set` takes. `mcpPath` null removes the bound server; absent leaves it as it is. */
export type SignedRequestDestinationInput = {
  id: string;
  label: string;
  origin: string;
  pathPrefixes: string[];
  profile: string;
  enabled: boolean;
  mcpPath?: string | null;
};

/** Meme's creator API, filled in by the add dialog's Meme button. */
export const MEME_DESTINATION_PRESET = {
  id: "meme",
  label: "Meme",
  origin: "https://us.meme.1p.dev",
  pathPrefixes: ["/owner/", "/v1/"],
  profile: "meme-owner-v1",
  enabled: true,
  mcpPath: "/owner/mcp",
} as const satisfies SignedRequestDestinationInput;

export type SignedRequestsGateway = {
  request: (method: string, params: Record<string, unknown>) => Promise<{ ok: boolean; payload?: unknown; error?: unknown }>;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function readDestination(value: unknown): SignedRequestDestination | null {
  const row = asRecord(value);
  if (!row || typeof row.id !== "string" || typeof row.origin !== "string") return null;
  const servers = Array.isArray(row.mcpServers) ? row.mcpServers.map(asRecord) : [];
  return {
    id: row.id,
    label: typeof row.label === "string" ? row.label : row.id,
    origin: row.origin,
    pathPrefixes: strings(row.pathPrefixes),
    profile: typeof row.profile === "string" ? row.profile : "",
    enabled: row.enabled === true,
    mcpServers: servers.flatMap((server) =>
      server && typeof server.name === "string" && typeof server.url === "string" ? [{ name: server.name, url: server.url }] : [],
    ),
  };
}

/** The status as the page draws it; an identity that is not there reads as unavailable. */
export function readSignedRequestsStatus(payload: unknown): SignedRequestsStatus {
  const row = asRecord(payload) ?? {};
  const instance = asRecord(row.instance);
  return {
    instance:
      instance && typeof instance.keyId === "string" && typeof instance.publicKey === "string"
        ? { keyId: instance.keyId, publicKey: instance.publicKey }
        : { unavailable: true },
    destinations: (Array.isArray(row.destinations) ? row.destinations : []).flatMap((item) => {
      const destination = readDestination(item);
      return destination ? [destination] : [];
    }),
    profiles: strings(row.profiles),
  };
}

/** Call one `signedRequests.*` method and read the status it answers; a refusal throws with the runtime's words. */
export async function callSignedRequests(
  gateway: SignedRequestsGateway,
  method: (typeof SIGNED_REQUESTS_METHODS)[keyof typeof SIGNED_REQUESTS_METHODS],
  params: Record<string, unknown> = {},
): Promise<SignedRequestsStatus> {
  const response = await gateway.request(method, params);
  if (!response?.ok) {
    const message = asRecord(response?.error)?.message;
    throw new Error(typeof message === "string" && message ? message : `${method} failed`);
  }
  return readSignedRequestsStatus(response.payload);
}

/** The allowed paths as typed: one per line or separated by commas. */
export function parsePathPrefixes(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((prefix) => prefix.trim())
    .filter(Boolean);
}

/** The path of the MCP server bound to a destination, for the edit form; the one named for it first. */
export function boundMcpPath(destination: SignedRequestDestination): string {
  const server = destination.mcpServers.find((row) => row.name === destination.id) ?? destination.mcpServers[0];
  if (!server) return "";
  try {
    return new URL(server.url).pathname;
  } catch {
    return "";
  }
}

/** The fields `destination.set` takes from an existing destination, to change one of them. */
export function destinationInput(destination: SignedRequestDestination): SignedRequestDestinationInput {
  const { id, label, origin, pathPrefixes, profile, enabled } = destination;
  return { id, label, origin, pathPrefixes: [...pathPrefixes], profile, enabled };
}
