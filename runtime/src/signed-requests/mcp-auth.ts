/**
 * The MCP server auth mode that signs every request with this instance's
 * identity, and how a server entry names it:
 *
 *   mcp.servers.<name> = {
 *     url: "https://us.meme.1p.dev/owner/mcp",
 *     auth: "instance-signature",
 *     destination: "<an id under signedRequests.destinations>",
 *   }
 *
 * Only an entry's OWN fields count. Inherited ones are how a polluted object
 * prototype would bind every server at once, so nothing here reads through
 * the prototype chain.
 */

export const INSTANCE_SIGNATURE_MCP_AUTH = "instance-signature";

/** One of a record's own fields, or undefined. Never an inherited one. */
export function ownField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** Does this MCP server entry ask for instance signature, by its own fields? */
export function asksForInstanceSignature(server: unknown): boolean {
  return ownField(server, "auth") === INSTANCE_SIGNATURE_MCP_AUTH;
}

/** The destination an MCP server entry is bound to, by its own fields, or null. */
export function signatureBoundDestination(server: unknown): string | null {
  if (!asksForInstanceSignature(server)) {
    return null;
  }
  const destination = ownField(server, "destination");
  return typeof destination === "string" && destination.trim().length > 0 ? destination : null;
}
