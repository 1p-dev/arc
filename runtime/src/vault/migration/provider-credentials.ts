import {
  loadAuthProfileStore,
  resolveAuthProfileOrder,
  type AuthProfileCredential,
  type AuthProfileStore,
} from "../../agents/auth-profiles.js";
import { storedSecretRefOf } from "../../agents/auth-profiles/machine-sign-in-credential.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { oauthVaultSourceId, serializeOAuthCredentialBundle } from "../oauth-credentials.js";
import { discoverIntegrationEnvironmentCandidates } from "./integration-env.js";
import {
  discoverProviderEnvironmentCandidates,
  markVaultMigrationRelationships,
  type ProviderEnvironmentDiscoveryInput,
} from "./provider-env.js";
import type { VaultMigrationCandidate, VaultMigrationUnknownCandidate } from "./types.js";

export type ProviderCredentialDiscoveryInput = ProviderEnvironmentDiscoveryInput & {
  authStore?: AuthProfileStore;
};

type EnvironmentSecret = {
  sourceType: "process-env" | "config-env";
  name: string;
  value: string;
};

function environmentSecrets(input: ProviderCredentialDiscoveryInput, name: string): EnvironmentSecret[] {
  const configEnv = input.config?.env?.vars as Record<string, string | undefined> | undefined;
  const processEnv = input.env ?? process.env;
  return [
    { sourceType: "process-env" as const, name, value: processEnv[name]?.trim() ?? "" },
    { sourceType: "config-env" as const, name, value: configEnv?.[name]?.trim() ?? "" },
  ].filter((entry) => entry.value.length > 0);
}

function sourcePrecedence(candidate: VaultMigrationCandidate): number {
  if (candidate.sourceType === "auth-profile") {
    return 0;
  }
  if (candidate.sourceType === "process-env") {
    return 1;
  }
  if (candidate.sourceType === "config-env") {
    return 2;
  }
  return 3;
}

function nativeVaultRef(credential: AuthProfileCredential /* secret-scan-ok */): boolean {
  return storedSecretRefOf(credential)?.source === "vault";
}

function authProfileCandidate(params: {
  profileId: string;
  credential: Extract<AuthProfileCredential, { type: "api_key" | "token" }>; // secret-scan-ok
  precedence: number;
}): VaultMigrationCandidate | undefined {
  const materialValue = params.credential.type === "api_key" ? params.credential.key : params.credential.token;
  const material = typeof materialValue === "string" ? materialValue.trim() : "";
  if (!material || nativeVaultRef(params.credential)) {
    return undefined;
  }
  const provider = params.credential.provider.trim().toLowerCase();
  const sourceId = `auth-profile:${params.profileId}`;
  const candidate = {
    sourceId,
    sourceType: "auth-profile" as const,
    sourceName: params.profileId,
    title: `${provider} ${params.credential.type === "token" ? "token" : "API key"} from auth profile ${params.profileId}`,
    kind: "api-key" as const,
    providers: [provider],
    consumers: [`provider:${provider}`],
    precedence: params.precedence,
    status: "ready" as const,
    tokenCredential: params.credential.type === "token", // secret-scan-ok
    oauthCredential: false,
  } as VaultMigrationCandidate;
  Object.defineProperty(candidate, "material", {
    value: Buffer.from(material, "utf8"),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return candidate;
}

function oauthProfileCandidate(params: {
  profileId: string;
  credential: Extract<AuthProfileCredential, { type: "oauth" }>; // secret-scan-ok
  precedence: number;
}): VaultMigrationCandidate | undefined {
  if (nativeVaultRef(params.credential)) {
    return undefined;
  }
  if (!params.credential.access?.trim() || !params.credential.refresh?.trim()) {
    return undefined;
  }
  const provider = params.credential.provider.trim().toLowerCase();
  const sourceId = oauthVaultSourceId(params.profileId);
  const candidate = {
    sourceId,
    sourceType: "auth-profile" as const,
    sourceName: params.profileId,
    title: `${provider} OAuth account from auth profile ${params.profileId}`,
    kind: "oauth-bundle" as const,
    providers: [provider],
    consumers: [`provider:${provider}`],
    precedence: params.precedence,
    status: "ready" as const,
    tokenCredential: false,
    oauthCredential: true,
  } as VaultMigrationCandidate;
  Object.defineProperty(candidate, "material", {
    value: serializeOAuthCredentialBundle({
      profileId: params.profileId,
      credential: params.credential, // secret-scan-ok
    }),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return candidate;
}

function discoverAuthProfileCandidates(input: {
  store: AuthProfileStore;
  config?: PlayerOneConfig;
  chutesClientSecret?: string;
}): {
  candidates: VaultMigrationCandidate[];
  unknown: VaultMigrationUnknownCandidate[];
} {
  const candidates: VaultMigrationCandidate[] = [];
  const unknown: VaultMigrationUnknownCandidate[] = [];
  const orderByProvider = new Map<string, string[]>();
  for (const [profileId, credential] of Object.entries(input.store.profiles)) {
    // A sign-in held on a computer holds no secret, so there is nothing of it to move into the Vault.
    if (credential.type === "machine") {
      continue;
    }
    const provider = credential.provider.trim().toLowerCase();
    let order = orderByProvider.get(provider);
    if (!order) {
      order = resolveAuthProfileOrder({
        cfg: input.config,
        store: input.store,
        provider,
      });
      orderByProvider.set(provider, order);
    }
    const precedence = Math.max(0, order.indexOf(profileId));
    if (credential.type === "oauth") {
      const candidateCredential =
        provider === "chutes" && !credential.clientSecret && input.chutesClientSecret
          ? { ...credential, clientSecret: input.chutesClientSecret } // secret-scan-ok
          : credential;
      const candidate = oauthProfileCandidate({
        profileId,
        credential: candidateCredential, // secret-scan-ok
        precedence,
      });
      if (candidate) {
        candidates.push(candidate);
      } else if (credential.oauthRef && credential.oauthRef.source !== "vault") {
        unknown.push({
          sourceId: `auth-profile:${profileId}:${credential.oauthRef.source}`,
          sourceType: "auth-profile",
          sourceName: profileId,
          status: "review-required",
        });
      } else if (!nativeVaultRef(credential)) {
        unknown.push({
          sourceId: `auth-profile:${profileId}`,
          sourceType: "auth-profile",
          sourceName: profileId,
          status: "review-required",
        });
      }
      continue;
    }
    const candidate = authProfileCandidate({ profileId, credential, precedence });
    if (candidate) {
      candidates.push(candidate);
      continue;
    }
    const ref = credential.type === "api_key" ? credential.keyRef : credential.tokenRef;
    if (ref && ref.source !== "vault") {
      unknown.push({
        sourceId: `auth-profile:${profileId}:${ref.source}`,
        sourceType: "auth-profile",
        sourceName: profileId,
        status: "review-required",
      });
    }
  }
  return { candidates, unknown };
}

function chutesClientSecretCandidate(secret: EnvironmentSecret /* secret-scan-ok */): VaultMigrationCandidate {
  const material = Buffer.from(secret.value, "utf8");
  const candidate: VaultMigrationCandidate = {
    sourceId: `${secret.sourceType}:${secret.name}`,
    sourceType: secret.sourceType,
    sourceName: secret.name,
    title: `Chutes OAuth client secret from ${secret.name} (${
      secret.sourceType === "process-env" ? "process environment" : "config environment"
    })`,
    kind: "secret-text",
    providers: ["chutes-oauth-client"],
    consumers: ["provider:chutes"],
    precedence: 0,
    status: "ready",
    tokenCredential: false,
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

/** Discovers provider ENV/config aliases and plaintext auth profiles together. */
export function discoverProviderCredentialCandidates(input: ProviderCredentialDiscoveryInput = {}): {
  candidates: VaultMigrationCandidate[];
  unknown: VaultMigrationUnknownCandidate[];
} {
  const environment = discoverProviderEnvironmentCandidates(input);
  const integrations = discoverIntegrationEnvironmentCandidates(input);
  const chutesClientSecrets = environmentSecrets(input, "CHUTES_CLIENT_SECRET"); // secret-scan-ok
  const authProfiles = discoverAuthProfileCandidates({
    store: input.authStore ?? loadAuthProfileStore({ mode: "canonical-no-external-sync" }),
    config: input.config,
    chutesClientSecret: chutesClientSecrets[0]?.value, // secret-scan-ok
  });
  const hasMigratableChutesOAuth = authProfiles.candidates.some(
    (candidate) => candidate.oauthCredential && candidate.providers.includes("chutes"),
  );
  const chutesClientCandidates = hasMigratableChutesOAuth ? chutesClientSecrets.map(chutesClientSecretCandidate) : [];
  const chutesClientUnknown =
    chutesClientSecrets.length > 0 && !hasMigratableChutesOAuth
      ? chutesClientSecrets.map((secret) => ({
          sourceId: `${secret.sourceType}:${secret.name}`,
          sourceType: secret.sourceType,
          sourceName: secret.name,
          status: "review-required" as const,
        }))
      : [];
  const candidates = [
    ...environment.candidates,
    ...integrations.candidates,
    ...chutesClientCandidates,
    ...authProfiles.candidates,
  ];
  markVaultMigrationRelationships(candidates);
  candidates.sort(
    (left, right) =>
      left.providers.join(",").localeCompare(right.providers.join(",")) ||
      sourcePrecedence(left) - sourcePrecedence(right) ||
      left.precedence - right.precedence ||
      left.sourceId.localeCompare(right.sourceId),
  );
  const unknown = [
    ...environment.unknown,
    ...integrations.unknown,
    ...chutesClientUnknown,
    ...authProfiles.unknown,
  ].toSorted((left, right) => left.sourceId.localeCompare(right.sourceId));
  return { candidates, unknown };
}
