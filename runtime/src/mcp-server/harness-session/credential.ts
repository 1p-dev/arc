/**
 * The MCP credential of one harness session Player One started: a coding
 * harness (Claude Code, Codex, Kimi Code, OpenCode) running as an ACP
 * session, which reaches Player One's `/mcp` with it to report to whoever
 * started it (`manager_respond`) and to use its agent's own tools.
 *
 * WHAT IT IS. A bearer token bound to exactly one harness session, the
 * harness agent whose session it is, and the session that started it when one
 * did (a chat the operator opens with a harness agent has no starter), as they
 * were when it was minted. It identifies one session and acts as that agent,
 * with the agent's own tools by its policy (`tools/session-agent-tools.ts`);
 * nothing it carries names anything else (operator, 2026-11-13: "it might be
 * coding for days").
 *
 * HOW LONG IT LIVES. As long as Player One keeps that harness session's
 * runtime: minted before the runtime is started or resumed, and revoked when
 * the manager closes the runtime (the session ends, is deleted or reset, goes
 * idle long enough to be evicted, or finishes a one-shot turn). The next start
 * mints a new one. It has no clock expiry. A gateway restart forgets every
 * token, which is why the registry is memory only: nothing is written to
 * disk, a backup, a log or a session record.
 *
 * ONE RUN OF THE HARNESS (`harnessRun`). Each credential belongs to a run,
 * which lasts as long as the harness process Arc started: it ends where the
 * manager lets the session's runtime go (`disconnectHarnessSessionMcp`'s
 * revoke), since that is when the process is gone or about to be replaced,
 * and where a session tool finds the session gone or its harness turned off.
 * A re-mint for another starter (a move) keeps the run, and so does a mint
 * after a revoke that left the run standing (`revokeHarnessSessionCredential`
 * with `keepRun`, which the session tools use for a changed starter alone,
 * the moment between a move's row and its re-mint): the same process goes on.
 * A mint for another agent or harness starts a new run. The relay's sockets
 * and streams are bound to the run of the launch they serve, and their
 * connections end when that run does (`acp/harness-client/arc-mcp-relay.ts`),
 * so a harness process of an earlier run, one Arc lost track of, never acts
 * under a credential minted for a later one (security review of lane L, M1).
 *
 * WHERE THE SECRET GOES. Nowhere: it never leaves the gateway's process (lane
 * L, 22 Nov 2026). Every way a harness reaches Arc's MCP (the definition's
 * `mcp.arcMcp`, read by Arc's ACP client in `acp/harness-client/arc-mcp.ts`)
 * hands the gateway MCP messages, which it answers as the session's
 * credential in its own process (`in-process.ts`): inside the ACP connection
 * for Claude Code, and through the stdio bridge's line relay for every other
 * harness, on this installation and on a paired computer. A process that
 * reaches a session's relay can act as its agent while the session lives, and
 * the agent's own policy bounds that; it can never take the token away. The
 * HTTP route refuses an `eh_` token like any unknown key. Logs name a
 * credential by its id.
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

/**
 * The session's credential as the gateway holds it; it never leaves the gateway's process (`in-process.ts`).
 * `harnessRun` names the run of the harness it belongs to (`hr_...`, never a secret): see "One run of the harness".
 */
export type HarnessSessionMcpAccess = { token: string; harnessRun: string };

type Entry = HarnessSessionPrincipal & { tokenHash: string; token: string; harnessRun: string; issuedAt: number };

/** A session's run while it lasts, with whom it was minted for, kept through a revoke that leaves the run standing. */
type Run = { agentId: string; agent: string; harnessRun: string };

type Registry = {
  bySession: Map<string, Entry>;
  byHash: Map<string, Entry>;
  /** Each session's run, by session slot, from its first mint until the manager lets its runtime go. */
  runs: Map<string, Run>;
  /** Hashes of revoked tokens, with when they ended. */
  ended: Map<string, number>;
};

const registry = resolveGlobalSingleton<Registry>(Symbol.for("player-one.mcp.harness-session-credentials"), () => ({
  bySession: new Map(),
  byHash: new Map(),
  runs: new Map(),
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
 * was bound to another agent, starter or harness (the old one is
 * revoked in the same step). Answers whether this call minted, and the
 * credential's id. The agent is the session key's own, never a caller's word.
 * A re-mint for another starter alone keeps the harness run; any other mint
 * starts a new one.
 */
export function ensureHarnessSessionCredential(input: {
  sessionKey: string;
  starterSessionKey?: string;
  agent: string;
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
    current.agent === input.agent
  ) {
    return { credentialId: current.credentialId, minted: false };
  }
  // The same harness process goes on when only its starter changes (a move), or after a revoke that left its run
  // standing; another agent or harness is another run.
  const run = registry.runs.get(sessionSlot(input.sessionKey));
  const sameRun = run && run.agentId === agentId && run.agent === input.agent;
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
    token,
    tokenHash: hashToken(token),
    harnessRun: sameRun ? run.harnessRun : `hr_${randomBytes(9).toString("base64url")}`,
    issuedAt: now,
  };
  registry.bySession.set(sessionSlot(entry.sessionKey), entry);
  registry.runs.set(sessionSlot(entry.sessionKey), { agentId, agent: input.agent, harnessRun: entry.harnessRun });
  registry.byHash.set(entry.tokenHash, entry);
  return { credentialId: entry.credentialId, minted: true };
}

/**
 * A moved harness session answers to its new manager, and its credential
 * speaks for the session it was minted with, so the move mints one bound to
 * the new manager in the same step (the old one is revoked). So does a
 * session whose credential a session tool revoked while its run went on, as
 * one that called a tool between the move's row and this step: its process is
 * still Arc's, and it keeps Arc's MCP. A session with neither is left with
 * none: its next turn connects it as usual (`acp/control-plane/harness-mcp.ts`).
 * Answers the new credential's id.
 */
export function rebindHarnessSessionCredential(
  sessionKey: string,
  starterSessionKey: string,
  now: number = Date.now(),
): string | undefined {
  const held = registry.bySession.get(sessionSlot(sessionKey)) ?? registry.runs.get(sessionSlot(sessionKey));
  if (!held) {
    return undefined;
  }
  return ensureHarnessSessionCredential({ sessionKey, starterSessionKey, agent: held.agent, now }).credentialId;
}

/**
 * Revokes the session's credential, if it has one. Answers the revoked credential's id. Its run ends with it, unless
 * `keepRun` says the harness process goes on (a session tool's refusal of a session whose starter changed, as between
 * a move's row and its re-mint): the next mint for the same agent and harness is then the same run ("One run of the
 * harness").
 */
export function revokeHarnessSessionCredential(
  sessionKey: string,
  now: number = Date.now(),
  options: { keepRun?: boolean } = {},
): string | undefined {
  if (!options.keepRun) {
    endHarnessRun(sessionKey);
  }
  const entry = registry.bySession.get(sessionSlot(sessionKey));
  if (!entry) {
    return undefined;
  }
  endEntry(entry, now);
  return entry.credentialId;
}

/** Ends the session's run, credential or none: the manager has let its runtime go ("One run of the harness"). */
function endHarnessRun(sessionKey: string): void {
  registry.runs.delete(sessionSlot(sessionKey));
}

/**
 * The session's run while it lasts, through a revoke that left it standing; undefined once it has ended, or before
 * the first mint. Never a secret (`hr_...`).
 */
export function readHarnessSessionRun(sessionKey: string): string | undefined {
  return registry.runs.get(sessionSlot(sessionKey))?.harnessRun;
}

/** The session's credential, or undefined when it has none: for the gateway's own door alone (`in-process.ts`). */
export function readHarnessSessionMcpAccess(sessionKey: string): HarnessSessionMcpAccess | undefined {
  const entry = registry.bySession.get(sessionSlot(sessionKey));
  return entry ? { token: entry.token, harnessRun: entry.harnessRun } : undefined; // secret-scan-ok: the registry's own field, never sent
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
  registry.runs.clear();
  registry.bySession.clear();
  registry.byHash.clear();
  registry.ended.clear();
}
