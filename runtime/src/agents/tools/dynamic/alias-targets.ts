/**
 * Alias-target policy + invocation for `impl.kind: "alias"` dynamic tools.
 *
 * An alias wraps an EXISTING registered platform tool: the target executes
 * with OWNER identity (main session), so the alias definition itself is the
 * security boundary. Policy is therefore fail-closed on two layers:
 *
 *  1. ALIAS_TARGET_ALLOWLIST -- explicit, per-name. Nothing is aliasable by
 *     default; the platform's own precedent (the 2026-07-01 sandbox-boundary
 *     hardening: "empty -> deny-all, never a permissive default") rules out
 *     a denylist-only design.
 *  2. NEVER_ALIASABLE -- belt-and-braces hard reject assembled from the
 *     existing tool-group constants, so a mis-edited allowlist still cannot
 *     open exec/vault/provisioning-class tools or self-modifying alias
 *     chains (tool_create-of-tool_create).
 *
 * Invocation reuses the platform's canonical out-of-turn path: the runtime's
 * loopback `POST /tools/invoke` with the main sessionKey. That reaches every
 * registered tool by its live name and runs the full policy pipeline,
 * before_tool_call hook, and the runtime HTTP deny floor (sessions_spawn,
 * cron, runtime, ... are blocked there for free). No in-process factory map
 * -- that would bypass every policy layer and is deliberately not built.
 */

import { readFileSync } from "node:fs";
import { resolvePlayerOneConfigPath } from "../../../canon/paths.js";
import {
  TOOLS_CHANNEL_ADMIN,
  TOOLS_CODING,
  TOOLS_DEBUG_OPS,
  TOOLS_DYNAMIC_AUTHORING,
  TOOLS_OC_GATEWAY_OPS,
  TOOLS_PROVISIONING,
  TOOLS_SANDBOX_ADMIN,
} from "../policy/agent-tool-groups.js";
import { isOwnerOnlyToolName } from "../policy/owner-only.js";

/**
 * Tools that may be wrapped by an alias, v1. Admission criteria -- ALL must
 * hold, because the alias runs OWNER-side and the result reaches a jailed
 * caller:
 *   - safe-read, no host-path arguments, non-secret output; AND
 *   - INSTANCE-GLOBAL output: the result must NOT depend on the calling
 *     agent/session. The loopback always executes as the main session, so a
 *     caller-context tool (chat_info, whoami) would return the OWNER's
 *     context, not the caller's -- misleading at best, an owner-pointer leak
 *     at worst. AND
 *   - CALLER CANNOT PIVOT THE OUTPUT to another principal. Any tool taking an
 *     agentId/sessionId argument is excluded: it would let a jailed caller
 *     read ANOTHER agent's private config as owner (cross-boundary read).
 *     agents_list is the current example -- its `agentId` and `all` arguments
 *     are scoped to the CALLER, and the loopback would resolve them as the
 *     owner instead.
 * Growing this list is an explicit operator decision -- add the name here
 * with a line on why it meets ALL three, and ship a plugin deploy.
 */
export const ALIAS_TARGET_ALLOWLIST: ReadonlySet<string> = new Set([
  // Hardcoded non-secret instance facts (public URL, domain, build). No args,
  // instance-global, strict output allowlist enforced by the tool itself.
  "env_info",
]);

/**
 * Hard floor: never aliasable regardless of the allowlist. Assembled from
 * the platform's existing classifications (agent-tool-groups.ts) plus the
 * names whose owner-identity execution would be an immediate boundary
 * breach. Checked BEFORE the allowlist so an allowlist edit cannot win.
 */
const NEVER_ALIASABLE: ReadonlySet<string> = new Set([
  ...TOOLS_CODING, // exec/read/write/apply_patch as owner = arbitrary host access
  ...TOOLS_DYNAMIC_AUTHORING, // no self-modifying alias chains
  ...TOOLS_SANDBOX_ADMIN,
  ...TOOLS_PROVISIONING,
  ...TOOLS_CHANNEL_ADMIN,
  ...TOOLS_OC_GATEWAY_OPS,
  ...TOOLS_DEBUG_OPS, // logs_query/debug_session_* -- caller can pivot to any agent/session's private data as owner

  "serve_file", // arbitrary absolute host path (proven /etc/passwd leak)
  "cli_mirror", // exec-equivalent
  "vault_resolve",
  "vault_resolve_named",
  "tool_secret_set",
  "tool_secret_delete",
  "tool_secret_list",
  "tools_load",
  "tools_manage",
  "site_admin",
  "providers",
  "workspace_delete",
  // hosting = the renamed host_site; both names stay hard-denied.
  "hosting",
  "host_site",
  // Blocked at the runtime HTTP layer anyway (DEFAULT_GATEWAY_HTTP_TOOL_DENY);
  // named here too so author-time rejection is immediate and explicit.
  "sessions_spawn",
  "sessions_send",
  "cron",
  "whatsapp_login",
]);

/**
 * Whether `target` may be wrapped by an alias tool. Fail-closed: hard deny
 * wins, then the explicit allowlist, then no. Also refuses `sandbox_`-
 * prefixed targets -- dynamic tools cannot alias other dynamic tools (no
 * alias-of-alias; the prefix is the enforceable marker for jail-facing
 * dynamics, and real platform tools never carry it).
 */
export function isAliasableTarget(target: string): boolean {
  if (!target) {
    return false;
  }
  if (target.startsWith("sandbox_")) {
    return false;
  }
  if (NEVER_ALIASABLE.has(target)) {
    return false;
  }
  if (isOwnerOnlyToolName(target)) {
    return false;
  }
  return ALIAS_TARGET_ALLOWLIST.has(target);
}

/** Why a target is not aliasable, for author-time error messages. */
export function aliasTargetRejectionReason(target: string): string | null {
  if (!target) {
    return "target is empty";
  }
  if (target.startsWith("sandbox_")) {
    return "dynamic tools cannot alias other dynamic tools (no alias-of-alias)";
  }
  if (NEVER_ALIASABLE.has(target)) {
    return `'${target}' is never aliasable (exec/vault/admin-class tool)`;
  }
  if (isOwnerOnlyToolName(target)) {
    return `'${target}' is owner-only and never aliasable`;
  }
  if (!ALIAS_TARGET_ALLOWLIST.has(target)) {
    // Agent-visible text: no code path. It named one before, and the move
    // rewrote it as a source path, which is a boundary change nobody asked
    // for. The constant's NAME is what an author needs; where it lives is the
    // operator's problem, and a path in agent-facing text goes stale on the
    // next move (skill-first-principles). Pinned by `alias-target-allowlist`.
    return `'${target}' is not on the alias-target allowlist (ALIAS_TARGET_ALLOWLIST); widening it is an explicit operator decision`;
  }
  return null;
}

// Same resolution order as the plugin's http-handler getGatewayToken: env
// wins for deterministic prod, but fall back to CLAWDBOT_/FLOWDOWN_ envs and
// finally gateway.auth.token in 1p.json so a dev runtime started
// without an exported token env var can still serve loopback invokes.
let _cachedConfigToken: string | null | undefined;
function resolveGatewayToken(): string | undefined {
  const env =
    process.env.PLAYER_ONE_GATEWAY_TOKEN?.trim() ||
    process.env.CLAWDBOT_GATEWAY_TOKEN?.trim() ||
    process.env.FLOWDOWN_AGENT_GATEWAY_TOKEN?.trim();
  if (env) {
    return env;
  }
  if (_cachedConfigToken === undefined) {
    try {
      const parsed = JSON.parse(readFileSync(resolvePlayerOneConfigPath(), "utf-8")) as {
        gateway?: { auth?: { token?: unknown } };
      };
      const t = parsed?.gateway?.auth?.token;
      _cachedConfigToken = typeof t === "string" && t.trim() ? t.trim() : null;
    } catch {
      _cachedConfigToken = null;
    }
  }
  return _cachedConfigToken ?? undefined;
}

export class AliasTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`alias target timed out after ${timeoutMs}ms`);
    this.name = "AliasTimeoutError";
  }
}

/**
 * Invoke the target tool via the runtime's loopback `/tools/invoke` with the
 * main sessionKey (owner identity). Returns the tool's result parsed to a
 * plain object for the response-field projection: MCP-style
 * `{content:[{type:"text",text}]}` results have their text parsed as JSON
 * (or wrapped as `{text}`), anything else is passed through.
 *
 * The caller (executor.ts) has already: validated caller input against the
 * alias's input_schema, built args as pinned-over-mapped, and re-checked
 * isAliasableTarget. The runtime side independently applies the owner
 * policy pipeline + its HTTP deny floor.
 */
export async function invokeAliasTarget(
  target: string,
  args: Record<string, unknown>,
  opts: { agentId: string; sessionKey?: string; timeoutMs: number },
): Promise<unknown> {
  const port = process.env.PLAYER_ONE_GATEWAY_PORT?.trim() || "18789";
  const token = resolveGatewayToken();
  if (!token) {
    throw new Error(
      "no gateway token available (PLAYER_ONE_GATEWAY_TOKEN / CLAWDBOT_GATEWAY_TOKEN / FLOWDOWN_AGENT_GATEWAY_TOKEN / gateway.auth.token)",
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/tools/invoke`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      // sessionKey "main" resolves to the owner session runtime-side. The
      // REAL calling agent is recorded by the plugin-side audit row in
      // executor.ts -- this loopback hop is owner-identity by design.
      body: JSON.stringify({ tool: target, args, sessionKey: "main" }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof Error && err.name === "AbortError") {
      throw new AliasTimeoutError(opts.timeoutMs);
    }
    throw err;
  }
  clearTimeout(timer);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`gateway /tools/invoke returned non-JSON (status ${response.status})`);
  }
  const wrapper = (body ?? {}) as { ok?: boolean; result?: unknown; error?: { type?: string; message?: string } };
  if (!response.ok || wrapper.ok !== true) {
    const msg = wrapper.error?.message ?? `status ${response.status}`;
    throw new Error(`target '${target}' invocation refused: ${msg}`);
  }
  return unwrapToolResult(wrapper.result);
}

/**
 * Normalize a tool execute() result into a projectable object. Plugin tools
 * return MCP-style content arrays whose text payload is JSON; core tools may
 * return plain objects.
 */
function unwrapToolResult(result: unknown): unknown {
  if (result && typeof result === "object" && Array.isArray((result as { content?: unknown }).content)) {
    const texts = (result as { content: Array<{ type?: string; text?: string }> }).content
      .filter((p) => p && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string);
    const joined = texts.join("\n");
    try {
      return JSON.parse(joined);
    } catch {
      return { text: joined };
    }
  }
  return result;
}
