/**
 * Exact file read grants carried by one queued turn (for example, an operator's
 * Inbox reply whose turn runs with an outside origin).
 *
 * Kept as a dependency-free leaf so session-input, command, runner, gateway, and
 * outside-turn-gate modules share one type without pulling in workspace or gateway
 * layers.
 */

/** Durable reference persisted on a queued session-input row and re-verified at turn start. */
export type InboundFileReadGrantRef = {
  workspaceId: string;
  path: string;
};

/** Re-verified, turn-scoped file read grant resolved right before the run starts. */
export type VerifiedInboundFileReadGrant = {
  workspaceId: string;
  /** Canonical realpath of the workspace root. */
  workspaceRoot: string;
  /** Canonical workspace-relative POSIX path inside `workspaceRoot`. */
  relativePath: string;
  /** Canonical realpath of the regular file. */
  realPath: string;
};
