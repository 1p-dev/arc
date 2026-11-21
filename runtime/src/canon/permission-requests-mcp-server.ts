/**
 * The `mcp-server` permission request: a harness agent adds an MCP server of
 * its own that names a Vault key (harness agents plan, decision 13: "a harness
 * agent may add a server for itself, with Frank's yes for any that needs a
 * secret"). Raised only by its session MCP's `mcp_servers` tool, for the agent
 * itself: a server that holds no key needs no card and is added at once.
 *
 * The change carries the entry exactly as it will be stored, so what the
 * operator reads is what is written: approving checks it again in full, with
 * the agent's home (`config/agent-mcp-server-check.ts`, in the host's
 * `checkChange` and its apply), and writes it to the agent's own list
 * (`agents/harness-mcp-own-store.ts`), never to `mcp.servers` or another
 * agent's. The key itself is filled at each session's start, as the agent, so
 * the agent still needs the item granted.
 */

import { mcpServerKind, mcpServerSecretPlacementRefusal, mcpServerVaultItems } from "../config/mcp-selection.js";
import type { McpServerKind } from "../config/types.mcp.js";
import { findVaultReferenceTokens } from "../vault/agent-exec-use.js";

export type McpServerRequestChange = {
  kind: "mcp-server";
  /** Its name in the agent's own list. */
  name: string;
  serverKind: McpServerKind;
  /** The entry as it will be stored: `command`, `args`, `env`, or `url`, `headers`. */
  server: Record<string, unknown>;
  /** The Vault items it names, by id: what the card asks the operator to let it be given. */
  vaultItems: string[];
};

/** The entry's size the card carries at most; the full check holds the finer limits. */
const MAX_ENTRY_JSON = 16 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** An `mcp-server` change as the tool raises it, or the reason it is refused. */
export function normalizeMcpServerRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: McpServerRequestChange } | { ok: false; reason: string } {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!NAME.test(name)) {
    return { ok: false, reason: "name is the server's name, 1 to 64 letters, digits, ., - and _" };
  }
  const server = raw.server;
  if (!isRecord(server) || JSON.stringify(server).length > MAX_ENTRY_JSON) {
    return { ok: false, reason: "server is the server's entry, at most 16 KiB" };
  }
  const serverKind = mcpServerKind(server);
  if (!serverKind || raw.serverKind !== serverKind) {
    return { ok: false, reason: "serverKind is local for a command and remote for a url" };
  }
  const placement = mcpServerSecretPlacementRefusal(name, server);
  if (placement) {
    return { ok: false, reason: placement };
  }
  const vaultItems = mcpServerVaultItems(server);
  if (vaultItems.length === 0) {
    return { ok: false, reason: "a server that names no Vault key needs no card: it is added at once" };
  }
  return { ok: true, change: { kind: "mcp-server", name, serverKind, server: { ...server }, vaultItems } };
}

/** Which of the entry's names hold a key, for the card: values are never shown, and these are references anyway. */
function keyedNames(change: McpServerRequestChange): string[] {
  const field = change.serverKind === "local" ? change.server.env : change.server.headers;
  if (!isRecord(field)) {
    return [];
  }
  return Object.entries(field)
    .filter(([, value]) => findVaultReferenceTokens(String(value)).length > 0)
    .map(([name]) => name);
}

/** Where the server is, in a card's words. */
function serverWords(change: McpServerRequestChange): string {
  if (change.serverKind === "remote") {
    return `the remote MCP server ${change.name} at ${String(change.server.url).slice(0, 200)}`;
  }
  const args = Array.isArray(change.server.args) ? change.server.args.map(String).join(" ") : "";
  return `the local MCP server ${change.name}, started as \`${`${String(change.server.command)} ${args}`.trim().slice(0, 200)}\``;
}

/**
 * What the change does, as the end of "Robin asks to <this>". Saying yes adds
 * the server and grants no key: the Vault fills it only while the item is
 * granted to the agent, and the card says so.
 */
export function describeMcpServerChangeAsked(change: McpServerRequestChange): string {
  const names = keyedNames(change);
  const items = change.vaultItems.length === 1 ? "the Vault key" : "the Vault keys";
  // A local server's words end in its command line, which a comma closes before the rest.
  return `add ${serverWords(change)}${change.serverKind === "local" ? "," : ""} to its own servers only, with ${names.join(", ")} filled from ${items} ${change.vaultItems.join(", ")} at the start of each of its sessions, while the Vault grants ${change.vaultItems.length === 1 ? "that key" : "those keys"} to it`;
}

/** What the asking agent is told once the card is settled. */
export function describeMcpServerRequestOutcome(
  change: McpServerRequestChange,
  status: "approved" | "denied" | "expired",
): string {
  switch (status) {
    case "approved":
      return `The operator approved your request: ${change.name} is one of your own MCP servers from your next session. It is given its key only while the key is granted to you. Continue the task.`;
    case "denied":
      return `The operator said no to adding the MCP server ${change.name}. Nothing changed. Continue the task without it.`;
    case "expired":
      return `Nobody answered the request to add the MCP server ${change.name} in time, so nothing changed. Continue the task without it, and ask again only if you still need it.`;
  }
}
