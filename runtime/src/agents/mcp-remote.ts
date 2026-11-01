/**
 * A remote MCP server: one reached over Streamable HTTP at a URL, rather than
 * a child process (`mcp-stdio.ts`).
 *
 *   mcp.servers.<name> = { url: "https://..." }
 *   mcp.servers.<name> = { url: "https://...", auth: "instance-signature", destination: "<id>" }
 *
 * With `auth: "instance-signature"` every request to the server is signed with
 * this instance's identity, for the named signed-request destination
 * (`signed-requests/`): the destination's origin, paths and profile apply to
 * each request, and a request the destination does not allow is refused
 * before anything is signed. Nothing about it reaches the agent: no key, no
 * header, no token. Without `auth` the server is called unsigned.
 *
 * EITHER WAY THROUGH THE OUTBOUND GUARD (`mcp-remote-fetch.ts`): the server's
 * origin pinned, public addresses only, no redirects, capped. An agent may
 * add an unsigned server through `site_admin`, so a URL here is not a person
 * vouching for an address on this machine or its network.
 *
 * Only servers from the operator's own config may sign: a bundle plugin's
 * server that asks for it is dropped (`embedded-pi-mcp.ts`). And their tools
 * reach an owner's turn only (`pi-bundle-mcp-tools.ts`), as `signed_request`
 * does.
 *
 * No `headers`: an MCP server entry holds no credentials, the rule
 * `mcp-stdio.ts` applies to a child's environment.
 */

import { INSTANCE_SIGNATURE_MCP_AUTH, ownField, signatureBoundDestination } from "../signed-requests/mcp-auth.js";

export type RemoteMcpServerConfig = {
  url: URL;
  /** The signed-request destination every request is signed for, when the server uses instance signature. */
  signatureDestination?: string;
};

export type RemoteMcpServerResult = { ok: true; config: RemoteMcpServerConfig } | { ok: false; reason: string };

/** Is this entry a remote server, rather than a stdio one? */
export function isRemoteMcpServerEntry(raw: unknown): boolean {
  const command = ownField(raw, "command");
  const url = ownField(raw, "url");
  return (
    (typeof command !== "string" || command.trim().length === 0) && typeof url === "string" && url.trim().length > 0
  );
}

export function resolveRemoteMcpServerConfig(raw: unknown): RemoteMcpServerResult {
  // Own fields only: an inherited `auth` or `destination` is a polluted
  // prototype binding every server at once (mcp-auth.ts).
  const rawUrl = ownField(raw, "url");
  if (typeof rawUrl !== "string") {
    return { ok: false, reason: "its url is missing" };
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "its url is not a valid URL" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, reason: "its url is not http or https" };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "its url carries credentials, which an MCP server entry may not hold" };
  }
  if (ownField(raw, "headers") !== undefined) {
    return { ok: false, reason: "it sets headers, which an MCP server entry may not hold" };
  }
  const auth = ownField(raw, "auth");
  if (auth === undefined) {
    return { ok: true, config: { url } };
  }
  if (auth !== INSTANCE_SIGNATURE_MCP_AUTH) {
    return { ok: false, reason: `its auth mode is not one Player One knows (only "${INSTANCE_SIGNATURE_MCP_AUTH}")` };
  }
  const destination = signatureBoundDestination(raw);
  if (!destination) {
    return { ok: false, reason: `auth "${INSTANCE_SIGNATURE_MCP_AUTH}" needs a destination` };
  }
  return { ok: true, config: { url, signatureDestination: destination } };
}

/** How a remote server is named in a log line or a tool description: origin and path, never the query. */
export function describeRemoteMcpServerConfig(config: RemoteMcpServerConfig): string {
  const signed = config.signatureDestination ? ` (signed for ${config.signatureDestination})` : "";
  return `${config.url.origin}${config.url.pathname}${signed}`;
}
