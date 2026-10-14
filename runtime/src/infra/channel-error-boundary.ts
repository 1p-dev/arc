import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { formatUncaughtError } from "./errors.js";

export type ChannelErrorOrigin = "unhandledRejection" | "uncaughtException";

export type ChannelErrorBoundary = {
  channelId: string;
  accountId: string;
  onError: (reason: unknown, origin: ChannelErrorOrigin) => void;
};

const CHANNEL_ERROR_BOUNDARY_KEY: unique symbol = Symbol.for("player-one.channelErrorBoundary");

const channelErrorBoundary = resolveGlobalSingleton<AsyncLocalStorage<ChannelErrorBoundary>>(
  CHANNEL_ERROR_BOUNDARY_KEY,
  () => new AsyncLocalStorage<ChannelErrorBoundary>(),
);

/**
 * Runs a channel account lifecycle inside an async ownership boundary.
 * Timers, sockets and promises created by the channel inherit this scope, so a
 * later process-level error can be attributed to the account that created it.
 */
export function withChannelErrorBoundary<T>(boundary: ChannelErrorBoundary, run: () => T): T {
  return channelErrorBoundary.run(boundary, run);
}

/**
 * Routes a process-level error to its owning channel account when async context
 * is available. Returns false for runtime-owned work or if the boundary itself
 * is broken, preserving the runtime's normal fatal-error policy in both cases.
 */
export function handleScopedChannelError(reason: unknown, origin: ChannelErrorOrigin): boolean {
  const boundary = channelErrorBoundary.getStore();
  if (!boundary) {
    return false;
  }
  try {
    boundary.onError(reason, origin);
    return true;
  } catch (error) {
    console.error(
      `[player-one] Channel error boundary failed (${boundary.channelId}:${boundary.accountId}):`,
      formatUncaughtError(error),
    );
    return false;
  }
}
