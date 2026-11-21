/**
 * The MCP credential of one harness session Player One started: a coding
 * harness (Claude Code, Codex, Kimi Code, OpenCode, Pi) running as an ACP
 * session, which reaches Player One's `/mcp` with it to report to whoever
 * started it (`manager_respond`) and to use its agent's own tools.
 *
 * WHAT IT IS. A bearer token bound to exactly one harness session, the
 * harness agent whose session it is, and the session that started it when one
 * did (a chat the operator opens with a harness agent has no starter), as they
 * were when it was minted. It identifies one session and acts as that agent,
 * with the agent's own tools by its policy (`tools/session-agent-tools.ts`);
 * nothing it carries names anything else. It is taken only from this machine,
 * directly (`http-route.ts`), and the agent's policy is the ceiling of what a
 * leaked one could do (operator, 2026-11-13: "it might be coding for days").
 *
 * HOW LONG IT LIVES. As long as Player One keeps that harness session's
 * runtime: minted before the runtime is started or resumed, given to every
 * process the runtime spawns for the session, and revoked when the manager
 * closes the runtime (the session ends, is deleted or reset, goes idle long
 * enough to be evicted, or finishes a one-shot turn). The next start mints a
 * new one, so a harness process Player One starts again never holds a token
 * an earlier process held. It has no clock expiry. A gateway restart forgets
 * every token, which is why the registry is memory only: nothing is written
 * to disk, a backup, a log or a session record.
 *
 * WHERE THE SECRET GOES. Wherever its harness's route takes it (the
 * definition's `mcp.arcMcp`, read in one place by Arc's ACP client,
 * `acp/harness-client/arc-mcp.ts`), never on a command line, in a log or to a
 * paired computer: nowhere outside the gateway for Claude Code, which takes
 * the MCP inside its ACP connection; a private socket its stdio bridge reads
 * for Codex; the `Authorization` header of an HTTP server in the
 * `session/new` of the session's own adapter process for Kimi Code and
 * OpenCode; an owner-only file of the session's that Pi's own MCP config
 * reads. Code running as the gateway's user can still reach the socket, the
 * file or a harness process's memory; the agent's own policy bounds what that
 * reaches, and every harness on the host shares that user anyway (harness
 * agents plan, "Known limits"). The route takes it only from this machine,
 * directly. Logs name a credential by its id.
 *
 * Kept on a global singleton because a build may bundle a reader apart from
 * the gateway's copy of this module (the acpx plugin read it through the
 * plugin SDK).
 */

import { createHash, randomBytes } from "node:crypto";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/** Every harness session token starts with this; an API key's starts `ek_`, so neither is mistaken for the other. */
export const HARNESS_SESSION_TOKEN_PREFIX = "eh_";

/** How long a revoked token is still recognized as one, so a harness that keeps presenting it is not counted as guessing. */
const ENDED_TOKEN_MEMORY_MS = 24 * 60 * 60 * 1000;
const ENDED_TOKEN_MEMORY_MAX = 4096;

/** The harness session a live credential speaks for, as it was bound at mint. */
export type HarnessSessionPrincipal = {
  /** The credential's own id (`hs_...`), for logs and budgets; never the secret. */
  credentialId: string;
  /** The harness session (`agent:<agentId>:acp:<uuid>`). */
  sessionKey: string;
  /** The harness agent whose session it is, which it acts as (`claude`, or one of the operator's own). */
  agentId: string;
  /** The session that started it, the only one `manager_respond` reaches; absent for a chat nobody started. */
  starterSessionKey?: string;
  /** The harness it runs on (`claude`, `codex`): the session's `acp.agent`. */
  agent: string;
};

/** What the ACP process for a session is handed: where Player One's MCP is, and the token. */
export type HarnessSessionMcpAccess = { url: string; token: string };

type Entry = HarnessSessionPrincipal & { tokenHash: string; token: string; url: string; issuedAt: number };

type Registry = {
  bySession: Map<string, Entry>;
  byHash: Map<string, Entry>;
  /** Hashes of revoked tokens, with when they ended. */
  ended: Map<string, number>;
};

const registry = resolveGlobalSingleton<Registry>(Symbol.for("player-one.mcp.harness-session-credentials"), () => ({
  bySession: new Map(),
  byHash: new Map(),
  ended: new Map(),
}));

/** The registry's key for a session: the manager's runtime cache folds case and spaces the same way (`normalizeActorKey`). */
function sessionSlot(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("base64url");
}

function forgetOldEnded(now: number): void {
  for (const [hash, endedAt] of registry.ended) {
    if (now - endedAt < ENDED_TOKEN_MEMORY_MS && registry.ended.size <= ENDED_TOKEN_MEMORY_MAX) {
      break;
    }
    registry.ended.delete(hash);
  }
}

function endEntry(entry: Entry, now: number): void {
  registry.bySession.delete(sessionSlot(entry.sessionKey));
  registry.byHash.delete(entry.tokenHash);
  registry.ended.set(entry.tokenHash, now);
  forgetOldEnded(now);
}

/**
 * The session's credential, minted when it has none or when the one it has
 * was bound to another agent, starter, harness or address (the old one is
 * revoked in the same step). Answers whether this call minted, and the
 * credential's id. The agent is the session key's own, never a caller's word.
 */
export function ensureHarnessSessionCredential(input: {
  sessionKey: string;
  starterSessionKey?: string;
  agent: string;
  url: string;
  now?: number;
}): { credentialId: string; minted: boolean } {
  const now = input.now ?? Date.now();
  const agentId = resolveAgentIdFromSessionKey(input.sessionKey);
  const starterSessionKey = input.starterSessionKey?.trim() || undefined;
  const current = registry.bySession.get(sessionSlot(input.sessionKey));
  if (
    current &&
    current.agentId === agentId &&
    current.starterSessionKey === starterSessionKey &&
    current.agent === input.agent &&
    current.url === input.url
  ) {
    return { credentialId: current.credentialId, minted: false };
  }
  if (current) {
    endEntry(current, now);
  }
  const token = `${HARNESS_SESSION_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`; // secret-scan-ok
  const entry: Entry = {
    credentialId: `hs_${randomBytes(9).toString("base64url")}`,
    sessionKey: input.sessionKey,
    agentId,
    ...(starterSessionKey ? { starterSessionKey } : {}),
    agent: input.agent,
    url: input.url,
    token,
    tokenHash: hashToken(token),
    issuedAt: now,
  };
  registry.bySession.set(sessionSlot(entry.sessionKey), entry);
  registry.byHash.set(entry.tokenHash, entry);
  return { credentialId: entry.credentialId, minted: true };
}

/**
 * A moved harness session answers to its new manager, and its credential
 * speaks for the session it was minted with, so the move mints one bound to
 * the new manager in the same step (the old one is revoked). A session that
 * holds no credential is left with none: its next turn connects it as usual
 * (`acp/control-plane/harness-mcp.ts`). Answers the new credential's id.
 */
export function rebindHarnessSessionCredential(
  sessionKey: string,
  starterSessionKey: string,
  now: number = Date.now(),
): string | undefined {
  const current = registry.bySession.get(sessionSlot(sessionKey));
  if (!current) {
    return undefined;
  }
  return ensureHarnessSessionCredential({
    sessionKey: current.sessionKey,
    starterSessionKey,
    agent: current.agent,
    url: current.url,
    now,
  }).credentialId;
}

/** Revokes the session's credential, if it has one. Answers the revoked credential's id. */
export function revokeHarnessSessionCredential(sessionKey: string, now: number = Date.now()): string | undefined {
  const entry = registry.bySession.get(sessionSlot(sessionKey));
  if (!entry) {
    return undefined;
  }
  endEntry(entry, now);
  return entry.credentialId;
}

/** Where and with what the session's ACP process reaches Player One's MCP, or undefined when it has no credential. */
export function readHarnessSessionMcpAccess(sessionKey: string): HarnessSessionMcpAccess | undefined {
  const entry = registry.bySession.get(sessionSlot(sessionKey));
  return entry ? { url: entry.url, token: entry.token } : undefined;
}

/**
 * Who a presented token speaks for. `ended` is a token this process minted and
 * revoked, so the route can refuse it without counting a guess; `unknown` is
 * anything else, including every token from before a gateway restart.
 */
export function resolveHarnessSessionToken(
  token: string,
): { kind: "live"; principal: HarnessSessionPrincipal } | { kind: "ended" } | { kind: "unknown" } {
  if (!token.startsWith(HARNESS_SESSION_TOKEN_PREFIX)) {
    return { kind: "unknown" };
  }
  const hash = hashToken(token);
  const entry = registry.byHash.get(hash);
  if (entry) {
    const { credentialId, sessionKey, agentId, starterSessionKey, agent } = entry;
    return {
      kind: "live",
      principal: { credentialId, sessionKey, agentId, ...(starterSessionKey ? { starterSessionKey } : {}), agent },
    };
  }
  return registry.ended.has(hash) ? { kind: "ended" } : { kind: "unknown" };
}

/** For a test that wants to start from an empty registry. */
export function resetHarnessSessionCredentialsForTests(): void {
  registry.bySession.clear();
  registry.byHash.clear();
  registry.ended.clear();
}
