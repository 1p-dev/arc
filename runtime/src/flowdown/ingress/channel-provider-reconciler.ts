/**
 * Channel-adapter provider reconciler.
 *
 * Reads the Player One channel configuration (1p.json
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
 *   - Runs every 60s as a job on the gateway's maintenance scheduler
 *     (one synchronous config-file read and parse plus a small set of
 *     upserts, so it must not share a tick with another job).
 *   - Runs on demand at the top of `flow.providers.list` and
 *     `flow.providers.get` so a UI refresh always sees current state.
 *
 * Channel-adapter providers use a sentinel workspaceId of "*" because
 * channels are workspace-agnostic — the same Telegram bot is available
 * to every workspace's flows. `listFlowProviders` is updated to OR
 * the requested workspaceId with "*" so the synthetic rows surface
 * regardless of the workspace filter.
 */

import fsSync from "node:fs";
import { resolvePlayerOneConfigPath as getConfigPath } from "../../canon/paths.js";
import { listOperatorChannelAdapters } from "../../channels/operator/registry.js";
import { mutateConfigFile } from "../../config/mutate.js";
import { registerMaintenanceJob } from "../../gateway/maintenance-scheduler.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { findChannelByAddress } from "../runtime/contacts.js";
import {
  listFlowProvidersByManagedBy,
  setFlowProviderState,
  upsertChannelAdapterProvider,
  type FlowProvider,
} from "../store/provider-registry.js";

const CHANNEL_PROVIDER_WORKSPACE_ID = "*";
const RECONCILE_INTERVAL_MS = 60_000;
/** The reconcile's job on the gateway's maintenance scheduler (#13). */
export const CHANNEL_PROVIDER_RECONCILE_JOB = "channel-provider-reconcile";

const log = createSubsystemLogger("flowdown/channel-providers");

/**
 * ONE reconciler per process, and both fields have to travel together.
 *
 * The plugin loader compiles `player-one/plugin-sdk/*` in a graph of its own, so as
 * module `let`s these split: `flowProviderRuntime.ts` calls
 * `startChannelProviderReconciler()` through the seam while the runtime's own
 * callers reach it directly, and each graph would get its OWN record. The
 * guard that makes start idempotent is per-graph then, so it cannot see the
 * other one -- with the 60-second interval this module used to own, the
 * result was TWO intervals reading `1p.json` and writing the same
 * `flow_providers` rows for ever, with `running` (also per-graph) unable to
 * stop them overlapping. On the maintenance scheduler the second graph's
 * registration would be refused as a duplicate name instead.
 *
 * One record on a global symbol, proved from both graphs by
 * `channel-provider-reconciler.plugin-graph-singleton.test.ts`.
 */
const RECONCILER_KEY = Symbol.for("player-one.flowdown.ingress.channel-provider-reconciler");

type ReconcileSnapshot = {
  configPath: string;
  configSig: string;
  adaptersSig: string;
  dbSig: string;
  dbRef: unknown;
};

type ReconcilerState = {
  /** Takes the reconcile job off the maintenance scheduler; null while it is not on it. */
  unregister: (() => void) | null;
  running: boolean;
  lastSnapshot?: ReconcileSnapshot | null;
};

function reconcilerState(): ReconcilerState {
  return resolveGlobalSingleton<ReconcilerState>(RECONCILER_KEY, () => ({
    unregister: null,
    running: false,
    lastSnapshot: null,
  }));
}

function statConfigSignature(configPath: string): string {
  try {
    const st = fsSync.statSync(configPath);
    return `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`;
  } catch {
    return "missing";
  }
}

function readDbReconcileSignature(db: ReturnType<typeof getOrchestrationDb>): string {
  try {
    const contacts = db.prepare("SELECT COUNT(*) AS c, MAX(rowid) AS m FROM contact_channels").get() as
      | { c?: number; m?: number | null }
      | undefined;
    const providers = db
      .prepare(
        `SELECT GROUP_CONCAT(id || ':' || state || ':' || COALESCE(updatedAt, ''), '|') AS s
         FROM (SELECT id, state, updatedAt FROM flow_providers WHERE managedBy = 'channel-adapter' ORDER BY id)`,
      )
      .get() as { s?: string | null } | undefined;
    const dv = db.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
    return `${contacts?.c ?? 0}:${contacts?.m ?? 0}|${providers?.s ?? ""}|${dv?.data_version ?? 0}`;
  } catch {
    return "";
  }
}

function readPlayerOneConfig(configPath = getConfigPath()): Record<string, unknown> | null {
  try {
    const raw = fsSync.readFileSync(configPath, "utf-8");
    if (!raw.trim()) {
      return null;
    }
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
  if (!providerId.startsWith(PROVIDER_ID_PREFIX)) {
    return null;
  }
  const rest = providerId.slice(PROVIDER_ID_PREFIX.length);
  const dash = rest.indexOf("-");
  if (dash < 0) {
    return null;
  }
  const channelId = rest.slice(0, dash);
  const accountId = rest.slice(dash + 1);
  if (!channelId || !accountId) {
    return null;
  }
  return { channelId, accountId };
}

/**
 * Flip the `enabled` flag for a channel adapter in 1p.json, then
 * trigger an immediate reconcile so the `flow_providers` row reflects the
 * change without waiting for the 60-second tick.
 *
 * Runs under the shared config lock with a fresh in-lock read and a runtime
 * snapshot refresh (#139): this is a user-facing on/off switch, and the old
 * raw sync write was invisible to the running runtime (the adapter never
 * actually changed state until restart) while the runtime's next own write
 * could revert the flag on disk. Errors propagate to the RPC caller.
 *
 * For accounts represented under `channels.<id>.accounts.<accountId>`,
 * flips the per-account `enabled`. For single-instance channels (no
 * `accounts` block; reconciler synthesises a "default" accountId),
 * flips the channel-level `enabled`.
 */
export async function setChannelAdapterEnabled(target: ChannelAdapterTarget, enabled: boolean): Promise<void> {
  await mutateConfigFile(
    (config) => {
      const channels = isPlainObject(config.channels)
        ? config.channels
        : (config.channels = {} as Record<string, unknown>);
      const channelValueRaw = channels[target.channelId];
      const channelValue: Record<string, unknown> | null = isPlainObject(channelValueRaw) ? channelValueRaw : null;
      if (!channelValue) {
        throw new Error(`channel "${target.channelId}" not found in 1p.json`);
      }
      const accountsRaw = channelValue.accounts;
      const accounts: Record<string, unknown> | null = isPlainObject(accountsRaw) ? accountsRaw : null;
      if (accounts && isPlainObject(accounts[target.accountId])) {
        (accounts[target.accountId] as Record<string, unknown>).enabled = enabled;
      } else if (target.accountId === "default") {
        channelValue.enabled = enabled;
      } else {
        throw new Error(`channel account "${target.channelId}/${target.accountId}" not found in 1p.json`);
      }
      return true;
    },
    { label: "channel-provider-reconcile" },
  );
  reconcilerState().lastSnapshot = null;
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
 * 1p.json. Falls back to a single synthetic account when a
 * channel has no `accounts` block.
 */
function enumerateChannelAccounts(config: Record<string, unknown>): ChannelAccountSpec[] {
  const channels = isPlainObject(config.channels) ? config.channels : {};
  const out: ChannelAccountSpec[] = [];
  for (const [channelId, channelValue] of Object.entries(channels)) {
    if (!isPlainObject(channelValue)) {
      continue;
    }
    if (channelId === "in-app") {
      continue;
    } // not a flow-trigger source
    const enabled = channelValue.enabled !== false; // default true
    const accounts = isPlainObject(channelValue.accounts) ? channelValue.accounts : null;
    if (accounts) {
      for (const [accountId, accountValue] of Object.entries(accounts)) {
        if (!isPlainObject(accountValue)) {
          continue;
        }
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
  const name =
    spec.accountId === "default" ? `${spec.channelId}-channel` : `${spec.channelId}-${spec.accountId}-channel`;
  // Single source of truth = the spec.enabled flag (channels.<id>.enabled
  // and channels.<id>.accounts.<accountId>.enabled in 1p.json).
  // The operator-channel adapter's enabled() is for OUTBOUND notification
  // (notify_operator), a separate concern. Channels like email have NO
  // operator-channel adapter registered yet are valid inbound sources;
  // gating their channel.message provider on adapter presence was the
  // bug that made the UI toggle revert. If a channel author wants to
  // gate inbound on outbound adapter state, do that explicitly in the
  // adapter, not here. Hold on to the parameter for tests still mocking it.
  void adapterEnabled;
  const live = spec.enabled;
  const now = new Date().toISOString();
  // Strip secrets/tokens from metadata before storing — manifestJson
  // is operator-visible and we don't want bot tokens leaking into the
  // provider list response.
  const safeMetadata = stripSensitive(spec.metadata);
  // Compute the contactChannelIdHint — a soft pointer at the matching
  // contact_channels row for this provider's address, when the channel
  // has a single primary address (email mailbox, etc.). Hint only —
  // never used for routing; UIs/agents resolve it to display "this
  // provider serves Frank's email" without anyone wiring a hard FK.
  const hint = computeContactChannelIdHint(spec, safeMetadata);
  const finalMetadata = hint
    ? { ...(isPlainObject(safeMetadata) ? safeMetadata : {}), contactChannelIdHint: hint }
    : safeMetadata;
  return {
    id,
    workspaceId: CHANNEL_PROVIDER_WORKSPACE_ID,
    name,
    description: `Player One ${spec.channelId} channel adapter (account: ${spec.accountId}). Emits channel.message events for inbound messages.`,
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
      metadata: finalMetadata,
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

/**
 * Compute the soft `contactChannelIdHint` for a provider, when its
 * channel kind has a single 1:1 address. Hint resolution is a single
 * indexed lookup; if no matching row exists the hint stays undefined.
 *
 * Channel-kind cases:
 *   - email: top-level metadata.address, falling back to inbound.imap.user
 *   - 1:N channels (telegram, slack, whatsapp, sms): no single primary
 *     address — skip; per-message reverse-lookup handles enrichment
 *
 * Add new 1:1 channel cases here as they appear.
 */
function computeContactChannelIdHint(spec: ChannelAccountSpec, safeMetadata: unknown): string | undefined {
  const address = extractPrimaryAddress(spec, safeMetadata);
  if (!address) {
    return undefined;
  }
  try {
    const hit = findChannelByAddress({ channel: spec.channelId, address });
    return hit?.channel.id;
  } catch {
    // Defensive — if the contacts module is mid-migration or the DB
    // is unavailable, just return no hint. Routing is unaffected.
    return undefined;
  }
}

function extractPrimaryAddress(spec: ChannelAccountSpec, safeMetadata: unknown): string | undefined {
  if (spec.channelId !== "email") {
    return undefined;
  }
  if (!isPlainObject(safeMetadata)) {
    return undefined;
  }
  const top = safeMetadata.address;
  if (typeof top === "string" && top.trim()) {
    return top.trim();
  }
  const inbound = isPlainObject(safeMetadata.inbound) ? safeMetadata.inbound : null;
  const imap = inbound && isPlainObject(inbound.imap) ? inbound.imap : null;
  if (imap && typeof imap.user === "string" && imap.user.trim()) {
    return imap.user.trim();
  }
  return undefined;
}

const SECRET_KEY_HINT = /(token|secret|password|passwd|key|apikey|api_key|bearer)/i;

function stripSensitive(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripSensitive);
  }
  if (!isPlainObject(value)) {
    return value;
  }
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
  const state = reconcilerState();
  if (state.running) {
    return;
  }
  state.running = true;
  try {
    const configPath = getConfigPath();
    const configSig = statConfigSignature(configPath);
    const adapters = listOperatorChannelAdapters();
    const adapterEnabled = new Map<string, boolean>();
    const adapterSigParts: string[] = [];
    for (const a of adapters) {
      let enabled = false;
      try {
        enabled = a.enabled();
      } catch {
        enabled = false;
      }
      adapterEnabled.set(a.id, enabled);
      adapterSigParts.push(`${a.id}:${enabled ? "1" : "0"}`);
    }
    adapterSigParts.sort();
    const adaptersSig = adapterSigParts.join(",");
    const dbRef = getOrchestrationDb();
    const dbSig = readDbReconcileSignature(dbRef);

    // Skip the synchronous 1p.json read+parse and every SQLite upsert when
    // neither the config file stat, the adapter enabled states, nor the
    // orchestration DB state moved since the previous completed pass.
    const prev = state.lastSnapshot;
    if (
      prev &&
      prev.configPath === configPath &&
      prev.configSig === configSig &&
      prev.adaptersSig === adaptersSig &&
      prev.dbSig === dbSig &&
      prev.dbRef === dbRef
    ) {
      return;
    }

    const config = readPlayerOneConfig(configPath);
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
          lastError: "Channel adapter no longer present in 1p.json",
        });
      }
    }

    state.lastSnapshot = {
      configPath,
      configSig,
      adaptersSig,
      dbSig: readDbReconcileSignature(dbRef),
      dbRef,
    };
  } finally {
    reconcilerState().running = false;
  }
}

/**
 * Start the periodic reconciler: one pass now, then the
 * `channel-provider-reconcile` job on the gateway's maintenance scheduler
 * (#13), a minute after the first start and every minute after, never in the
 * same tick as another maintenance job. Idempotent: a second call reconciles
 * again and schedules nothing more. Nothing in the gateway stops it; the
 * registration lasts as long as the process, and an in-process restart hands
 * the job on to the next scheduler.
 */
export function startChannelProviderReconciler(): void {
  reconcileChannelProvidersOnce();
  const state = reconcilerState();
  if (state.unregister) {
    return;
  }
  // The flow provider registration calls this: a refusal costs the cadence,
  // and is logged, never the registration.
  try {
    state.unregister = registerMaintenanceJob({
      name: CHANNEL_PROVIDER_RECONCILE_JOB,
      label: "Channel trigger sync",
      description: "Keeps the channels that flows can be triggered from in step with the channel configuration.",
      intervalMs: RECONCILE_INTERVAL_MS,
      run: reconcileChannelProvidersOnce,
    });
  } catch (err) {
    log.warn(`evt=channel_provider_reconcile_not_scheduled error=${JSON.stringify(String(err))}`);
  }
}

/** For tests and graceful teardown: the job leaves the maintenance scheduler. */
export function stopChannelProviderReconciler(): void {
  const state = reconcilerState();
  state.unregister?.();
  state.unregister = null;
  state.lastSnapshot = null;
}
