import { isRestoreHoldActive } from "../backup/restore-roots.js";
import { resolveChannelDefaultAccountId } from "../channels/plugins/helpers.js";
import { type ChannelId, getChannelPlugin, listChannelPlugins } from "../channels/plugins/index.js";
import type { ChannelAccountSnapshot } from "../channels/plugins/types.js";
import type { PlayerOneConfig } from "../config/config.js";
import { type BackoffPolicy, computeBackoff, sleepWithAbort } from "../infra/backoff.js";
import { type ChannelErrorOrigin, withChannelErrorBoundary } from "../infra/channel-error-boundary.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resetDirectoryCache } from "../infra/outbound/target-resolver.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { resolveAccountEntry, resolveNormalizedAccountEntry } from "../routing/account-lookup.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId, normalizeOptionalAccountId } from "../routing/session-key.js";
import type { RuntimeEnv } from "../runtime.js";
import {
  CHANNEL_PLUGIN_ERROR_HEALTH_STATE,
  CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE,
  MAX_CHANNEL_RESTART_ATTEMPTS,
  describeTerminalChannelRecovery,
  isTerminalChannelHealthState,
} from "./channel-health-policy.js";

const CHANNEL_RESTART_POLICY: BackoffPolicy = {
  initialMs: 5_000,
  maxMs: 5 * 60_000,
  factor: 2,
  jitter: 0.1,
};
export type ChannelRuntimeSnapshot = {
  channels: Partial<Record<ChannelId, ChannelAccountSnapshot>>;
  channelAccounts: Partial<Record<ChannelId, Record<string, ChannelAccountSnapshot>>>;
};

type SubsystemLogger = ReturnType<typeof createSubsystemLogger>;

type ChannelRuntimeStore = {
  aborts: Map<string, AbortController>;
  starting: Map<string, Promise<void>>;
  tasks: Map<string, Promise<unknown>>;
  runtimes: Map<string, ChannelAccountSnapshot>;
};

type HealthMonitorConfig = {
  healthMonitor?: {
    enabled?: boolean;
  };
};

type ChannelHealthMonitorConfig = HealthMonitorConfig & {
  accounts?: Record<string, HealthMonitorConfig>;
};

function createRuntimeStore(): ChannelRuntimeStore {
  return {
    aborts: new Map(),
    starting: new Map(),
    tasks: new Map(),
    runtimes: new Map(),
  };
}

function isAccountEnabled(account: unknown): boolean {
  if (!account || typeof account !== "object") {
    return true;
  }
  const enabled = (account as { enabled?: boolean }).enabled;
  return enabled !== false;
}

function isRawAccountEnabled(cfg: PlayerOneConfig, channelId: ChannelId, accountId: string): boolean {
  const channelConfig = cfg.channels?.[channelId] as
    | { enabled?: boolean; accounts?: Record<string, { enabled?: boolean }> }
    | undefined;
  const directAccountConfig = resolveAccountEntry(channelConfig?.accounts, accountId);
  const normalizedAccountId = normalizeOptionalAccountId(accountId);
  const accountConfig =
    directAccountConfig ??
    (normalizedAccountId
      ? resolveNormalizedAccountEntry(channelConfig?.accounts, normalizedAccountId, normalizeAccountId)
      : undefined);
  return channelConfig?.enabled !== false && accountConfig?.enabled !== false;
}

function resolveDefaultRuntime(channelId: ChannelId): ChannelAccountSnapshot {
  const plugin = getChannelPlugin(channelId);
  return plugin?.status?.defaultRuntime ?? { accountId: DEFAULT_ACCOUNT_ID };
}

function cloneDefaultRuntime(channelId: ChannelId, accountId: string): ChannelAccountSnapshot {
  return { ...resolveDefaultRuntime(channelId), accountId };
}

type ChannelManagerOptions = {
  loadConfig: () => PlayerOneConfig;
  channelLogs: Record<ChannelId, SubsystemLogger>;
  channelRuntimeEnvs: Record<ChannelId, RuntimeEnv>;
  /**
   * Optional channel runtime helpers for external channel plugins.
   *
   * When provided, this value is passed to all channel plugins via the
   * `channelRuntime` field in `ChannelGatewayContext`, enabling external
   * plugins to access advanced Plugin SDK features (AI dispatch, routing,
   * text processing, etc.).
   *
   * Built-in channels (slack, discord, telegram) typically don't use this
   * because they can directly import internal modules from the monorepo.
   *
   * This field is optional - omitting it maintains backward compatibility
   * with existing channels.
   *
   * @example
   * ```typescript
   * import { createPluginRuntime } from "../plugins/runtime/index.js";
   *
   * const channelManager = createChannelManager({
   *   loadConfig,
   *   channelLogs,
   *   channelRuntimeEnvs,
   *   channelRuntime: createPluginRuntime().channel,
   * });
   * ```
   *
   * @since Plugin SDK 2026.2.19
   * @see {@link ChannelGatewayContext.channelRuntime}
   */
  channelRuntime?: PluginRuntime["channel"];
  /**
   * Lazily resolves optional channel runtime helpers for external channel plugins.
   *
   * Use this when the caller wants to avoid instantiating the full plugin channel
   * runtime during gateway startup. The manager only needs the runtime surface once
   * a channel account actually starts.
   */
  resolveChannelRuntime?: () => PluginRuntime["channel"];
};

type StartChannelOptions = {
  preserveRestartAttempts?: boolean;
  preserveManualStop?: boolean;
};

export type ChannelManager = {
  getRuntimeSnapshot: () => ChannelRuntimeSnapshot;
  startChannels: () => Promise<void>;
  startChannel: (channel: ChannelId, accountId?: string) => Promise<void>;
  stopChannel: (channel: ChannelId, accountId?: string) => Promise<void>;
  markChannelLoggedOut: (channelId: ChannelId, cleared: boolean, accountId?: string) => void;
  isManuallyStopped: (channelId: ChannelId, accountId: string) => boolean;
  markChannelRestartExhausted: (channelId: ChannelId, accountId: string, diagnostic?: string) => void;
  isHealthMonitorEnabled: (channelId: ChannelId, accountId: string) => boolean;
};

// Channel docking: lifecycle hooks (`plugin.gateway`) flow through this manager.
export function createChannelManager(opts: ChannelManagerOptions): ChannelManager {
  const { loadConfig, channelLogs, channelRuntimeEnvs, channelRuntime, resolveChannelRuntime } = opts;

  const channelStores = new Map<ChannelId, ChannelRuntimeStore>();
  // Tracks restart attempts per channel:account. Reset on successful start.
  const restartAttempts = new Map<string, number>();
  // Tracks accounts that were manually stopped so we don't auto-restart them.
  const manuallyStopped = new Set<string>();

  const restartKey = (channelId: ChannelId, accountId: string) => `${channelId}:${accountId}`;

  const resolveAccountHealthMonitorOverride = (
    channelConfig: ChannelHealthMonitorConfig | undefined,
    accountId: string,
  ): boolean | undefined => {
    if (!channelConfig?.accounts) {
      return undefined;
    }
    const direct = resolveAccountEntry(channelConfig.accounts, accountId);
    if (typeof direct?.healthMonitor?.enabled === "boolean") {
      return direct.healthMonitor.enabled;
    }

    const normalizedAccountId = normalizeOptionalAccountId(accountId);
    if (!normalizedAccountId) {
      return undefined;
    }
    const match = resolveNormalizedAccountEntry(channelConfig.accounts, normalizedAccountId, normalizeAccountId);
    if (typeof match?.healthMonitor?.enabled !== "boolean") {
      return undefined;
    }
    return match.healthMonitor.enabled;
  };

  const isHealthMonitorEnabled = (channelId: ChannelId, accountId: string): boolean => {
    const cfg = loadConfig();
    const channelConfig = cfg.channels?.[channelId] as ChannelHealthMonitorConfig | undefined;
    const accountOverride = resolveAccountHealthMonitorOverride(channelConfig, accountId);
    const channelOverride = channelConfig?.healthMonitor?.enabled;

    if (typeof accountOverride === "boolean") {
      return accountOverride;
    }

    if (typeof channelOverride === "boolean") {
      return channelOverride;
    }

    const plugin = getChannelPlugin(channelId);
    if (!plugin) {
      return true;
    }
    try {
      // Probe only: health-monitor config is read directly from raw channel config above.
      // This call exists solely to fail closed if resolver-side config loading is broken.
      plugin.config.resolveAccount(cfg, accountId);
    } catch (err) {
      channelLogs[channelId].warn?.(
        `[${channelId}:${accountId}] health-monitor: failed to resolve account; skipping monitor (${formatErrorMessage(err)})`,
      );
      return false;
    }

    return true;
  };

  const getStore = (channelId: ChannelId): ChannelRuntimeStore => {
    const existing = channelStores.get(channelId);
    if (existing) {
      return existing;
    }
    const next = createRuntimeStore();
    channelStores.set(channelId, next);
    return next;
  };

  const getRuntime = (channelId: ChannelId, accountId: string): ChannelAccountSnapshot => {
    const store = getStore(channelId);
    return store.runtimes.get(accountId) ?? cloneDefaultRuntime(channelId, accountId);
  };

  const setRuntime = (
    channelId: ChannelId,
    accountId: string,
    patch: ChannelAccountSnapshot,
  ): ChannelAccountSnapshot => {
    const store = getStore(channelId);
    const current = getRuntime(channelId, accountId);
    const next = { ...current, ...patch, accountId };
    store.runtimes.set(accountId, next);
    return next;
  };

  /**
   * Tell the channel it has just been parked, so an operator-facing channel can
   * say so where the operator will see it. Fire-and-forget: a notice that fails
   * must never keep the account from being marked, and must never surface as an
   * unhandled rejection.
   */
  const notifyRestartExhausted = (channelId: ChannelId, accountId: string, diagnostic: string): void => {
    const plugin = getChannelPlugin(channelId);
    const notify = plugin?.gateway?.notifyRestartExhausted;
    if (!notify) {
      return;
    }
    try {
      const cfg = loadConfig();
      const account = plugin.config.resolveAccount(cfg, accountId);
      void Promise.resolve(notify({ cfg, accountId, account, diagnostic })).catch((err) => {
        channelLogs[channelId].warn?.(`[${accountId}] restart-exhausted notice failed: ${formatErrorMessage(err)}`);
      });
    } catch (err) {
      channelLogs[channelId].warn?.(`[${accountId}] restart-exhausted notice skipped: ${formatErrorMessage(err)}`);
    }
  };

  const markChannelRestartExhausted = (channelId: ChannelId, accountId: string, diagnostic?: string): void => {
    const rKey = restartKey(channelId, accountId);
    const current = getRuntime(channelId, accountId);
    const currentDiagnostic =
      typeof current.lastError === "string" && current.lastError.trim() ? current.lastError : undefined;
    const alreadyExhausted = current.healthState === CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE;
    const resolvedDiagnostic =
      (typeof diagnostic === "string" && diagnostic.trim() ? diagnostic : undefined) ??
      currentDiagnostic ??
      "automatic channel restart attempts exhausted";
    restartAttempts.set(rKey, MAX_CHANNEL_RESTART_ATTEMPTS);
    setRuntime(channelId, accountId, {
      accountId,
      healthState: CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE,
      restartPending: false,
      reconnectAttempts: Math.max(MAX_CHANNEL_RESTART_ATTEMPTS, current.reconnectAttempts ?? 0),
      lastError: resolvedDiagnostic,
    });
    // Once per transition into the parked state: an account already parked has
    // already had its notice, and this is called on every later check cycle.
    if (!alreadyExhausted) {
      notifyRestartExhausted(channelId, accountId, resolvedDiagnostic);
    }
  };

  const getChannelRuntime = (): PluginRuntime["channel"] | undefined => {
    return channelRuntime ?? resolveChannelRuntime?.();
  };

  const startChannelInternal = async (channelId: ChannelId, accountId?: string, opts: StartChannelOptions = {}) => {
    const plugin = getChannelPlugin(channelId);
    const startAccount = plugin?.gateway?.startAccount;
    if (!startAccount) {
      return;
    }
    // A full restore arrives paused: no account starts until Go live, whatever
    // the restored config or environment says (backup/restore-hold.ts).
    if (isRestoreHoldActive()) {
      channelLogs[channelId].info?.(`[${channelId}] not started: the restored instance waits for Go live`);
      return;
    }
    const { preserveRestartAttempts = false, preserveManualStop = false } = opts;
    const cfg = loadConfig();
    resetDirectoryCache({ channel: channelId, accountId });
    const store = getStore(channelId);
    const accountIds = accountId ? [accountId] : plugin.config.listAccountIds(cfg);
    if (accountIds.length === 0) {
      return;
    }

    await Promise.all(
      accountIds.map(async (id) => {
        if (store.tasks.has(id)) {
          // The account already owns a live gateway task, so this start is a
          // no-op. It used to be a SILENT no-op, which is how a health-monitor
          // restart could report "restarting" and change nothing at all, with
          // no line anywhere saying why (mai, 2026-09-13).
          channelLogs[channelId].warn?.(
            `[${id}] start skipped: the account already has a running task; stop it first to restart it`,
          );
          return;
        }
        const existingStart = store.starting.get(id);
        if (existingStart) {
          await existingStart;
          return;
        }

        let resolveStart: (() => void) | undefined;
        const startGate = new Promise<void>((resolve) => {
          resolveStart = resolve;
        });
        store.starting.set(id, startGate);

        // Reserve the account before the first await so overlapping start calls
        // cannot race into duplicate provider boots for the same account.
        const abort = new AbortController();
        store.aborts.set(id, abort);
        let handedOffTask = false;

        try {
          const account = plugin.config.resolveAccount(cfg, id);
          const enabled = plugin.config.isEnabled ? plugin.config.isEnabled(account, cfg) : isAccountEnabled(account);
          if (!enabled) {
            setRuntime(channelId, id, {
              accountId: id,
              enabled: false,
              configured: true,
              running: false,
              restartPending: false,
              lastError: plugin.config.disabledReason?.(account, cfg) ?? "disabled",
            });
            return;
          }

          let configured = true;
          if (plugin.config.isConfigured) {
            configured = await plugin.config.isConfigured(account, cfg);
          }
          if (!configured) {
            const reason = plugin.config.unconfiguredReason?.(account, cfg) ?? "not configured";
            setRuntime(channelId, id, {
              accountId: id,
              enabled: true,
              configured: false,
              running: false,
              restartPending: false,
              lastError: reason,
            });
            channelLogs[channelId].warn?.(`[${channelId}:${id}] channel not started: ${reason}`);
            return;
          }

          const rKey = restartKey(channelId, id);
          if (!preserveManualStop) {
            manuallyStopped.delete(rKey);
          }

          if (abort.signal.aborted || manuallyStopped.has(rKey)) {
            setRuntime(channelId, id, {
              accountId: id,
              running: false,
              restartPending: false,
              lastStopAt: Date.now(),
            });
            return;
          }

          if (!preserveRestartAttempts) {
            restartAttempts.delete(rKey);
          }
          setRuntime(channelId, id, {
            accountId: id,
            enabled: true,
            configured: true,
            running: true,
            restartPending: false,
            lastStartAt: Date.now(),
            lastError: null,
            // An explicit start follows the operator's re-link, plugin update or
            // configuration repair, so it opens a new lifecycle and clears the
            // previous terminal state.
            healthState: undefined,
            reconnectAttempts: preserveRestartAttempts ? (restartAttempts.get(rKey) ?? 0) : 0,
          });

          const log = channelLogs[channelId];
          const resolvedChannelRuntime = getChannelRuntime();
          let signalEscapedError: (error: Error) => void = () => {};
          const escapedError = new Promise<Error>((resolve) => {
            signalEscapedError = resolve;
          });
          let escapedErrorHandled = false;
          const handleEscapedError = (reason: unknown, origin: ChannelErrorOrigin) => {
            if (escapedErrorHandled) {
              return;
            }
            escapedErrorHandled = true;
            const message = `channel plugin ${origin === "uncaughtException" ? "uncaught exception" : "unhandled rejection"}: ${formatErrorMessage(reason)}`;

            // Ignore stale resources from an older lifecycle after an explicit
            // restart, but still claim their process-level error so they cannot
            // take down the replacement account or the runtime.
            if (store.aborts.get(id) !== abort) {
              log.warn?.(`[${id}] suppressed stale ${message}`);
              return;
            }

            setRuntime(channelId, id, {
              accountId: id,
              running: false,
              restartPending: false,
              healthState: CHANNEL_PLUGIN_ERROR_HEALTH_STATE,
              lastError: message,
              lastStopAt: Date.now(),
            });
            log.error?.(`[${id}] ${message}; quarantining this account`);
            signalEscapedError(new Error(message));
            abort.abort(reason);
          };
          const task = withChannelErrorBoundary({ channelId, accountId: id, onError: handleEscapedError }, () =>
            Promise.resolve().then(() =>
              startAccount({
                cfg,
                accountId: id,
                account,
                runtime: channelRuntimeEnvs[channelId],
                abortSignal: abort.signal,
                log,
                getStatus: () => getRuntime(channelId, id),
                setStatus: (next) => setRuntime(channelId, id, next),
                ...(resolvedChannelRuntime ? { channelRuntime: resolvedChannelRuntime } : {}),
              }),
            ),
          );
          const trackedPromise = Promise.race([
            task,
            escapedError.then((error) => {
              throw error;
            }),
          ])
            .then(
              () => {
                if (manuallyStopped.has(rKey) || abort.signal.aborted) {
                  return;
                }
                const current = getRuntime(channelId, id);
                const reportedError =
                  typeof current.lastError === "string" && current.lastError.trim() ? current.lastError : undefined;
                const diagnostic = reportedError ?? "channel stopped without reporting an error";
                if (!reportedError) {
                  setRuntime(channelId, id, { accountId: id, lastError: diagnostic });
                }
                log.warn?.(`[${id}] channel exited: ${diagnostic}`);
              },
              (err) => {
                const message = formatErrorMessage(err);
                const current = getRuntime(channelId, id);
                if (current.healthState !== CHANNEL_PLUGIN_ERROR_HEALTH_STATE) {
                  setRuntime(channelId, id, { accountId: id, lastError: message });
                  log.error?.(`[${id}] channel exited: ${message}`);
                }
              },
            )
            .finally(() => {
              setRuntime(channelId, id, {
                accountId: id,
                running: false,
                lastStopAt: Date.now(),
              });
            })
            .then(async () => {
              if (manuallyStopped.has(rKey)) {
                return;
              }
              // Terminal accounts cannot recover through blind restart. Revoked
              // credentials need a re-link; an escaped plugin error needs a plugin
              // or configuration fix. Explicit start clears the state once the
              // operator has corrected the cause.
              const terminalHealthState = getRuntime(channelId, id).healthState;
              if (isTerminalChannelHealthState(terminalHealthState)) {
                setRuntime(channelId, id, { accountId: id, restartPending: false });
                const recovery = describeTerminalChannelRecovery(terminalHealthState);
                log.warn?.(`[${id}] not auto-restarting (${terminalHealthState}); ${recovery}`);
                return;
              }
              const completedAttempts = restartAttempts.get(rKey) ?? 0;
              if (completedAttempts >= MAX_CHANNEL_RESTART_ATTEMPTS) {
                const diagnostic = getRuntime(channelId, id).lastError ?? undefined;
                markChannelRestartExhausted(channelId, id, diagnostic);
                log.error?.(
                  `[${id}] giving up after ${MAX_CHANNEL_RESTART_ATTEMPTS} restart attempts${diagnostic ? `: ${diagnostic}` : ""}`,
                );
                return;
              }
              const attempt = completedAttempts + 1;
              restartAttempts.set(rKey, attempt);
              const delayMs = computeBackoff(CHANNEL_RESTART_POLICY, attempt);
              log.info?.(
                `[${id}] auto-restart attempt ${attempt}/${MAX_CHANNEL_RESTART_ATTEMPTS} in ${Math.round(delayMs / 1000)}s`,
              );
              setRuntime(channelId, id, {
                accountId: id,
                restartPending: true,
                reconnectAttempts: attempt,
              });
              try {
                await sleepWithAbort(delayMs, abort.signal);
                if (manuallyStopped.has(rKey)) {
                  return;
                }
                if (isTerminalChannelHealthState(getRuntime(channelId, id).healthState)) {
                  setRuntime(channelId, id, { accountId: id, restartPending: false });
                  return;
                }
                if (store.tasks.get(id) === trackedPromise) {
                  store.tasks.delete(id);
                }
                if (store.aborts.get(id) === abort) {
                  store.aborts.delete(id);
                }
                await startChannelInternal(channelId, id, {
                  preserveRestartAttempts: true,
                  preserveManualStop: true,
                });
              } catch {
                // abort or startup failure — next crash will retry
              }
            })
            .finally(() => {
              if (store.tasks.get(id) === trackedPromise) {
                store.tasks.delete(id);
              }
              if (store.aborts.get(id) === abort) {
                store.aborts.delete(id);
              }
            });
          handedOffTask = true;
          store.tasks.set(id, trackedPromise);
        } finally {
          resolveStart?.();
          if (store.starting.get(id) === startGate) {
            store.starting.delete(id);
          }
          if (!handedOffTask && store.aborts.get(id) === abort) {
            store.aborts.delete(id);
          }
        }
      }),
    );
  };

  const startChannel = async (channelId: ChannelId, accountId?: string) => {
    await startChannelInternal(channelId, accountId);
  };

  const stopChannel = async (channelId: ChannelId, accountId?: string) => {
    const plugin = getChannelPlugin(channelId);
    const store = getStore(channelId);
    // Fast path: nothing running and no explicit plugin shutdown hook to run.
    if (!plugin?.gateway?.stopAccount && store.aborts.size === 0 && store.tasks.size === 0) {
      return;
    }
    const cfg = loadConfig();
    const knownIds = new Set<string>([
      ...store.aborts.keys(),
      ...store.starting.keys(),
      ...store.tasks.keys(),
      ...(plugin ? plugin.config.listAccountIds(cfg) : []),
    ]);
    if (accountId) {
      knownIds.clear();
      knownIds.add(accountId);
    }

    const stopHookFailures = await Promise.all(
      Array.from(knownIds.values()).map(async (id) => {
        const abort = store.aborts.get(id);
        const task = store.tasks.get(id);
        if (!abort && !task && !plugin?.gateway?.stopAccount) {
          return;
        }
        manuallyStopped.add(restartKey(channelId, id));
        abort?.abort();
        let stopHookFailure: { error: unknown } | null = null;
        if (plugin?.gateway?.stopAccount) {
          let accountResolution: { ok: true; account: ReturnType<typeof plugin.config.resolveAccount> } | { ok: false };
          try {
            accountResolution = { ok: true, account: plugin.config.resolveAccount(cfg, id) };
          } catch (err) {
            accountResolution = { ok: false };
            // A config reload may have removed this account before shutdown.
            // The aborted long-lived task is still awaited below, so its
            // resources can settle even when no current account object exists.
            channelLogs[channelId].warn?.(`[${id}] account stop hook skipped: ${formatErrorMessage(err)}`);
          }
          if (accountResolution.ok) {
            try {
              const account = accountResolution.account;
              await plugin.gateway.stopAccount({
                cfg,
                accountId: id,
                account,
                runtime: channelRuntimeEnvs[channelId],
                abortSignal: abort?.signal ?? new AbortController().signal,
                log: channelLogs[channelId],
                getStatus: () => getRuntime(channelId, id),
                setStatus: (next) => setRuntime(channelId, id, next),
              });
            } catch (error) {
              stopHookFailure = { error };
            }
          }
        }
        try {
          await task;
        } catch {
          // ignore
        }
        store.aborts.delete(id);
        store.tasks.delete(id);
        setRuntime(channelId, id, {
          accountId: id,
          running: false,
          restartPending: false,
          lastStopAt: Date.now(),
        });
        return stopHookFailure;
      }),
    );
    const stopHookFailure = stopHookFailures.find((failure) => failure != null);
    if (stopHookFailure) {
      throw stopHookFailure.error;
    }
  };

  const startChannels = async () => {
    for (const plugin of listChannelPlugins()) {
      try {
        await startChannel(plugin.id);
      } catch (err) {
        channelLogs[plugin.id].error?.(
          `[${plugin.id}] channel startup failed; continuing with remaining channels: ${formatErrorMessage(err)}`,
        );
      }
    }
  };

  const markChannelLoggedOut = (channelId: ChannelId, cleared: boolean, accountId?: string) => {
    const plugin = getChannelPlugin(channelId);
    if (!plugin) {
      return;
    }
    const cfg = loadConfig();
    const resolvedId =
      accountId ??
      resolveChannelDefaultAccountId({
        plugin,
        cfg,
      });
    const current = getRuntime(channelId, resolvedId);
    const next: ChannelAccountSnapshot = {
      accountId: resolvedId,
      running: false,
      restartPending: false,
      lastError: cleared ? "logged out" : current.lastError,
    };
    if (typeof current.connected === "boolean") {
      next.connected = false;
    }
    setRuntime(channelId, resolvedId, next);
  };

  const getRuntimeSnapshot = (): ChannelRuntimeSnapshot => {
    const cfg = loadConfig();
    const channels: ChannelRuntimeSnapshot["channels"] = {};
    const channelAccounts: ChannelRuntimeSnapshot["channelAccounts"] = {};
    for (const plugin of listChannelPlugins()) {
      const store = getStore(plugin.id);
      // Reading the config is the plugin's code on the operator's file, and
      // either call can throw on a config this runtime did not write. Per
      // account that was already guarded below; the two calls that decide
      // WHICH accounts there are were not, and a throw here escaped the whole
      // snapshot -- which is the Channels page's only status source and the
      // health monitor's only view. On mai (task #91) one wrong-typed field in
      // `channels.nostr` emptied both for every channel.
      let accountIds: string[];
      let defaultAccountId: string;
      try {
        accountIds = plugin.config.listAccountIds(cfg);
        defaultAccountId = resolveChannelDefaultAccountId({
          plugin,
          cfg,
          accountIds,
        });
      } catch (err) {
        const failed = cloneDefaultRuntime(plugin.id, DEFAULT_ACCOUNT_ID);
        failed.enabled = isRawAccountEnabled(cfg, plugin.id, DEFAULT_ACCOUNT_ID);
        failed.configured = false;
        failed.lastError = `account resolution failed: ${formatErrorMessage(err)}`;
        channels[plugin.id] = failed;
        channelAccounts[plugin.id] = {};
        continue;
      }
      const accounts: Record<string, ChannelAccountSnapshot> = {};
      for (const id of accountIds) {
        const current = store.runtimes.get(id) ?? cloneDefaultRuntime(plugin.id, id);
        const next = { ...current, accountId: id };
        try {
          const account = plugin.config.resolveAccount(cfg, id);
          const enabled = plugin.config.isEnabled ? plugin.config.isEnabled(account, cfg) : isAccountEnabled(account);
          const described = plugin.config.describeAccount?.(account, cfg);
          const configured = described?.configured;
          next.enabled = enabled;
          next.configured =
            current.configured === false
              ? false
              : typeof configured === "boolean"
                ? configured
                : (next.configured ?? true);
          if (!next.running) {
            if (!enabled) {
              next.lastError ??= plugin.config.disabledReason?.(account, cfg) ?? "disabled";
            } else if (configured === false) {
              next.lastError ??= plugin.config.unconfiguredReason?.(account, cfg) ?? "not configured";
            }
          }
        } catch (err) {
          next.enabled = isRawAccountEnabled(cfg, plugin.id, id);
          next.configured = false;
          next.lastError = `account resolution failed: ${formatErrorMessage(err)}`;
        }
        accounts[id] = next;
      }
      const defaultAccount = accounts[defaultAccountId] ?? cloneDefaultRuntime(plugin.id, defaultAccountId);
      channels[plugin.id] = defaultAccount;
      channelAccounts[plugin.id] = accounts;
    }
    return { channels, channelAccounts };
  };

  const isManuallyStopped_ = (channelId: ChannelId, accountId: string): boolean => {
    return manuallyStopped.has(restartKey(channelId, accountId));
  };

  return {
    getRuntimeSnapshot,
    startChannels,
    startChannel,
    stopChannel,
    markChannelLoggedOut,
    isManuallyStopped: isManuallyStopped_,
    markChannelRestartExhausted,
    isHealthMonitorEnabled,
  };
}
