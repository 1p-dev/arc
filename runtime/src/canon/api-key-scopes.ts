/**
 * The API-key scope vocabulary: every scope an `ek_` key can carry, in one place.
 *
 * API-key scopes gate plain-HTTP routes. They are not the gateway's operator
 * scopes (`gateway/method-scopes.ts`), which gate WebSocket RPCs: a key never
 * opens a WebSocket.
 *
 * Two families. The service scopes each open one existing HTTP surface
 * (`completions` the protocol proxies, `completions.owner` the opt-in owner
 * switch on a `completions` key, `history.read` the search indexer's history
 * reader, `phone-line` one telephony line). The MCP scopes open `/mcp` for a
 * coding harness (private-repo/1p/plans/easy-mcp/PLAN.md, "Scopes"): a key
 * with any MCP scope carries only MCP scopes, so one key never opens two
 * surfaces.
 */

export const API_KEY_SERVICE_SCOPES = ["completions", "completions.owner", "history.read", "phone-line"] as const;

/**
 * `mcp.model` and `mcp.owner` open no tool of their own, and each requires
 * `mcp.chat`. `mcp.owner` lets the harness's chat turns carry owner authority.
 * `mcp.model` lets a message that is only `/model <provider/model>` pin the
 * model of a chat the harness started, and nothing else in a message is read
 * as a command. Both are off unless the operator turns them on.
 */
export const MCP_SCOPES = [
  "mcp.read",
  "mcp.chat",
  "mcp.decide",
  "mcp.notify",
  "mcp.memory",
  "mcp.model",
  "mcp.owner",
] as const;

export type ApiKeyServiceScope = (typeof API_KEY_SERVICE_SCOPES)[number];
export type McpScope = (typeof MCP_SCOPES)[number];
export type ApiKeyScope = ApiKeyServiceScope | McpScope;

export const API_KEY_SCOPES: readonly ApiKeyScope[] = [...API_KEY_SERVICE_SCOPES, ...MCP_SCOPES];

/**
 * The owner switches an `ek_` key can carry: `mcp.owner` on a harness key
 * (paired with `mcp.chat`) and `completions.owner` on a plain model key
 * (paired with `completions`). Off by default; only the operator sets them.
 */
export const API_KEY_OWNER_SCOPES = ["mcp.owner", "completions.owner"] as const;

export type ApiKeyOwnerScope = (typeof API_KEY_OWNER_SCOPES)[number];

const API_KEY_SCOPE_SET: ReadonlySet<string> = new Set(API_KEY_SCOPES);
const MCP_SCOPE_SET: ReadonlySet<string> = new Set(MCP_SCOPES);
const API_KEY_OWNER_SCOPE_SET: ReadonlySet<string> = new Set(API_KEY_OWNER_SCOPES);

export function isApiKeyScope(value: unknown): value is ApiKeyScope {
  return typeof value === "string" && API_KEY_SCOPE_SET.has(value);
}

export function isMcpScope(value: unknown): value is McpScope {
  return typeof value === "string" && MCP_SCOPE_SET.has(value);
}

export function isOwnerApiKeyScope(value: unknown): value is ApiKeyOwnerScope {
  return typeof value === "string" && API_KEY_OWNER_SCOPE_SET.has(value);
}

export function hasOwnerApiKeyScope(scopes: readonly unknown[]): boolean {
  return scopes.some(isOwnerApiKeyScope);
}
