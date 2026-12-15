/**
 * Runtime provider/attachment registrations recorded for loaded operator extensions.
 *
 * Operator packages can decide at `register(api)` time whether to register their
 * providers or provider attachments. Manifest-only readers (`providers.ts`,
 * `onboard-status.ts`) and `resolveAvailableProviders` (`providers.runtime.ts`)
 * narrow an operator package's manifest contributions strictly to what it actually
 * registered, so an operator extension that loaded and registered nothing never
 * leaks connect cards, auth kinds, sign-in/usage capabilities, `uiMeta`, or
 * env-import hints.
 *
 * Leaf module on a `Symbol.for` singleton so every plugin-graph copy shares the
 * same state without adding a static edge from `providers.ts` to `loader.ts`.
 */

import path from "node:path";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { PluginManifestRecord } from "../manifest-registry.js";

export type OperatorPluginRegistration = {
  /** Absolute package root directory at the time of registration. */
  rootDir: string;
  /** Normalized provider ids registered via `api.registerProvider()`. */
  providers: ReadonlySet<string>;
  /** Normalized provider ids registered via `api.registerProvider(..., { replace: true })`. */
  providerReplaces: ReadonlySet<string>;
  /** Normalized provider ids registered via `api.registerProviderAttachment()`. */
  providerAttachments: ReadonlySet<string>;
};

export type OperatorPluginRegistrationResolver = (params: {
  pluginIds: string[];
  config?: unknown;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}) => void;

type RegistrationState = {
  byPluginId: Map<string, OperatorPluginRegistration>;
  generation: number;
  resolver: OperatorPluginRegistrationResolver | undefined;
  resolving: boolean;
};

const REGISTRATION_STATE_KEY = Symbol.for("player-one.plugins.operator-extension-registrations");

const state = resolveGlobalSingleton<RegistrationState>(REGISTRATION_STATE_KEY, () => ({
  byPluginId: new Map(),
  generation: 0,
  resolver: undefined,
  resolving: false,
}));

function normalizeRootDir(rootDir: string): string {
  return path.resolve(rootDir);
}

function normalizeProviderSet(ids: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const raw of ids) {
    const normalized = normalizeProviderId(raw);
    if (normalized) {
      out.add(normalized);
    }
  }
  return out;
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const value of left) {
    if (!right.has(value)) {
      return false;
    }
  }
  return true;
}

export function recordOperatorPluginRegistration(entry: {
  pluginId: string;
  rootDir: string;
  providers: Iterable<string>;
  providerReplaces: Iterable<string>;
  providerAttachments: Iterable<string>;
}): void {
  const rootDir = normalizeRootDir(entry.rootDir);
  const next: OperatorPluginRegistration = {
    rootDir,
    providers: normalizeProviderSet(entry.providers),
    providerReplaces: normalizeProviderSet(entry.providerReplaces),
    providerAttachments: normalizeProviderSet(entry.providerAttachments),
  };
  const existing = state.byPluginId.get(entry.pluginId);
  if (
    existing &&
    existing.rootDir === next.rootDir &&
    setsEqual(existing.providers, next.providers) &&
    setsEqual(existing.providerReplaces, next.providerReplaces) &&
    setsEqual(existing.providerAttachments, next.providerAttachments)
  ) {
    return;
  }
  state.byPluginId.set(entry.pluginId, next);
  state.generation += 1;
}

export function getRecordedOperatorPluginRegistration(
  pluginId: string,
  rootDir?: string,
): OperatorPluginRegistration | undefined {
  const entry = state.byPluginId.get(pluginId);
  if (!entry) {
    return undefined;
  }
  if (rootDir && entry.rootDir !== normalizeRootDir(rootDir)) {
    return undefined;
  }
  return entry;
}

export function getOperatorPluginRegistrationGeneration(): number {
  return state.generation;
}

export function clearOperatorPluginRegistrations(): void {
  if (state.byPluginId.size === 0) {
    return;
  }
  state.byPluginId.clear();
  state.generation += 1;
}

export function setOperatorPluginRegistrationResolver(resolver: OperatorPluginRegistrationResolver | undefined): void {
  state.resolver = resolver;
}

/**
 * Ask the registered plugin loader (when loaded in this process) to populate
 * runtime provider/attachment registrations for any operator extensions not yet
 * recorded. Re-entrancy guarded; never loads bundled or tenant plugins.
 */
export function ensureOperatorPluginRegistrations(params: {
  pluginIds: readonly string[];
  config?: unknown;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): void {
  if (!state.resolver || state.resolving || params.pluginIds.length === 0) {
    return;
  }
  const uniqueIds = [...new Set(params.pluginIds)].toSorted((a, b) => a.localeCompare(b));
  if (uniqueIds.length === 0) {
    return;
  }
  state.resolving = true;
  try {
    state.resolver({
      pluginIds: uniqueIds,
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
    });
  } catch {
    // Best-effort: a failing loader call leaves any unrecorded plugin alone.
  } finally {
    state.resolving = false;
  }
}

export function pluginDeclaresProviderManifestContributions(plugin: PluginManifestRecord): boolean {
  return (
    plugin.providers.length > 0 ||
    (plugin.providerAttachments?.length ?? 0) > 0 ||
    (plugin.providerReplaces?.length ?? 0) > 0 ||
    (plugin.connectCards?.length ?? 0) > 0 ||
    (plugin.providerAuthChoices?.length ?? 0) > 0 ||
    Boolean(plugin.providerLabels && Object.keys(plugin.providerLabels).length > 0) ||
    Boolean(plugin.providerUsage && Object.keys(plugin.providerUsage).length > 0) ||
    Boolean(plugin.providerSignIn && Object.keys(plugin.providerSignIn).length > 0) ||
    Boolean(plugin.providerAuthEnvVars && Object.keys(plugin.providerAuthEnvVars).length > 0) ||
    Boolean(plugin.providerAgentUse && Object.keys(plugin.providerAgentUse).length > 0) ||
    Boolean(plugin.providerRouter && Object.keys(plugin.providerRouter).length > 0) ||
    Boolean(plugin.providerAccounts && Object.keys(plugin.providerAccounts).length > 0) ||
    Boolean(plugin.uiMeta && Object.keys(plugin.uiMeta).length > 0) ||
    plugin.providerMessagesForward === true ||
    plugin.providerResponsesForward === true ||
    plugin.providerMissingAuthMessage === true ||
    plugin.providerConnectChecks === true ||
    plugin.providerCatalogWithoutAuth === true
  );
}

function filterRecordByProviderIds<T>(
  record: Record<string, T> | undefined,
  allowed: ReadonlySet<string>,
): Record<string, T> | undefined {
  if (!record) {
    return undefined;
  }
  const out: Record<string, T> = {};
  for (const [providerId, value] of Object.entries(record)) {
    const normalized = normalizeProviderId(providerId);
    if (normalized && allowed.has(normalized)) {
      out[providerId] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Narrow an operator extension's manifest record to only the providers and
 * provider attachments it actually registered at runtime.
 */
export function filterManifestRecordByOperatorRegistration(
  plugin: PluginManifestRecord,
  registration: OperatorPluginRegistration,
): PluginManifestRecord {
  const activeProviders = plugin.providers.filter((providerId) =>
    registration.providers.has(normalizeProviderId(providerId)),
  );
  const activeReplaces = (plugin.providerReplaces ?? []).filter((providerId) =>
    registration.providerReplaces.has(normalizeProviderId(providerId)),
  );
  const activeAttachments = (plugin.providerAttachments ?? []).filter((providerId) =>
    registration.providerAttachments.has(normalizeProviderId(providerId)),
  );

  const ownedSet = new Set(activeProviders.map((id) => normalizeProviderId(id)).filter(Boolean));
  const targetSet = new Set<string>([
    ...ownedSet,
    ...activeAttachments.map((id) => normalizeProviderId(id)).filter(Boolean),
  ]);

  const activeChoices = plugin.providerAuthChoices?.filter((choice) =>
    targetSet.has(normalizeProviderId(choice.provider)),
  );
  const activeConnectCards = plugin.connectCards?.filter((card) =>
    card.provider ? targetSet.has(normalizeProviderId(card.provider)) : targetSet.size > 0,
  );

  return {
    ...plugin,
    providers: activeProviders,
    providerReplaces: activeReplaces.length > 0 ? activeReplaces : undefined,
    providerAttachments: activeAttachments.length > 0 ? activeAttachments : undefined,
    providerLabels: filterRecordByProviderIds(plugin.providerLabels, ownedSet),
    providerUsage: filterRecordByProviderIds(plugin.providerUsage, targetSet),
    providerSignIn: filterRecordByProviderIds(plugin.providerSignIn, targetSet),
    providerAuthEnvVars: filterRecordByProviderIds(plugin.providerAuthEnvVars, targetSet),
    providerAgentUse: filterRecordByProviderIds(plugin.providerAgentUse, targetSet),
    providerRouter: filterRecordByProviderIds(plugin.providerRouter, ownedSet),
    providerAccounts: filterRecordByProviderIds(plugin.providerAccounts, ownedSet),
    providerAuthChoices: activeChoices && activeChoices.length > 0 ? activeChoices : undefined,
    connectCards: activeConnectCards && activeConnectCards.length > 0 ? activeConnectCards : undefined,
    uiMeta: filterRecordByProviderIds(plugin.uiMeta, targetSet),
    providerMessagesForward: targetSet.size > 0 ? plugin.providerMessagesForward : undefined,
    providerResponsesForward: targetSet.size > 0 ? plugin.providerResponsesForward : undefined,
    providerMissingAuthMessage: targetSet.size > 0 ? plugin.providerMissingAuthMessage : undefined,
    providerConnectChecks: targetSet.size > 0 ? plugin.providerConnectChecks : undefined,
    providerCatalogWithoutAuth: ownedSet.size > 0 ? plugin.providerCatalogWithoutAuth : undefined,
  };
}
