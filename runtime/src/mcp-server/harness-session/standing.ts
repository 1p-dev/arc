/**
 * Whether a harness session's credential still speaks for a session that
 * stands, read at every use rather than trusted from the mint.
 *
 * The manager revokes a credential when it closes the session's runtime
 * (`credential.ts`), so this is the backstop for the ways a session can stop
 * standing without passing there: its row deleted, its ACP state cleared or
 * given to another harness, its starter changed, ACP switched off, or its
 * harness taken off the allowed list. A "no" revokes the credential, so later
 * calls are refused as ended.
 */

import { isAcpAgentAllowedByPolicy, isAcpEnabledByPolicy } from "../../acp/policy.js";
import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { cleanTagLabel } from "../../sessions/session-label.js";
import { leadKeyOf } from "../../sessions/session-lineage.js";
import type { HarnessSessionPrincipal } from "./credential.js";

/**
 * The session a harness session answers to: its lead (`leadKeyOf`), the
 * session that started it until a move gives it another manager.
 */
export function harnessSessionStarter(entry: SessionEntry | undefined): string | undefined {
  return leadKeyOf(entry) ?? undefined;
}

/**
 * A session label as a harness tag may quote it (`cleanTagLabel`, which every
 * tag naming a session by its label shares).
 */
export const cleanHarnessTagLabel = cleanTagLabel;

/**
 * The name the starter sees the harness session by: its key, which is also
 * the route to answer it (a teammate send to that key), led by its label when
 * it has one; the tag quotes it either way.
 */
export function harnessSessionDisplayName(sessionKey: string, label: string | undefined): string {
  const clean = cleanHarnessTagLabel(label);
  return clean ? `${clean} (${sessionKey})` : sessionKey;
}

export type HarnessSessionStanding =
  | { ok: true; displayName: string }
  | { ok: false; reason: "session_gone" | "starter_changed" | "harness_off" };

export function readHarnessSessionStanding(
  principal: HarnessSessionPrincipal,
  deps: {
    readEntry?: (sessionKey: string) => SessionEntry | undefined;
    loadConfig?: () => PlayerOneConfig;
  } = {},
): HarnessSessionStanding {
  const readEntry = deps.readEntry ?? ((sessionKey: string) => readAcpSessionEntry({ sessionKey })?.entry);
  const entry = readEntry(principal.sessionKey);
  if (!entry?.acp) {
    return { ok: false, reason: "session_gone" };
  }
  if (harnessSessionStarter(entry) !== principal.starterSessionKey) {
    return { ok: false, reason: "starter_changed" };
  }
  if (entry.acp.agent?.trim().toLowerCase() !== principal.agent.trim().toLowerCase()) {
    return { ok: false, reason: "session_gone" };
  }
  const cfg = (deps.loadConfig ?? loadConfig)();
  if (!isAcpEnabledByPolicy(cfg) || !isAcpAgentAllowedByPolicy(cfg, principal.agent)) {
    return { ok: false, reason: "harness_off" };
  }
  return { ok: true, displayName: harnessSessionDisplayName(principal.sessionKey, entry.label) };
}
