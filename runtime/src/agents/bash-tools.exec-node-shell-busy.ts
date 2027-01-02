import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { normalizeNodeShellName, type NodeShellName } from "./bash-tools.exec-node-shell-contract.js";

/**
 * Which of this runtime's own commands still has a chat's shell on a paired
 * computer, and where that shell was last seen (1p-dev/sidekick#1).
 *
 * A Sidekick computer keeps one shell per chat and runs one command in it at a
 * time. Every Sidekick released before the busy refusal holds a second command
 * until the first ends: a `yieldMs` or `background` call then dies at the
 * runtime's wait for the start (then ten seconds, now 20 to 30: `START_WAIT_MIN_MS`
 * in `bash-tools.exec-host-node-shell.ts`) as `gateway timeout after 10000ms`,
 * which reads as a passing fault and was retried, and the held command runs on
 * its own once the first one ends, with nobody listening for its result.
 *
 * Every Sidekick ever released gives each distinct `shellSessionKey` its own
 * shell, with no limit on the key's form or the number of keys. So when this
 * runtime knows the chat's shell is busy, the next command goes to a one-off
 * key of its own instead, starting where the chat's shell is, and that key is
 * closed when the command ends. That needs nothing from the computer an old one
 * lacks, which is why it is done here rather than left to the companion.
 *
 * In memory only. A command started before a gateway restart is not known
 * here: a current Sidekick refuses at once with `SIDEKICK_SHELL_BUSY` and the
 * exec path then takes a one-off key, and an older one holds the command as it
 * always did, which the exec path words as what it most likely is.
 */

export const NODE_SHELL_BUSY_CODE = "SIDEKICK_SHELL_BUSY";

/**
 * How long past its own timeout a claim is still believed. The computer ends a
 * run at the timeout it was sent, so a claim older than that and this margin
 * belongs to a run whose exit was lost (the computer went offline mid-run), and
 * keeping it would send every later command in the chat to a one-off shell.
 */
const STALE_MARGIN_MS = 60_000;

/** Chats whose shell's last position is kept; the oldest is forgotten first. */
const MAX_REMEMBERED_SHELLS = 1_000;

/** A run holding a chat's shell, as the result of the next command names it. */
export type NodeShellRunInFlight = {
  runId: string;
  command?: string;
  startedAt?: number;
};

type Claim = NodeShellRunInFlight & { staleAt: number };

/** What the computer last said about a chat's shell, for a one-off shell to start from. */
export type NodeShellLastSeen = {
  cwd?: string;
  shell?: NodeShellName;
};

type BusyState = {
  claims: Map<string, Claim>;
  lastSeen: Map<string, NodeShellLastSeen>;
};

// On globalThis for the reason `infra/node-shell-runs.ts` is: a module the
// plugin loader evaluates twice must still answer from one map.
const state = resolveGlobalSingleton<BusyState>(Symbol.for("player-one.nodeShell.busy.v1"), () => ({
  claims: new Map(),
  lastSeen: new Map(),
}));

function slotOf(nodeId: string, shellSessionKey: string): string {
  return `${nodeId}\u0000${shellSessionKey}`;
}

/** The run this runtime has in flight in that shell, if it has one. */
export function nodeShellRunInFlight(
  nodeId: string,
  shellSessionKey: string,
  now = Date.now(),
): NodeShellRunInFlight | undefined {
  const slot = slotOf(nodeId, shellSessionKey);
  const claim = state.claims.get(slot);
  if (!claim) {
    return undefined;
  }
  if (now >= claim.staleAt) {
    state.claims.delete(slot);
    return undefined;
  }
  return { runId: claim.runId, command: claim.command, startedAt: claim.startedAt };
}

/**
 * Mark the shell as running `runId` until the returned release is called.
 *
 * The caller asks `nodeShellRunInFlight` first and claims with nothing awaited
 * in between, which is what keeps two calls from one chat from both taking the
 * chat's shell. The release only clears this run's own claim.
 */
export function claimNodeShell(params: {
  nodeId: string;
  shellSessionKey: string;
  runId: string;
  command: string;
  timeoutMs: number;
  now?: number;
}): () => void {
  const slot = slotOf(params.nodeId, params.shellSessionKey);
  const startedAt = params.now ?? Date.now();
  state.claims.set(slot, {
    runId: params.runId,
    command: params.command,
    startedAt,
    staleAt: startedAt + params.timeoutMs + STALE_MARGIN_MS,
  });
  return () => {
    if (state.claims.get(slot)?.runId === params.runId) {
      state.claims.delete(slot);
    }
  };
}

/** Keep what the computer reported about the chat's shell, for a one-off shell to start from. */
export function rememberNodeShell(
  nodeId: string,
  shellSessionKey: string,
  seen: { cwd?: string; shell?: string },
): void {
  const slot = slotOf(nodeId, shellSessionKey);
  const previous = state.lastSeen.get(slot) ?? {};
  const next: NodeShellLastSeen = {
    cwd: seen.cwd?.trim() || previous.cwd,
    shell: normalizeNodeShellName(seen.shell) ?? previous.shell,
  };
  // Re-inserted, so the map's order is least recently seen first.
  state.lastSeen.delete(slot);
  state.lastSeen.set(slot, next);
  while (state.lastSeen.size > MAX_REMEMBERED_SHELLS) {
    const oldest = state.lastSeen.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    state.lastSeen.delete(oldest);
  }
}

export function lastSeenNodeShell(nodeId: string, shellSessionKey: string): NodeShellLastSeen {
  return state.lastSeen.get(slotOf(nodeId, shellSessionKey)) ?? {};
}

/**
 * The one-off key a command gets while the chat's shell is busy: the chat's
 * key and the command's own run id, so it is unique, names the chat it belongs
 * to in the computer's log, and is never handed to a second command.
 */
export function oneOffShellKeyFor(shellSessionKey: string, runId: string): string {
  return `${shellSessionKey}#${runId}`;
}

export function resetNodeShellBusyForTests(): void {
  state.claims.clear();
  state.lastSeen.clear();
}
