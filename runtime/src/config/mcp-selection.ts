import { findVaultReferenceTokens } from "../vault/agent-exec-use.js";
import type { ConfigMcpServers } from "./mcp-config.js";
import type { McpServerKind } from "./types.mcp.js";

/**
 * One MCP registry (harness agents plan, decision 13 and contract 6):
 * `mcp.servers` is the list, and an agent's profile names the servers it uses
 * from it. This module is the registry's reading half: what kind each entry is,
 * and which entries a selection of names resolves to. Writing a selection is
 * the agent's store's (lane C's `agent_harness.mcp_servers_json`); turning a
 * selection into a harness's own form per session is its definition's MCP step.
 *
 * KIND is read from the entry's shape, one rule here and nowhere else: an
 * entry with `command` is a local (stdio) server, which must be installed
 * where the harness runs; one with `url` is a remote one. An entry with both,
 * or neither, is no server at all and is never selected.
 *
 * SECRETS are `vault:{id}` references, filled when a session starts, and only
 * where a value is handed to the server rather than to a command line: a
 * local server's `env` values, a remote server's `headers` values. A reference
 * anywhere else (`command`, `args`, `url`, `cwd`, a name) would put the secret
 * in argv, a process list or a log, so such an entry is refused whole.
 */

export type SelectedMcpServer = {
  name: string;
  kind: McpServerKind;
  server: Record<string, unknown>;
};

export type McpServerSelection =
  | { ok: true; servers: SelectedMcpServer[] }
  | { ok: false; error: string; unknown: string[]; refused: string[] };

const MAX_SELECTED_SERVERS = 32;

function ownField(server: Record<string, unknown>, field: string): unknown {
  return Object.hasOwn(server, field) ? server[field] : undefined;
}

/** The kind of one registry entry, or undefined when it is not a server (both or neither of `command` and `url`). */
export function mcpServerKind(server: Record<string, unknown>): McpServerKind | undefined {
  const command = ownField(server, "command");
  const url = ownField(server, "url");
  const hasCommand = typeof command === "string" && command.trim().length > 0;
  const hasUrl = typeof url === "string" && url.trim().length > 0;
  if (hasCommand === hasUrl) {
    return undefined;
  }
  return hasCommand ? "local" : "remote";
}

/** Every string in a value, however deep. */
function stringsIn(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap(stringsIn);
  }
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...stringsIn(inner)]);
  }
  return [];
}

/**
 * The Vault items an entry names, each once, in the order named: read from
 * each scalar `env` (local) or `headers` (remote) value, exactly as a session
 * fills them (`acp/control-plane/harness-mcp-servers.ts`), so a card counts no
 * item the session would not fill and misses none it would. Never from the
 * entry's JSON, whose quoting can join a stray `vault:{` to a brace that is
 * no part of the value.
 */
export function mcpServerVaultItems(server: Record<string, unknown>): string[] {
  const kind = mcpServerKind(server);
  const values = kind ? ownField(server, kind === "local" ? "env" : "headers") : undefined;
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    return [];
  }
  const items = Object.values(values).flatMap((value) =>
    typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? findVaultReferenceTokens(String(value)).map((ref) => ref.itemId)
      : [],
  );
  return [...new Set(items)];
}

function holdsVaultRef(value: unknown): boolean {
  return stringsIn(value).some((text) => findVaultReferenceTokens(text).length > 0);
}

/**
 * Why an entry's secrets are in the wrong place, or undefined when every
 * `vault:{id}` it holds is a value its kind hands to the server.
 */
export function mcpServerSecretPlacementRefusal(name: string, server: Record<string, unknown>): string | undefined {
  const kind = mcpServerKind(server);
  const valuesField = kind === "local" ? "env" : "headers";
  for (const [field, value] of Object.entries(server)) {
    if (field === valuesField && value && typeof value === "object" && !Array.isArray(value)) {
      // Only the values: a reference in a variable's or a header's name is in the wrong place too.
      if (Object.keys(value).some((key) => holdsVaultRef(key))) {
        return `${name}: a Vault reference may be a ${valuesField} value, never its name.`;
      }
      continue;
    }
    if (holdsVaultRef(value)) {
      return `${name}: a Vault reference in ${field} would reach a command line or a log. Put it in ${valuesField}, as a value, and the session fills it in at start.`;
    }
  }
  return holdsVaultRef(name) ? `${name}: a server's name may not hold a Vault reference.` : undefined;
}

/**
 * The registry entries a selection of names resolves to, in the order named,
 * each once. Refused whole when a name is not in the registry, an entry is no
 * server (`mcpServerKind`), or its secrets are in the wrong place: a selection
 * is what a harness is given, so it never holds half of what was asked.
 */
export function resolveMcpServerSelection(servers: ConfigMcpServers, names: readonly unknown[]): McpServerSelection {
  const wanted = [...new Set(names.map((name) => (typeof name === "string" ? name.trim() : "")))];
  if (wanted.length > MAX_SELECTED_SERVERS) {
    return {
      ok: false,
      error: `An agent uses at most ${MAX_SELECTED_SERVERS} MCP servers.`,
      unknown: [],
      refused: [],
    };
  }
  const unknown = wanted.filter((name) => !name || !Object.hasOwn(servers, name));
  const refused: string[] = [];
  const reasons: string[] = [];
  const selected: SelectedMcpServer[] = [];
  for (const name of wanted.filter((entry) => entry && Object.hasOwn(servers, entry))) {
    const server = servers[name];
    const kind = mcpServerKind(server);
    const placement = kind
      ? mcpServerSecretPlacementRefusal(name, server)
      : `${name}: names neither a command nor a url, or both.`;
    if (!kind || placement) {
      refused.push(name);
      reasons.push(placement ?? `${name}: not a server.`);
      continue;
    }
    selected.push({ name, kind, server });
  }
  if (unknown.length > 0 || refused.length > 0) {
    const missing =
      unknown.length > 0
        ? `Not in the MCP registry (mcp.servers): ${unknown.map((name) => JSON.stringify(name)).join(", ")}.`
        : "";
    return { ok: false, error: [missing, ...reasons].filter(Boolean).join(" "), unknown, refused };
  }
  return { ok: true, servers: selected };
}
