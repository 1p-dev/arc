/**
 * Channel-adapter provider reconciler.
 *
 * Reads the OpenClaw channel configuration (~/.openclaw/openclaw.json
 * `channels.<channelId>.accounts.<accountId>`) and the in-memory
 * adapter registry (`listOperatorChannelAdapters`) and upserts a
 * `flow_providers` row for every enabled (channel, account) pair.
 *
 * This is the "channels-as-providers" unification — channel adapters
 * become first-class entries in `flow_providers` so they appear in the
 * Triggers / Providers UI and share the same RPC surface as
 * compiled-artifact providers (cron, poller, webhook, IMAP, listener).
 *
 * Lifecycle:
 *   - Runs at plugin startup (after adapters register).
 *   - Runs on a 60s tick (cheap; one config-file read + a small set
 *     of upserts).
 *   - Runs on demand at the top of `flow.providers.list` and
 *     `flow.providers.get` so a UI refresh always sees current state.
 *
 * Channel-adapter providers use a sentinel workspaceId of "*" because
 * channels are workspace-agnostic — the same Telegram bot is available
 * to every workspace's flows. `listFlowProviders` is updated to OR
 * the requested workspaceId with "*" so the synthetic rows surface
 * regardless of the workspace filter.
 */

import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  listFlowProvidersByManagedBy,
  setFlowProviderState,
  upsertChannelAdapterProvider,
  type FlowProvider,
} from "./flowProviderRegistry.js";
import { listOperatorChannelAdapters } from "./operatorChannel.js";

const OPENCLAW_DIR = path.join(os.homedir(), ".openclaw");
const CONFIG_PATH = path.join(OPENCLAW_DIR, "openclaw.json");
const CHANNEL_PROVIDER_WORKSPACE_ID = "*";
const RECONCILE_INTERVAL_MS = 60_000;

let _timer: NodeJS.Timeout | null = null;
let _running = false;

function readOpenClawConfig(): Record<string, unknown> | null {
  try {
    const raw = fsSync.readFileSync(CONFIG_PATH, "utf-8");
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const PROVIDER_ID_PREFIX = "channel-message-";

interface ChannelAdapterTarget {
  channelId: string;
  accountId: string;
}

/**
 * Parse a `channel-message-<channelId>-<accountId>` provider id back
 * into its parts. Channel ids are short (telegram, slack, whatsapp,
 * email, …) and never contain `-`; account ids are operator-chosen and
 * may contain `-`. So the first segment after the prefix is the
 * channel and the rest is the account id.
 */
export function parseChannelAdapterProviderId(providerId: string): ChannelAdapterTarget | null {
  if (!providerId.startsWith(PROVIDER_ID_PREFIX)) return null;
  const rest = providerId.slice(PROVIDER_ID_PREFIX.length);
  const dash = rest.indexOf("-");
  if (dash < 0) return null;
  const channelId = rest.slice(0, dash);
  const accountId = rest.slice(dash + 1);
  if (!channelId || !accountId) return null;
  return { channelId, accountId };
}

/**
 * Flip the `enabled` flag for a channel adapter directly in
 * openclaw.json, then trigger an immediate reconcile so the
 * `flow_providers` row reflects the change without waiting for the
 * 60-second tick. Synchronous read-modify-write — same pattern as
 * `operator-channel-config` and `setup-operator-channel`. The race
 * window with concurrent writes is the same as today's tools.
 *
 * For accounts represented under `channels.<id>.accounts.<accountId>`,
 * flips the per-account `enabled`. For single-instance channels (no
 * `accounts` block; reconciler synthesises a "default" accountId),
 * flips the channel-level `enabled`.
 */
export function setChannelAdapterEnabled(target: ChannelAdapterTarget, enabled: boolean): void {
  const raw = fsSync.readFileSync(CONFIG_PATH, "utf-8");
  const config = JSON.parse(raw) as Record<string, unknown>;
  const channels = isPlainObject(config.channels) ? config.channels : (config.channels = {} as Record<string, unknown>);
  const channelValueRaw = channels[target.channelId];
  const channelValue: Record<string, unknown> | null = isPlainObject(channelValueRaw) ? channelValueRaw : null;
  if (!channelValue) {
    throw new Error(`channel "${target.channelId}" not found in openclaw.json`);
  }
  const accountsRaw = channelValue.accounts;
  const accounts: Record<string, unknown> | null = isPlainObject(accountsRaw) ? accountsRaw : null;
  if (accounts && isPlainObject(accounts[target.accountId])) {
    (accounts[target.accountId] as Record<string, unknown>).enabled = enabled;
  } else if (target.accountId === "default") {
    channelValue.enabled = enabled;
  } else {
    throw new Error(`channel account "${target.channelId}/${target.accountId}" not found in openclaw.json`);
  }
  fsSync.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ChannelAccountSpec {
  channelId: string;
  accountId: string;
  enabled: boolean;
  metadata: Record<string, unknown>;
}

/**
 * Walk the `channels.<channelId>.accounts.<accountId>` tree in
 * openclaw.json. Falls back to a single synthetic account when a
 * channel has no `accounts` block.
 */
function enumerateChannelAccounts(config: Record<string, unknown>): ChannelAccountSpec[] {
  const channels = isPlainObject(config.channels) ? config.channels : {};
  const out: ChannelAccountSpec[] = [];
  for (const [channelId, channelValue] of Object.entries(channels)) {
    if (!isPlainObject(channelValue)) continue;
    if (channelId === "in-app") continue; // not a flow-trigger source
    const enabled = channelValue.enabled !== false; // default true
    const accounts = isPlainObject(channelValue.accounts) ? channelValue.accounts : null;
    if (accounts) {
      for (const [accountId, accountValue] of Object.entries(accounts)) {
        if (!isPlainObject(accountValue)) continue;
        const acctEnabled = enabled && accountValue.enabled !== false;
        out.push({
          channelId,
          accountId,
          enabled: acctEnabled,
          metadata: accountValue,
        });
      }
    } else {
      // Channels without per-account config (rare; some adapters are
      // single-instance). Use "default" as the account id.
      out.push({
        channelId,
        accountId: "default",
        enabled,
        metadata: channelValue,
      });
    }
  }
  return out;
}

function buildProviderRow(spec: ChannelAccountSpec, adapterEnabled: boolean): FlowProvider {
  const id = `channel-message-${spec.channelId}-${spec.accountId}`;
  const name = spec.accountId === "default"
    ? `${spec.channelId}-channel`
    : `${spec.channelId}-${spec.accountId}-channel`;
  const live = spec.enabled && adapterEnabled;
  const now = new Date().toISOString();
  // Strip secrets/tokens from metadata before storing — manifestJson
  // is operator-visible and we don't want bot tokens leaking into the
  // provider list response.
  const safeMetadata = stripSensitive(spec.metadata);
  return {
    id,
    workspaceId: CHANNEL_PROVIDER_WORKSPACE_ID,
    name,
    description: `OpenClaw ${spec.channelId} channel adapter (account: ${spec.accountId}). Emits channel.message events for inbound messages.`,
    path: `(channel-adapter: ${spec.channelId}/${spec.accountId})`,
    kind: "channel-message",
    state: live ? "active" : "disabled",
    manifestHash: "channel-adapter",
    manifest: {
      synthetic: false,
      managedBy: "channel-adapter",
      channel: spec.channelId,
      accountId: spec.accountId,
      eventTypes: ["channel.message"],
      metadata: safeMetadata,
    },
    artifact: undefined,
    createdAt: now,
    updatedAt: now,
    approvedAt: live ? now : null,
    approvedBy: live ? "channel-adapter" : null,
    lastError: null,
    managedBy: "channel-adapter",
  };
}

const SECRET_KEY_HINT = /(token|secret|password|passwd|key|apikey|api_key|bearer)/i;

function stripSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSensitive);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_HINT.test(k)) {
      out[k] = "[redacted]";
    } else if (isPlainObject(v) || Array.isArray(v)) {
      out[k] = stripSensitive(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * One-shot reconcile pass. Idempotent. Safe to call concurrently
 * (the upsert uses ON CONFLICT DO UPDATE).
 */
export function reconcileChannelProvidersOnce(): void {
  if (_running) return;
  _running = true;
  try {
    const config = readOpenClawConfig();
    const adapters = listOperatorChannelAdapters();
    const adapterEnabled = new Map<string, boolean>();
    for (const a of adapters) {
      try { adapterEnabled.set(a.id, a.enabled()); } catch { adapterEnabled.set(a.id, false); }
    }

    const desiredIds = new Set<string>();
    if (config) {
      const specs = enumerateChannelAccounts(config);
      for (const spec of specs) {
        const adapterIsLive = adapterEnabled.get(spec.channelId) ?? false;
        const row = buildProviderRow(spec, adapterIsLive);
        desiredIds.add(row.id);
        upsertChannelAdapterProvider(row);
      }
    }

    // Soft-disable any channel-adapter rows that are no longer in the
    // config (operator removed an account, etc.). We don't delete; the
    // history of trigger fires keeps pointing at a recognisable row.
    const existing = listFlowProvidersByManagedBy("channel-adapter");
    for (const row of existing) {
      if (!desiredIds.has(row.id) && row.state !== "disabled") {
        setFlowProviderState({
          providerId: row.id,
          state: "disabled",
          approvedBy: "channel-adapter",
          lastError: "Channel adapter no longer present in openclaw.json",
        });
      }
    }
  } finally {
    _running = false;
  }
}

/**
 * Start the periodic reconciler. Idempotent: re-calling has no
 * effect. The plugin SDK doesn't currently expose a teardown hook
 * we'd need to clear this — gateway restart is the only stop event,
 * which clears the timer naturally with the process.
 */
export function startChannelProviderReconciler(): void {
  reconcileChannelProvidersOnce();
  if (_timer) return;
  _timer = setInterval(() => {
    try { reconcileChannelProvidersOnce(); } catch { /* swallowed */ }
  }, RECONCILE_INTERVAL_MS);
  // Don't keep the process alive purely for this tick.
  if (typeof _timer.unref === "function") _timer.unref();
}

/** For tests and graceful teardown. */
export function stopChannelProviderReconciler(): void {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
}
