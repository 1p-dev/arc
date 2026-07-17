import type { OAuthCredential, ResolvedOAuthCredential } from "../agents/auth-profiles/types.js";
import type { SecretRef } from "../config/types.secrets.js";
import { getVaultService } from "./runtime.js";
import type { VaultService } from "./service.js";
import type {
  VaultAuthorizationContext,
  VaultItemMetadata,
  VaultRef,
  VaultStoredItem,
} from "./types.js";

const OAUTH_BUNDLE_VERSION = 1;
const OAUTH_SOURCE_TYPE = "auth-profile-oauth";

type OAuthVaultBundle = {
  version: typeof OAUTH_BUNDLE_VERSION;
  profileId: string;
  provider: string;
  credential: Record<string, unknown>; // secret-scan-ok
};

type OAuthVaultDependencies = {
  service?: VaultService;
  managementContext?: VaultAuthorizationContext;
};

function unique(values: Array<string | undefined>): string[] {
  return [
    ...new Set(
      values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)),
    ),
  ];
}

function managementContext(): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "oauth-credential-owner",
    operator: true,
    consumer: "oauth-credential-owner",
    purpose: "store an OAuth credential bundle",
  };
}

function integrationContext(provider: string): VaultAuthorizationContext {
  const integration = `provider:${provider.trim().toLowerCase()}`;
  return {
    principalType: "integration",
    principalId: integration,
    consumer: integration,
    purpose: "provider OAuth authentication",
  };
}

function isNativeVaultRef(value: SecretRef | undefined): value is VaultRef {
  return value?.source === "vault" && value.provider === "easy";
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function oauthVaultSourceId(profileId: string): string {
  return `${OAUTH_SOURCE_TYPE}:${profileId.trim().toLowerCase()}`;
}

export function isVaultBackedOAuthCredential(
  credential: OAuthCredential, // secret-scan-ok
): credential is OAuthCredential & { oauthRef: VaultRef } {
  return isNativeVaultRef(credential.oauthRef);
}

function publicOAuthCredential(
  credential: OAuthCredential, // secret-scan-ok
  ref: VaultRef,
  metadata: Record<string, string> = {},
): OAuthCredential {
  const accountId = nonEmptyString(credential.accountId);
  const enterpriseUrl = nonEmptyString(credential.enterpriseUrl);
  const projectId = nonEmptyString(credential.projectId);
  return {
    type: "oauth",
    provider: credential.provider,
    expires: credential.expires,
    oauthRef: ref,
    ...(credential.clientId ? { clientId: credential.clientId } : {}),
    ...(credential.email ? { email: credential.email } : {}),
    ...(accountId ? { accountId } : {}),
    ...(enterpriseUrl ? { enterpriseUrl } : {}),
    ...(projectId ? { projectId } : {}),
    metadata: { ...credential.metadata, ...metadata },
  };
}

function bundleCredential(
  credential: OAuthCredential /* secret-scan-ok */,
): Record<string, unknown> {
  const {
    oauthRef: _oauthRef,
    metadata: _metadata,
    type: _type,
    provider: _provider,
    email: _email,
    ...secret
  } = credential;
  return secret;
}

export function serializeOAuthCredentialBundle(params: {
  profileId: string;
  credential: OAuthCredential; // secret-scan-ok
}): Buffer {
  const access = nonEmptyString(params.credential.access);
  const refresh = nonEmptyString(params.credential.refresh);
  if (!access || !refresh) {
    throw new Error(`OAuth profile ${params.profileId} has incomplete credential material`);
  }
  return Buffer.from(
    JSON.stringify({
      version: OAUTH_BUNDLE_VERSION,
      profileId: params.profileId,
      provider: params.credential.provider,
      credential: {
        ...bundleCredential(params.credential),
        access,
        refresh,
        expires: params.credential.expires,
      },
    } satisfies OAuthVaultBundle),
    "utf8",
  );
}

function parseOAuthCredentialBundle(params: {
  material: Uint8Array;
  profileId: string;
  credential: OAuthCredential; // secret-scan-ok
}): ResolvedOAuthCredential {
  let bundle: OAuthVaultBundle;
  try {
    bundle = JSON.parse(Buffer.from(params.material).toString("utf8")) as OAuthVaultBundle;
  } catch (error) {
    throw new Error(`OAuth vault bundle for ${params.profileId} is invalid`, { cause: error });
  }
  if (
    bundle.version !== OAUTH_BUNDLE_VERSION ||
    bundle.profileId !== params.profileId ||
    bundle.provider !== params.credential.provider ||
    !bundle.credential ||
    typeof bundle.credential !== "object" ||
    Array.isArray(bundle.credential)
  ) {
    throw new Error(`OAuth vault bundle for ${params.profileId} does not match its profile`);
  }
  const access = nonEmptyString(bundle.credential.access);
  const refresh = nonEmptyString(bundle.credential.refresh);
  const expires = bundle.credential.expires;
  if (!access || !refresh || typeof expires !== "number" || !Number.isFinite(expires)) {
    throw new Error(`OAuth vault bundle for ${params.profileId} is incomplete`);
  }
  return {
    ...params.credential,
    ...bundle.credential,
    type: "oauth",
    provider: params.credential.provider,
    access,
    refresh,
    expires,
  } as ResolvedOAuthCredential;
}

export async function resolveOAuthCredential(params: {
  profileId: string;
  credential: OAuthCredential; // secret-scan-ok
  service?: VaultService;
}): Promise<ResolvedOAuthCredential> {
  const access = nonEmptyString(params.credential.access);
  const refresh = nonEmptyString(params.credential.refresh);
  if (access && refresh) {
    return { ...params.credential, access, refresh } as ResolvedOAuthCredential;
  }
  if (!isVaultBackedOAuthCredential(params.credential)) {
    throw new Error(`OAuth profile ${params.profileId} has no resolvable credential material`);
  }
  const service = params.service ?? (await getVaultService());
  const material = await service.resolveForIntegration(
    integrationContext(params.credential.provider),
    params.credential.oauthRef.id,
  );
  try {
    return parseOAuthCredentialBundle({
      material,
      profileId: params.profileId,
      credential: params.credential, // secret-scan-ok
    });
  } finally {
    material.fill(0);
  }
}

function itemMetadata(params: {
  profileId: string;
  credential: OAuthCredential; // secret-scan-ok
  existing?: VaultStoredItem;
}): VaultItemMetadata {
  const provider = params.credential.provider.trim().toLowerCase();
  const previous = params.existing?.metadata;
  const integration = `provider:${provider}`;
  return {
    kind: "oauth-bundle",
    title: previous?.title ?? `${provider} OAuth account (${params.profileId})`,
    description:
      previous?.description ?? `OAuth credential bundle for provider profile ${params.profileId}.`,
    tags: unique([...(previous?.tags ?? []), "oauth", "provider", provider]),
    aliases: unique([
      ...(previous?.aliases ?? []),
      params.profileId,
      `${provider} oauth`,
      params.credential.email,
    ]),
    provenance: {
      ...previous?.provenance,
      sourceType: OAUTH_SOURCE_TYPE,
      sourceId: oauthVaultSourceId(params.profileId),
      sourceName: params.profileId,
      provider,
      accountHint: params.credential.email ?? nonEmptyString(params.credential.accountId),
      consumers: unique([...(previous?.provenance?.consumers ?? []), integration]),
      importedAt: previous?.provenance?.importedAt ?? Date.now(),
    },
  };
}

export async function storeOAuthCredential(params: {
  profileId: string;
  credential: OAuthCredential; // secret-scan-ok
  dependencies?: OAuthVaultDependencies;
  metadata?: Record<string, string>;
}): Promise<{
  credential: OAuthCredential /* secret-scan-ok */;
  item: VaultStoredItem;
  ref: VaultRef;
}> {
  const service = params.dependencies?.service ?? (await getVaultService());
  const context = params.dependencies?.managementContext ?? managementContext();
  const sourceId = oauthVaultSourceId(params.profileId);
  const existing = await service.findImportedItem(context, sourceId);
  const material = serializeOAuthCredentialBundle(params);
  let item: VaultStoredItem;
  try {
    const metadata = itemMetadata({
      profileId: params.profileId,
      credential: params.credential, // secret-scan-ok
      existing,
    });
    item = existing
      ? await service.replaceItem(context, existing.id, { metadata, material })
      : await service.createItem(context, { metadata, material });
  } finally {
    material.fill(0);
  }
  const integration = `provider:${params.credential.provider.trim().toLowerCase()}`;
  const grants = await service.listItemGrants(context, item.id);
  if (
    !grants.some(
      (grant) =>
        grant.principalType === "integration" &&
        grant.principalId === integration &&
        grant.actions.includes("use"),
    )
  ) {
    await service.grantItem(context, {
      itemId: item.id,
      principalType: "integration",
      principalId: integration,
      actions: ["use"],
    });
  }
  const ref: VaultRef = { source: "vault", provider: "easy", id: item.id };
  return {
    item,
    ref,
    credential: publicOAuthCredential(params.credential, ref, params.metadata), // secret-scan-ok
  };
}

export async function rotateOAuthCredential(params: {
  profileId: string;
  stored: OAuthCredential & { oauthRef: VaultRef };
  credential: OAuthCredential; // secret-scan-ok
  service?: VaultService;
  metadata?: Record<string, string>;
}): Promise<OAuthCredential> {
  if (params.credential.provider !== params.stored.provider) {
    throw new Error(`OAuth refresh provider mismatch for ${params.profileId}`);
  }
  const service = params.service ?? (await getVaultService());
  const material = serializeOAuthCredentialBundle({
    profileId: params.profileId,
    credential: params.credential, // secret-scan-ok
  });
  try {
    await service.replaceForIntegration(
      integrationContext(params.stored.provider),
      params.stored.oauthRef.id,
      material,
    );
  } finally {
    material.fill(0);
  }
  return publicOAuthCredential(params.credential, params.stored.oauthRef, params.metadata);
}

export function buildVaultBackedOAuthCredential(params: {
  credential: OAuthCredential; // secret-scan-ok
  ref: VaultRef;
  metadata?: Record<string, string>;
}): OAuthCredential {
  return publicOAuthCredential(params.credential, params.ref, params.metadata);
}
