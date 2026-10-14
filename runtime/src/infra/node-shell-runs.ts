import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * The one place a streamed Sidekick shell run is reachable from.
 *
 * `node.invoke` is request/response: a `shell.run` in `start` mode answers at
 * once and the output arrives afterwards as ordinary node events. The gateway's
 * node-event dispatcher is a switch with no bus behind it, so it needs somewhere
 * to put those chunks, and the exec tool needs somewhere to receive them. This
 * is that seam and nothing more -- no queueing, no persistence, no policy.
 *
 * It is held on `globalThis` for the reason the vault bridges are: the plugin
 * loader can evaluate a module twice, and a second copy of this map would leave
 * the dispatcher writing chunks that the exec tool's registration never sees.
 */
const NODE_SHELL_RUNS_KEY = Symbol.for("player-one.nodeShell.runs");

export type NodeShellRunListener = {
  /** A chunk of output for a run that is still going. */
  onOutput: (stream: "stdout" | "stderr", chunk: string) => void;
  /** The run's final `shell.exit` payload, exactly as the computer sent it. */
  onExit: (payload: unknown) => void;
};

const listeners = resolveGlobalSingleton<Map<string, NodeShellRunListener>>(
  NODE_SHELL_RUNS_KEY,
  () => new Map<string, NodeShellRunListener>(),
);

/** Register a listener for one run id; returns the release. */
export function registerNodeShellRun(runId: string, listener: NodeShellRunListener): () => void {
  const id = runId.trim();
  if (!id) {
    throw new Error("node shell run id is required");
  }
  listeners.set(id, listener);
  return () => {
    if (listeners.get(id) === listener) {
      listeners.delete(id);
    }
  };
}

/** True when the chunk was delivered; false says nothing here owns that run. */
export function deliverNodeShellOutput(runId: string, stream: "stdout" | "stderr", chunk: string): boolean {
  const listener = listeners.get(runId.trim());
  if (!listener || !chunk) {
    return false;
  }
  listener.onOutput(stream, chunk);
  return true;
}

/** True when the exit was delivered; false says nothing here owns that run. */
export function deliverNodeShellExit(runId: string, payload: unknown): boolean {
  const listener = listeners.get(runId.trim());
  if (!listener) {
    return false;
  }
  listener.onExit(payload);
  return true;
}

export function resetNodeShellRunsForTests(): void {
  listeners.clear();
}
