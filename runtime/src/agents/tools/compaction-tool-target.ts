import type { PlayerOneConfig } from "../../config/config.js";
import { isAcpSessionKey } from "../../sessions/session-key-utils.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import { resolveSubagentController } from "../subagent-control.js";
import { resolveDescendantSubagentTarget } from "../subagent-descendant-target.js";

/**
 * Whose compaction settings the `compaction` tool may read and change
 * (private-repo/1p/plans/session-compaction-strategies/decisions/2026-nov/07-agents.md#may-a-manager-change-the-settings-of-a-session-it-created):
 * the calling session, and any session below it in its own tree, at any
 * depth; no other. The caller must already have positional reach
 * (`inside-turn.ts`), which is checked first.
 *
 * Finding the session grants nothing: the name is turned into a key the way
 * `oc_subagents` turns a kill or steer target into one
 * (`subagent-descendant-target.ts`), and the key is then proved below the
 * caller by the stored `spawnedBy` / `parentSessionKey` links
 * (`isSessionAncestor`), never by the catalogue, a stamp or the key's shape.
 * A session not found and a session outside the tree get the same answer, so
 * the tool tells a caller nothing about sessions it cannot reach.
 */

export type CompactionTarget =
  | { ok: true; key: string }
  | { ok: false; reason: "leaf" | "not_below" | "ambiguous" | "harness"; error: string };

const LEAF =
  "This session cannot act on other sessions: it reads and changes only its own compaction settings. Omit target.";

const notBelow = (named: string) =>
  `No session below you is ${named}: you can read and change only your own settings and those of the sessions below you, by session key or label (oc_subagents list with below shows them).`;

const harness = (key: string) =>
  `${key} is a coding-harness session, which compacts its own context, so these settings do not apply to it.`;

export function resolveCompactionTarget(params: {
  cfg: PlayerOneConfig;
  callerSessionKey: string;
  target: unknown;
}): CompactionTarget {
  const controller = resolveSubagentController({ cfg: params.cfg, agentSessionKey: params.callerSessionKey });
  const own = controller.callerSessionKey;
  const named = typeof params.target === "string" ? params.target.trim() : "";
  if (!named || named === own || named === params.callerSessionKey) {
    return { ok: true, key: own };
  }
  if (controller.controlScope !== "children") {
    return { ok: false, reason: "leaf", error: LEAF };
  }
  const found = resolveDescendantSubagentTarget({ cfg: params.cfg, controllerSessionKey: own, token: named });
  if (found.error) {
    return { ok: false, reason: "ambiguous", error: found.error };
  }
  const key = found.entry?.childSessionKey?.trim();
  if (!key || !isSessionAncestor({ ancestorKey: own, sessionKey: key })) {
    return { ok: false, reason: "not_below", error: notBelow(named) };
  }
  if (isAcpSessionKey(key)) {
    return { ok: false, reason: "harness", error: harness(key) };
  }
  return { ok: true, key };
}
