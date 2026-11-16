import type { SubagentTargetResolution } from "../auto-reply/reply/subagents-utils.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { isWellFormedSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import {
  isSessionAncestor,
  listSessionsProvenBelow,
  MAX_SUBTREE_DEPTH,
  type SessionTreeNode,
} from "../sessions/session-subtree.js";
import { buildSpawnedSessionRunView, resolveSessionEntryForKey } from "./subagent-control.js";
import { getSubagentRunByChildSessionKey } from "./subagent-registry.js";

/**
 * A kill or steer target further down than this session's own children
 * (arc, authority by position), for when the run list has no match.
 *
 * Finding a target grants nothing. The resolved run goes through the same
 * kill and steer paths, whose ownership check proves the controller is above
 * it by the stored links (`ensureControllerOwnsRun`). This only turns what
 * the model named into the run it meant: an exact session key, or a label or
 * title that names exactly one session below, every candidate proved below by
 * the stored links before it is offered.
 */

/** The most sessions a name is matched against. */
const MAX_TARGET_CANDIDATES = 1000;

function matchesName(node: SessionTreeNode, name: string): boolean {
  const folded = name.toLowerCase();
  return node.label?.toLowerCase() === folded || node.title?.toLowerCase() === folded;
}

export function resolveDescendantSubagentTarget(params: {
  cfg: PlayerOneConfig;
  controllerSessionKey: string;
  token: string;
}): SubagentTargetResolution {
  const token = params.token.trim();
  if (!token) {
    return {};
  }
  const below = listSessionsProvenBelow({
    sessionKey: params.controllerSessionKey,
    maxDepth: MAX_SUBTREE_DEPTH,
    limit: MAX_TARGET_CANDIDATES,
  }).nodes;
  let key = below.find((node) => node.key === token)?.key;
  if (!key) {
    const named = below.filter((node) => matchesName(node, token));
    if (named.length > 1) {
      return {
        error: `More than one session below has the name ${token}: name one by its session key (${named
          .slice(0, 3)
          .map((node) => node.key)
          .join(", ")}).`,
      };
    }
    key = named[0]?.key;
  }
  // A key the catalogue has not listed yet is taken only once the stored links
  // prove it below. Not left to the ownership check: a view built from the
  // target's own stored spawner would meet its shortcut (owner = controller)
  // and pass a cycle pair, or a scheduled run lineage files as a root of its
  // own (adversarial review of lane A, finding 7).
  if (
    !key &&
    isWellFormedSessionKey(token) &&
    parseAgentSessionKey(token) &&
    isSessionAncestor({ ancestorKey: params.controllerSessionKey, sessionKey: token })
  ) {
    key = token;
  }
  if (!key) {
    return {};
  }
  const run = getSubagentRunByChildSessionKey(key);
  if (run) {
    return { entry: run };
  }
  const entry: SessionEntry | undefined = resolveSessionEntryForKey({
    cfg: params.cfg,
    key,
    cache: new Map(),
  }).entry;
  if (!entry?.sessionId) {
    return {};
  }
  const parent = leadKeyOf(entry);
  if (!parent) {
    // A session with no stored parent is a root: nothing is above it.
    return {};
  }
  return {
    entry: buildSpawnedSessionRunView({
      childSessionKey: key,
      controllerSessionKey: parent,
      entry: { ...entry, sessionId: entry.sessionId },
    }),
  };
}
