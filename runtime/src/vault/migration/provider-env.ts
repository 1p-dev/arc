import { createHash } from "node:crypto";
import { KNOWN_PROVIDERS, type KnownProvider } from "../../agents/providers/known-providers.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { getProviderRotationEnvSpec, PROVIDER_ENV_VARS } from "../../secrets/provider-env-vars.js";
import { isPlatformCredentialEnvironmentKey } from "../platform-credential-env.js";
import { isKnownIntegrationEnvironmentName } from "./integration-env.js";
import type {
  VaultMigrationCandidate,
  VaultMigrationCandidateReport,
  VaultMigrationSourceType,
  VaultMigrationUnknownCandidate,
} from "./types.js";

const EXTRA_PROVIDER_ENV_VARS: Record<string, readonly string[]> = {
  azure: ["AZURE_OPENAI_API_KEY", "AZURE_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  novita: ["NOVITA_API_KEY"],
};

const SECRET_LIKE_ENV_NAME = /(?:API_?KEY|TOKEN|SECRET|PASSWORD|PRIVATE_?KEY|CREDENTIAL|ACCESS_?KEY)/iu;

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  clawhub: "ClawHub",
  google: "Google",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  xai: "xAI",
  zai: "Z.AI",
  "github-copilot": "GitHub Copilot",
};

type EnvironmentMap = Record<string, string | undefined>;

type RotationEnvironmentMatch = {
  providers: Array<{ provider: string; precedence: number }>;
  values: string[];
};

export type ProviderEnvironmentDiscoveryInput = {
  env?: EnvironmentMap;
  config?: PlayerOneConfig;
};

function providerLabel(provider: string): string {
  return (
    PROVIDER_LABELS[provider] ??
    provider
      .split(/[-_]+/u)
      .filter(Boolean)
      .map((part) => part[0]?.toUpperCase() + part.slice(1))
      .join(" ")
  );
}

function sourceValues(input: ProviderEnvironmentDiscoveryInput): Array<{
  sourceType: Extract<VaultMigrationSourceType, "process-env" | "config-env">;
  values: EnvironmentMap;
}> {
  const configValues = input.config?.env?.vars;
  return [
    { sourceType: "process-env", values: input.env ?? process.env },
    {
      sourceType: "config-env",
      values:
        configValues && typeof configValues === "object" && !Array.isArray(configValues)
          ? (configValues as EnvironmentMap)
          : {},
    },
  ];
}

function providersByEnvironmentName(
  config?: PlayerOneConfig,
): Map<string, Array<{ provider: string; precedence: number }>> {
  const result = new Map<string, Array<{ provider: string; precedence: number }>>();
  const registry = { ...PROVIDER_ENV_VARS, ...EXTRA_PROVIDER_ENV_VARS };
  for (const [provider, names] of Object.entries(registry)) {
    // A provider whose keys are another service's general credential (GitHub Copilot: `GH_TOKEN` and `GITHUB_TOKEN`
    // are git tokens) is never named for a variable: such a variable imports with no provider, and only a key entered
    // for the provider on Accounts becomes its account (re-review of lane O, B).
    const known: KnownProvider | undefined = KNOWN_PROVIDERS[provider];
    if (known?.attributedKeysOnly) {
      continue;
    }
    names.forEach((name, precedence) => {
      const entries = result.get(name) ?? [];
      if (!entries.some((entry) => entry.provider === provider)) {
        entries.push({ provider, precedence });
      }
      result.set(name, entries);
    });
  }
  for (const provider of Object.keys(config?.models?.providers ?? {})) {
    const normalized = provider.trim().toLowerCase();
    if (!normalized) {
      continue;
    }
    const name = `${normalized.toUpperCase().replace(/[^A-Z0-9]+/gu, "_")}_API_KEY`;
    const entries = result.get(name) ?? [];
    if (!entries.some((entry) => entry.provider === normalized)) {
      entries.push({ provider: normalized, precedence: 0 });
    }
    result.set(name, entries);
  }
  return result;
}

function matchRotationEnvironment(params: {
  sourceName: string;
  value: string;
  providerMap: Map<string, Array<{ provider: string; precedence: number }>>;
  config?: PlayerOneConfig;
}): RotationEnvironmentMatch | undefined {
  const providers = new Set<string>();
  for (const entries of params.providerMap.values()) {
    for (const entry of entries) {
      providers.add(entry.provider);
    }
  }
  for (const provider of Object.keys(params.config?.models?.providers ?? {})) {
    if (provider.trim()) {
      providers.add(provider.trim().toLowerCase());
    }
  }

  const matched: Array<{ provider: string; precedence: number }> = [];
  let list = false;
  for (const provider of providers) {
    const names = getProviderRotationEnvSpec(provider);
    // Either spelling (1.2 flip): the env being migrated was written before
    // the flip on most hosts, so the legacy spelling must classify the same.
    if (params.sourceName === names.liveSingle || params.sourceName === names.liveSingleLegacy) {
      matched.push({ provider, precedence: -2 });
      continue;
    }
    if (params.sourceName === names.listVar) {
      matched.push({ provider, precedence: -1 });
      list = true;
      continue;
    }
    if (params.sourceName.startsWith(names.prefix) && params.sourceName.length > names.prefix.length) {
      matched.push({ provider, precedence: 1 });
    }
  }
  if (matched.length === 0) {
    return undefined;
  }
  const values = list
    ? params.value
        .split(/[\s,;]+/gu)
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [params.value];
  return values.length > 0 ? { providers: matched, values } : undefined;
}

function conflictId(providers: readonly string[]): string {
  const digest = createHash("sha256").update(providers.toSorted().join("\n")).digest("hex");
  return `provider-conflict:${digest.slice(0, 20)}`;
}

function makeCandidate(params: {
  sourceType: VaultMigrationSourceType;
  sourceName: string;
  value: string;
  providers: Array<{ provider: string; precedence: number }>;
  sourceId?: string;
  titleSuffix?: string;
  environmentSource?: { name: string; rawValue: string };
}): VaultMigrationCandidate {
  const providers = params.providers.map((entry) => entry.provider);
  const labels = providers.map(providerLabel);
  const sourceId = params.sourceId ?? `${params.sourceType}:${params.sourceName}`;
  const candidate = {
    sourceId,
    sourceType: params.sourceType,
    sourceName: params.sourceName,
    title: `${labels.join(" / ")} credential from ${params.sourceName}${params.titleSuffix ?? ""} (${params.sourceType === "process-env" ? "process environment" : "config environment"})`,
    kind: "api-key" as const,
    providers,
    consumers: providers.map((provider) => `provider:${provider}`),
    precedence: Math.min(...params.providers.map((entry) => entry.precedence)),
    status: "ready" as const,
    tokenCredential: /(?:OAUTH|BEARER|_TOKEN$)/u.test(params.sourceName), // secret-scan-ok
    oauthCredential: false,
  } as VaultMigrationCandidate;
  Object.defineProperty(candidate, "material", {
    value: Buffer.from(params.value, "utf8"),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  if (params.environmentSource) {
    Object.defineProperty(candidate, "environmentSource", {
      value: {
        name: params.environmentSource.name,
        rawValue: Buffer.from(params.environmentSource.rawValue, "utf8"),
      },
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  return candidate;
}

function legacyEnvironmentKind(sourceName: string): VaultMigrationCandidate["kind"] {
  if (/PRIVATE_?KEY/iu.test(sourceName)) {
    return "private-key";
  }
  if (/PASSWORD/iu.test(sourceName)) {
    return "password";
  }
  if (/(?:API_?KEY|TOKEN|ACCESS_?KEY)/iu.test(sourceName)) {
    return "api-key";
  }
  if (/CREDENTIAL/iu.test(sourceName)) {
    return "credential-bundle";
  }
  return "secret-text";
}

function makeLegacyEnvironmentCandidate(params: {
  sourceType: "process-env" | "config-env";
  sourceName: string;
  value: string;
}): VaultMigrationCandidate {
  const material = Buffer.from(params.value, "utf8");
  const candidate: VaultMigrationCandidate = {
    sourceId: `${params.sourceType}:${params.sourceName}`,
    sourceType: params.sourceType,
    sourceName: params.sourceName,
    title: `Legacy credential from ${params.sourceName} (${
      params.sourceType === "process-env" ? "process environment" : "config environment"
    })`,
    kind: legacyEnvironmentKind(params.sourceName),
    providers: [`legacy-env:${params.sourceName.toLowerCase()}`],
    consumers: [],
    precedence: 0,
    status: "ready",
    tokenCredential: /TOKEN/iu.test(params.sourceName), // secret-scan-ok
    oauthCredential: false,
    authProfileProviders: [],
    shareWithTrustedAgents: false,
    material,
  };
  Object.defineProperty(candidate, "material", {
    value: material,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return candidate;
}

export function markVaultMigrationRelationships(candidates: VaultMigrationCandidate[]): void {
  for (const candidate of candidates) {
    candidate.duplicateSourceId = undefined;
    candidate.conflictGroupId = undefined;
  }
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const duplicate = candidates.slice(0, index).find((other) => other.material.equals(candidate.material));
    if (duplicate) {
      candidate.duplicateSourceId = duplicate.sourceId;
    }
  }

  for (const candidate of candidates) {
    const conflictedProviders = candidate.providers.filter((provider) => {
      const peers = candidates.filter((other) => other.providers.includes(provider));
      return peers.some((other) => !other.material.equals(candidate.material));
    });
    if (conflictedProviders.length > 0) {
      candidate.conflictGroupId = conflictId(conflictedProviders);
    }
  }
}

/** Discovers only declared provider credentials. Values never enter its report. */
export function discoverProviderEnvironmentCandidates(input: ProviderEnvironmentDiscoveryInput = {}): {
  candidates: VaultMigrationCandidate[];
  unknown: VaultMigrationUnknownCandidate[];
} {
  const providerMap = providersByEnvironmentName(input.config);
  const candidates: VaultMigrationCandidate[] = [];
  const unknown: VaultMigrationUnknownCandidate[] = [];
  for (const source of sourceValues(input)) {
    for (const [sourceName, rawValue] of Object.entries(source.values)) {
      const value = typeof rawValue === "string" ? rawValue.trim() : "";
      if (!value || isPlatformCredentialEnvironmentKey(sourceName)) {
        continue;
      }
      const providers = providerMap.get(sourceName);
      const rotation = providers?.length
        ? undefined
        : matchRotationEnvironment({ sourceName, value, providerMap, config: input.config });
      if (providers?.length) {
        candidates.push(makeCandidate({ sourceType: source.sourceType, sourceName, value, providers }));
      } else if (rotation) {
        rotation.values.forEach((entry, index) => {
          const expanded = rotation.values.length > 1;
          candidates.push(
            makeCandidate({
              sourceType: source.sourceType,
              sourceName: expanded ? `${sourceName}[${index + 1}]` : sourceName,
              value: entry,
              providers: rotation.providers,
              sourceId: expanded
                ? `${source.sourceType}:${sourceName}[${index + 1}]`
                : `${source.sourceType}:${sourceName}`,
              titleSuffix: expanded ? ` item ${index + 1}` : undefined,
              environmentSource: { name: sourceName, rawValue: value },
            }),
          );
        });
      } else if (SECRET_LIKE_ENV_NAME.test(sourceName) && !isKnownIntegrationEnvironmentName(sourceName)) {
        candidates.push(
          makeLegacyEnvironmentCandidate({
            sourceType: source.sourceType,
            sourceName,
            value,
          }),
        );
      }
    }
  }
  markVaultMigrationRelationships(candidates);
  candidates.sort((left, right) => left.precedence - right.precedence || left.sourceId.localeCompare(right.sourceId));
  unknown.sort((left, right) => left.sourceId.localeCompare(right.sourceId));
  return { candidates, unknown };
}

export function migrationCandidateReport(candidate: VaultMigrationCandidate): VaultMigrationCandidateReport {
  return {
    sourceId: candidate.sourceId,
    sourceType: candidate.sourceType,
    sourceName: candidate.sourceName,
    title: candidate.title,
    kind: candidate.kind,
    providers: [...candidate.providers],
    consumers: [...candidate.consumers],
    precedence: candidate.precedence,
    conflictGroupId: candidate.conflictGroupId,
    duplicateSourceId: candidate.duplicateSourceId,
    status: candidate.status,
  };
}
