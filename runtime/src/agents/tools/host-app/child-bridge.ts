/**
 * Forward runtime termination signals to a spawned child and detach the
 * listeners once the child is gone.
 *
 * Note: gateway-supervised host apps (`supervisor.ts` `defaultSpawn`) no longer
 * attach this immediate `SIGTERM` forwarder, because killing children at
 * `t = 0 ms` severs in-flight turns through a local router before `run-loop.ts`
 * completes `STOP_DRAIN_MS`. Post-drain teardown is owned by `server-close.ts`
 * and `run-loop.ts` via `stopAllHostAppsForGatewayShutdown`.
 *
 * Ported verbatim from runtime/src/process/child-process-bridge.ts -- the
 * plugin is a separate build unit and cannot import runtime internals across
 * the SDK boundary, and this helper has no runtime dependencies.
 */
import type { ChildProcess } from "node:child_process";
import process from "node:process";

export type ChildProcessBridgeOptions = {
  signals?: NodeJS.Signals[];
  onSignal?: (signal: NodeJS.Signals) => void;
};

const defaultSignals: NodeJS.Signals[] =
  process.platform === "win32" ? ["SIGTERM", "SIGINT", "SIGBREAK"] : ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"];

export function attachChildProcessBridge(
  child: ChildProcess,
  { signals = defaultSignals, onSignal }: ChildProcessBridgeOptions = {},
): { detach: () => void } {
  const listeners = new Map<NodeJS.Signals, () => void>();
  for (const signal of signals) {
    const listener = (): void => {
      onSignal?.(signal);
      try {
        child.kill(signal);
      } catch {
        // ignore
      }
    };
    try {
      process.on(signal, listener);
      listeners.set(signal, listener);
    } catch {
      // Unsupported signal on this platform.
    }
  }

  const detach = (): void => {
    for (const [signal, listener] of listeners) {
      process.off(signal, listener);
    }
    listeners.clear();
  };

  child.once("exit", detach);
  child.once("error", detach);

  return { detach };
}
