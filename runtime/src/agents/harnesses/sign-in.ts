/**
 * Generic dispatcher for extension-registered vendor-CLI own sign-in hooks (`ProviderPlugin.harnessSignIn`),
 * reached through `harnessSignIn(id)` and `harnessSignIns()`.
 *
 * Shared code reaches a harness's sign-in only through this module; extensions register `ProviderPlugin.harnessSignIn`
 * and receive core's storage, machine-lookup, and ACP turn-usage helpers through `ProviderHarnessSignInRuntimeContext`
 * so extensions stay leaf-only. Bundled plugins remain active when `plugins.enabled: false`; disabled non-bundled
 * plugins are never loaded.
 */

import type { MachineSignInTarget } from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { readMachineQuotaReading } from "../../gateway/harness-pool/machine-quota-store.js";
import {
  resolveAllProviderHarnessSignInsWithPlugin,
  resolveProviderHarnessSignInWithPlugin,
} from "../../plugins/provider-runtime.js";
import type { ProviderHarnessSignIn, ProviderHarnessSignInRuntimeContext } from "../../plugins/types.js";
import { harnessTurnUsageFromPromptResult } from "../../sessions/harness-turn-usage.js";
import { loadAuthProfileStore } from "../auth-profiles/store.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { machineSignInAccountOf, ownSignInEmailWords, recordMachineSignIn } from "./machine-sign-in-account.js";
import {
  buildOwnSignInUsageEntry,
  listHarnessSidekickComputers,
  machineSignInAccountState,
} from "./machine-sign-in-usage.js";
import type { HarnessSignIn } from "./types.js";

/**
 * Only the node and home of whatever names a sign-in (a computer object carries its name and reach too), so nothing
 * else rides into a key.
 */
function targetOf(target: MachineSignInTarget): MachineSignInTarget {
  return { nodeId: target.nodeId, ...(target.home ? { home: target.home } : {}) };
}

export type HarnessSignInLookupOptions = {
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
};

/** The changes a harness's hooks may write on its account: everything but a probe's and the operator's. */
const AGENT_WRITABLE_CHANGES: ReadonlySet<string> = new Set(["failed", "turn-ok", "resting", "plan", "told"]);

/** Whether a harness's hooks (and an agent's setup behind them) may write this change on a sign-in's account. */
export function hookMayWriteSignInChange(kind: string): boolean {
  return AGENT_WRITABLE_CHANGES.has(kind);
}

function createRuntimeContext(provider: string, harness: string): ProviderHarnessSignInRuntimeContext {
  return {
    provider,
    harness,
    readAccount: (target) => machineSignInAccountOf(loadAuthProfileStore(), targetOf(target), provider),
    accountState: (target, now) => machineSignInAccountState(loadAuthProfileStore(), targetOf(target), provider, now),
    // A harness's own hooks (and the agents' setup behind them) write what a session saw or the person told, never
    // the operator's confirmation of an identity: that comes only through the operator's own method.
    writeAccount: async (params) =>
      hookMayWriteSignInChange(params.change.kind) ? await recordMachineSignIn({ provider, ...params }) : undefined,
    listHarnessComputers: () => listHarnessSidekickComputers(harness),
    buildUsageEntry: (params) => buildOwnSignInUsageEntry({ provider, ...params }),
    readMachineQuota: (target, now) => readMachineQuotaReading(harness, targetOf(target), now),
    turnUsageFromPromptResult: harnessTurnUsageFromPromptResult,
    formatToldEmail: ownSignInEmailWords,
  };
}

const boundHarnessSignInCache = new WeakMap<ProviderHarnessSignIn, Map<string, HarnessSignIn>>();

/** Adapt an extension's `ProviderHarnessSignIn` registration onto core's bound `HarnessSignIn` contract. */
export function bindProviderHarnessSignIn(provider: string, hook: ProviderHarnessSignIn): HarnessSignIn {
  let byProvider = boundHarnessSignInCache.get(hook);
  const cached = byProvider?.get(provider);
  if (cached) {
    return cached;
  }
  const ctx = createRuntimeContext(provider, hook.harness);
  const bound: HarnessSignIn = {
    provider,
    accountWords: hook.accountWords,
    ...(hook.expiredRefusalPrefix ? { expiredRefusalPrefix: hook.expiredRefusalPrefix } : {}),
    ...(hook.capabilities ? { capabilities: hook.capabilities } : {}),
    ...(hook.agentUseSwitch ? { agentUseSwitch: hook.agentUseSwitch } : {}),
    restingRefusal: (params) => hook.restingRefusal(params, ctx),
    watch: (params) => hook.watch(params, ctx),
    sessionOpened: (params) => {
      hook.sessionOpened?.(params, ctx);
    },
    turnUsage: (usage) => (hook.turnUsage ? hook.turnUsage(usage, ctx) : ctx.turnUsageFromPromptResult(usage)),
    usageEntries: () => hook.usageEntries(ctx),
    account: (target) => (hook.accountFor ? hook.accountFor(target, ctx) : ctx.readAccount(target)),
    tell: async (params) =>
      hook.tell
        ? await hook.tell(params, ctx)
        : await ctx.writeAccount({
            nodeId: params.nodeId,
            ...(params.home ? { home: params.home } : {}),
            computerName: params.computerName,
            now: Date.now(),
            change: {
              kind: "told",
              ...(params.told.email ? { email: params.told.email } : {}),
              ...(params.told.status ? { status: params.told.status } : {}),
            },
          }),
    setup: {
      option: (harness) => hook.setupOption(harness),
      accountCheck: (harness, row, read) => hook.checkAccount({ harness, row, read }, ctx),
    },
    ...(hook.formatAccountLine ? { formatAccountLine: hook.formatAccountLine } : {}),
    ...(hook.parseUsageOutput ? { parseUsageOutput: hook.parseUsageOutput } : {}),
    ...(hook.quotaGroupForModel ? { quotaGroupForModel: hook.quotaGroupForModel } : {}),
  };
  if (!byProvider) {
    byProvider = new Map();
    boundHarnessSignInCache.set(hook, byProvider);
  }
  byProvider.set(provider, bound);
  return bound;
}

/** The sign-in hook of the harness a routing name names, however it is cased; none for a harness that has none. */
export function harnessSignIn(
  value: string | undefined,
  options?: HarnessSignInLookupOptions,
): HarnessSignIn | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  const resolved = resolveProviderHarnessSignInWithPlugin({
    harness: normalized,
    config: options?.config,
    workspaceDir: options?.workspaceDir,
    env: options?.env,
  });
  return resolved ? bindProviderHarnessSignIn(resolved.provider, resolved.harnessSignIn) : undefined;
}

/** Every registered harness sign-in hook, with its harness id: for what reads all of them (the usage entries). */
export function harnessSignIns(options?: HarnessSignInLookupOptions): Array<[string, HarnessSignIn]> {
  return resolveAllProviderHarnessSignInsWithPlugin(options).map(({ provider, harnessSignIn: hook }) => [
    hook.harness.trim().toLowerCase(),
    bindProviderHarnessSignIn(provider, hook),
  ]);
}

/** The sign-in hook owning `provider`, if any. */
export function harnessSignInForProvider(
  provider: string | undefined,
  options?: HarnessSignInLookupOptions,
): HarnessSignIn | undefined {
  const key = provider ? normalizeProviderIdForAuth(provider) : "";
  if (!key) {
    return undefined;
  }
  return harnessSignIns(options).find(([, signIn]) => normalizeProviderIdForAuth(signIn.provider) === key)?.[1];
}
