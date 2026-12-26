import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { normalizePoolRuleRef } from "./session-pool-rule.js";

/** For a side job stopped because the chat's project, its pools or the pool itself could not be read. */
export const POOL_SETTINGS_UNREAD =
  "the chat's account pool settings could not be read. If this goes on, restart Arc, then check the Account pools card of the chat's project";

function readSessionRowStrict(cfg: PlayerOneConfig, sessionKey: string) {
  const storePath = resolveStorePath(cfg.session?.store, { agentId: resolveAgentIdFromSessionKey(sessionKey) });
  return SessionStore.getStrict(storePath, sessionKey);
}

/** The refusal, with what the person can do about it. */
function poolNotKnown(state: ReturnType<typeof readSessionRowStrict>["state"]): Error {
  const fix =
    state === "corrupt"
      ? "its stored record is damaged. Start a new chat to carry on"
      : state === "unavailable"
        ? "the chat store did not answer. If this goes on, restart Arc"
        : "its stored record names another pool than this job was given. If this goes on, start a new chat";
  return new Error(`the chat's own account pool could not be read: ${fix}`);
}

/**
 * Throws when a chat's own pool is not known, for a side job (a topic label, a spoken summary) about to pay from the
 * pool its caller read. The ordinary row read answers a failed read as "no row", and the job would then pay from the
 * agent's, the project's or the Default Pool. Only a caller that saw no pool is checked, by a strict read.
 */
export function assertSessionPoolKnown(params: {
  cfg: PlayerOneConfig;
  sessionKey: string | undefined;
  /** The pool on the row as the caller read it. */
  poolId: string | undefined;
}): void {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey || params.poolId?.trim()) {
    return;
  }
  const row = readSessionRowStrict(params.cfg, sessionKey);
  if (row.state === "missing" || (row.state === "found" && !row.entry.poolId?.trim())) {
    return;
  }
  throw poolNotKnown(row.state);
}

/**
 * Throws unless the pool handed on is the one on the chat's own row, for a job whose caller may hold an older row stored
 * under another spelling of the chat's key (the memory file name at a reset). The row under the chat's key is always
 * read, strictly, whether or not a pool was handed on. With no row under that key, the row handed on is the chat's own.
 */
export function assertSessionPoolIsOwn(params: {
  cfg: PlayerOneConfig;
  sessionKey: string | undefined;
  /** The pool on the row as the caller read it. */
  poolId: string | undefined;
}): void {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    return;
  }
  const row = readSessionRowStrict(params.cfg, sessionKey);
  if (row.state === "missing") {
    return;
  }
  if (row.state === "found" && normalizePoolRuleRef(row.entry.poolId) === normalizePoolRuleRef(params.poolId)) {
    return;
  }
  throw poolNotKnown(row.state);
}
