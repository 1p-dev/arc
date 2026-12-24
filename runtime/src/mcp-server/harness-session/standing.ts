/**
 * Whether a harness session's credential still speaks for a session that
 * stands, read at every use rather than trusted from the mint.
 *
 * The manager revokes a credential when it closes the session's runtime
 * (`credential.ts`), so this is the backstop for the ways a session can stop
 * standing without passing there: its row deleted, its ACP state cleared or
 * given to another harness, its starter changed (or given one it was minted
 * without), its agent no longer running on that harness (its `agent_harness`
 * row changed or gone, read through `acpPolicyHarnessOf`), ACP switched off,
 * or its harness taken off the allowed list. A "no" revokes the credential, so
 * later calls are refused as ended.
 */

import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import { isOrdinaryAgentAuthorizedForHarnessTarget } from "../../agents/agent-harness/ordinary-eligibility.js";
import {
  acpPolicyHarnessOf,
  isAcpAgentAllowedByPolicy,
  isAcpEnabledByPolicy,
} from "../../agents/harness-permissions/index.js";
import { isHarnessId } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { cleanTagLabel } from "../../sessions/session-label.js";
import { leadKeyOf } from "../../sessions/session-lineage.js";
import { readSessionTarget } from "../../sessions/session-target.js";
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
    /** The harness an agent runs on, from its own record (`acpPolicyHarnessOf`). */
    harnessOf?: (agentId: string) => string;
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
  const harness = principal.agent.trim().toLowerCase();
  if (entry.acp.agent?.trim().toLowerCase() !== harness) {
    return { ok: false, reason: "session_gone" };
  }
  const target = readSessionTarget({ sessionKey: principal.sessionKey, entry });
  if (target.status === "invalid") {
    return { ok: false, reason: "session_gone" };
  }
  const validHarnessTarget = target.status === "valid" ? target.target : undefined;
  if (validHarnessTarget && validHarnessTarget.kind !== "harness") {
    return { ok: false, reason: "session_gone" };
  }
  const cfg = (deps.loadConfig ?? loadConfig)();
  const agentHarness = (deps.harnessOf ?? acpPolicyHarnessOf)(principal.agentId).trim().toLowerCase();
  if (validHarnessTarget) {
    if (validHarnessTarget.harness.trim().toLowerCase() !== harness) {
      return { ok: false, reason: "session_gone" };
    }
    if (!isHarnessId(agentHarness)) {
      const ordinaryAllowed =
        deps.harnessOf === undefined &&
        isOrdinaryAgentAuthorizedForHarnessTarget({
          agentId: principal.agentId,
          harness: validHarnessTarget.harness,
          placeKind: validHarnessTarget.place.kind,
          ...(validHarnessTarget.place.kind === "sidekick" ? { nodeId: validHarnessTarget.place.nodeId } : {}),
          cfg,
        });
      if (!ordinaryAllowed) {
        return { ok: false, reason: "harness_off" };
      }
    }
  } else if (agentHarness !== harness) {
    return { ok: false, reason: "harness_off" };
  }
  if (!isAcpEnabledByPolicy(cfg) || !isAcpAgentAllowedByPolicy(cfg, principal.agent)) {
    return { ok: false, reason: "harness_off" };
  }
  return { ok: true, displayName: harnessSessionDisplayName(principal.sessionKey, entry.label) };
}
