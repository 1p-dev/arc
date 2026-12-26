import { normalizeProviderId } from "../agents/provider-id.js";
import type { PluginProviderAttachmentRegistration, PluginProviderRegistration } from "./registry.js";
import type {
  PluginDiagnostic,
  ProviderAuthMethod,
  ProviderCliProjection,
  ProviderConnectionAttachment,
  ProviderPlugin,
} from "./types.js";

function dedupeStrings(
  base: readonly string[] | undefined,
  extra: readonly string[] | undefined,
): string[] | undefined {
  if (!base?.length && !extra?.length) {
    return undefined;
  }
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const list of [base, extra]) {
    if (!list) {
      continue;
    }
    for (const item of list) {
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) {
        continue;
      }
      seen.add(trimmed);
      merged.push(trimmed);
    }
  }
  return merged.length > 0 ? merged : undefined;
}

function mergeAuthMethods(
  base: readonly ProviderAuthMethod[],
  extra: readonly ProviderAuthMethod[] | undefined,
): ProviderAuthMethod[] {
  if (!extra || extra.length === 0) {
    return [...base];
  }
  const merged = [...base];
  for (const method of extra) {
    const existingIndex = merged.findIndex((entry) => entry.id === method.id);
    if (existingIndex >= 0) {
      merged[existingIndex] = method;
    } else {
      merged.push(method);
    }
  }
  return merged;
}

function toCliProjectionList(value: ProviderPlugin["cliProjection"]): ProviderCliProjection[] {
  if (!value) {
    return [];
  }
  return Array.isArray(value) ? [...value] : [value as ProviderCliProjection];
}

function mergeCliProjections(
  base: ProviderPlugin["cliProjection"],
  extra: ProviderConnectionAttachment["cliProjection"],
): ProviderPlugin["cliProjection"] {
  if (!extra) {
    return base;
  }
  const merged = toCliProjectionList(base);
  for (const projection of toCliProjectionList(extra)) {
    const key = projection.harness.trim().toLowerCase();
    if (!key) {
      continue;
    }
    const existingIndex = merged.findIndex((entry) => entry.harness.trim().toLowerCase() === key);
    if (existingIndex >= 0) {
      merged[existingIndex] = projection;
    } else {
      merged.push(projection);
    }
  }
  if (merged.length === 0) {
    return undefined;
  }
  return merged.length === 1 ? merged[0] : merged;
}

function chainWrapStreamFn(
  base: ProviderPlugin["wrapStreamFn"],
  extra: ProviderConnectionAttachment["wrapStreamFn"],
): ProviderPlugin["wrapStreamFn"] {
  if (!extra) {
    return base;
  }
  if (!base) {
    return extra;
  }
  return (ctx) => {
    const inner = base(ctx) ?? ctx.streamFn;
    return extra({ ...ctx, streamFn: inner }) ?? inner;
  };
}

function chainPrepareExtraParams(
  base: ProviderPlugin["prepareExtraParams"],
  extra: ProviderConnectionAttachment["prepareExtraParams"],
): ProviderPlugin["prepareExtraParams"] {
  if (!extra) {
    return base;
  }
  if (!base) {
    return extra;
  }
  return (ctx) => {
    const first = base(ctx);
    const nextExtra = first !== null && first !== undefined ? first : ctx.extraParams;
    const second = extra({ ...ctx, extraParams: nextExtra });
    return second !== null && second !== undefined ? second : first;
  };
}

function applyAttachment(base: ProviderPlugin, attachment: ProviderConnectionAttachment): ProviderPlugin {
  const envVars = dedupeStrings(base.envVars, attachment.envVars);
  const deprecatedProfileIds = dedupeStrings(base.deprecatedProfileIds, attachment.deprecatedProfileIds);
  const familyHarnesses = dedupeStrings(base.familyHarnesses, attachment.familyHarnesses);
  const auth = mergeAuthMethods(base.auth ?? [], attachment.auth);
  const cliProjection = mergeCliProjections(base.cliProjection, attachment.cliProjection);
  const wrapStreamFn = chainWrapStreamFn(base.wrapStreamFn, attachment.wrapStreamFn);
  const prepareExtraParams = chainPrepareExtraParams(base.prepareExtraParams, attachment.prepareExtraParams);

  return {
    ...base,
    auth,
    ...(envVars ? { envVars } : {}),
    ...(deprecatedProfileIds ? { deprecatedProfileIds } : {}),
    ...(familyHarnesses ? { familyHarnesses } : {}),
    ...(cliProjection ? { cliProjection } : {}),
    ...(wrapStreamFn ? { wrapStreamFn } : {}),
    ...(prepareExtraParams ? { prepareExtraParams } : {}),
    // Single-owner capability hooks: a trusted operator attachment supplies
    // absent hooks and cleanly overrides base hooks for the same provider id.
    // `harnessSignIn` is intentionally never applied from an attachment.
    ...(attachment.responsesForward !== undefined ? { responsesForward: attachment.responsesForward } : {}),
    ...(attachment.messagesForward !== undefined ? { messagesForward: attachment.messagesForward } : {}),
    ...(attachment.carriesSignIn !== undefined ? { carriesSignIn: attachment.carriesSignIn } : {}),
    ...(attachment.prepareRuntimeAuth !== undefined ? { prepareRuntimeAuth: attachment.prepareRuntimeAuth } : {}),
    ...(attachment.usage !== undefined ? { usage: attachment.usage } : {}),
    ...(attachment.resolveUsageAuth !== undefined ? { resolveUsageAuth: attachment.resolveUsageAuth } : {}),
    ...(attachment.fetchUsageSnapshot !== undefined ? { fetchUsageSnapshot: attachment.fetchUsageSnapshot } : {}),
    ...(attachment.limitResets !== undefined ? { limitResets: attachment.limitResets } : {}),
    ...(attachment.buildMissingAuthMessage !== undefined
      ? { buildMissingAuthMessage: attachment.buildMissingAuthMessage }
      : {}),
    ...(attachment.validateConnectionWrite !== undefined
      ? { validateConnectionWrite: attachment.validateConnectionWrite }
      : {}),
    ...(attachment.validateCredential !== undefined ? { validateCredential: attachment.validateCredential } : {}), // secret-scan-ok: hook reference copy, not a secret
    ...(attachment.formatApiKey !== undefined ? { formatApiKey: attachment.formatApiKey } : {}), // secret-scan-ok: hook reference copy, not a secret
    ...(attachment.webOAuth !== undefined ? { webOAuth: attachment.webOAuth } : {}),
    ...(attachment.deviceSignIn !== undefined ? { deviceSignIn: attachment.deviceSignIn } : {}),
    ...(attachment.fetchAccountIdentity !== undefined ? { fetchAccountIdentity: attachment.fetchAccountIdentity } : {}),
    ...(attachment.refreshOAuth !== undefined ? { refreshOAuth: attachment.refreshOAuth } : {}),
    ...(attachment.buildAuthDoctorHint !== undefined ? { buildAuthDoctorHint: attachment.buildAuthDoctorHint } : {}),
    ...(attachment.readAccountLimit !== undefined ? { readAccountLimit: attachment.readAccountLimit } : {}),
    ...(attachment.placementProfile !== undefined ? { placementProfile: attachment.placementProfile } : {}),
    ...(attachment.agentUseSwitch !== undefined ? { agentUseSwitch: attachment.agentUseSwitch } : {}),
  };
}

function isTrustedProviderAttachment(entry: PluginProviderAttachmentRegistration): boolean {
  return entry.operatorExtension === true || entry.origin === "bundled";
}

/**
 * Merge a base provider registration with all trusted attachments (bundled
 * first, then operator extensions so operator overrides win) targeting its
 * canonical provider id, in deterministic plugin-id order.
 */
export function mergeProviderWithAttachments(
  base: PluginProviderRegistration,
  attachments: readonly PluginProviderAttachmentRegistration[],
): ProviderPlugin {
  const ordered = [...attachments].filter(isTrustedProviderAttachment).toSorted((left, right) => {
    const leftRank = left.operatorExtension === true ? 1 : 0;
    const rightRank = right.operatorExtension === true ? 1 : 0;
    return leftRank - rightRank || left.pluginId.localeCompare(right.pluginId);
  });
  let composed: ProviderPlugin = {
    ...base.provider,
    pluginId: base.pluginId,
  };
  for (const entry of ordered) {
    composed = applyAttachment(composed, entry.attachment);
  }
  return composed;
}

/**
 * Compose the effective `ProviderPlugin` list from registered base providers
 * and trusted connection-mode attachments (bundled or operator extensions).
 *
 * When no attachments are present, this returns the exact base provider list
 * unchanged so installations without attachments behave identically to base.
 */
export function composeEffectiveProviders(params: {
  providers: readonly PluginProviderRegistration[];
  providerAttachments?: readonly PluginProviderAttachmentRegistration[];
  pushDiagnostic?: (diag: PluginDiagnostic) => void;
  emitOrphanWarnings?: boolean;
}): ProviderPlugin[] {
  const attachments = (params.providerAttachments ?? []).filter(isTrustedProviderAttachment);
  if (attachments.length === 0) {
    return params.providers.map((entry) => ({
      ...entry.provider,
      pluginId: entry.pluginId,
    }));
  }

  const byProvider = new Map<string, PluginProviderAttachmentRegistration[]>();
  for (const entry of attachments) {
    const key = normalizeProviderId(entry.attachment.providerId);
    if (!key) {
      continue;
    }
    const bucket = byProvider.get(key);
    if (bucket) {
      bucket.push(entry);
    } else {
      byProvider.set(key, [entry]);
    }
  }

  const matchedTargets = new Set<string>();
  const composed = params.providers.map((entry) => {
    const key = normalizeProviderId(entry.provider.id);
    const matching = byProvider.get(key);
    // Attachments compose strictly onto bundled or trusted operator base
    // registrations, never onto a tenant's (config/workspace/global) same-id
    // registration.
    const trustedBase = entry.operatorExtension === true || entry.origin === "bundled";
    if (!trustedBase || !matching || matching.length === 0) {
      return {
        ...entry.provider,
        pluginId: entry.pluginId,
      };
    }
    matchedTargets.add(key);
    return mergeProviderWithAttachments(entry, matching);
  });

  if (params.emitOrphanWarnings && params.pushDiagnostic) {
    for (const [key, list] of byProvider.entries()) {
      if (matchedTargets.has(key)) {
        continue;
      }
      for (const orphan of list) {
        params.pushDiagnostic({
          level: "warn",
          pluginId: orphan.pluginId,
          source: orphan.source,
          message: `provider attachment target not registered: ${orphan.attachment.providerId}`,
        });
      }
    }
  }

  return composed;
}
