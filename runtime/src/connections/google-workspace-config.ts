import { randomBytes } from "node:crypto";
import type { SessionInputOrigin } from "../agents/session-input/types.js";
import { PLAYER_ONE_GATEWAY_LISTEN_URL_ENV, readPlayerOneEnv } from "../canon/env-names.js";
import type { VaultService } from "../vault/service.js";
import type { VaultAuthorizationContext, VaultItemMetadata, VaultRef, VaultStoredItem } from "../vault/types.js";
import { GOOGLE_WORKSPACE_BROKER_CONSUMER } from "./google-workspace-oauth.js";

export const GOOGLE_WORKSPACE_ADAPTER_ID = "google-workspace";
export const GOOGLE_WORKSPACE_CALLBACK_PATH = "/oauth/google-workspace/callback";
export const GOOGLE_WORKSPACE_SETUP_CONSUMER = "google-workspace-setup";

const IDENTITY_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
] as const;

const SERVICE_CATALOGUE = {
  calendar: {
    api: "Google Calendar API",
    readonly: "https://www.googleapis.com/auth/calendar.readonly",
    readwrite: "https://www.googleapis.com/auth/calendar",
  },
  docs: {
    api: "Google Docs API",
    readonly: "https://www.googleapis.com/auth/documents.readonly",
    readwrite: "https://www.googleapis.com/auth/documents",
  },
  drive: {
    api: "Google Drive API",
    readonly: "https://www.googleapis.com/auth/drive.readonly",
    readwrite: "https://www.googleapis.com/auth/drive",
  },
  gmail: {
    api: "Gmail API",
    readonly: "https://www.googleapis.com/auth/gmail.readonly",
    readwrite: "https://www.googleapis.com/auth/gmail.modify",
  },
  sheets: {
    api: "Google Sheets API",
    readonly: "https://www.googleapis.com/auth/spreadsheets.readonly",
    readwrite: "https://www.googleapis.com/auth/spreadsheets",
  },
  slides: {
    api: "Google Slides API",
    readonly: "https://www.googleapis.com/auth/presentations.readonly",
    readwrite: "https://www.googleapis.com/auth/presentations",
  },
  tasks: {
    api: "Google Tasks API",
    readonly: "https://www.googleapis.com/auth/tasks.readonly",
    readwrite: "https://www.googleapis.com/auth/tasks",
  },
} as const;

/**
 * The opt-in Gmail settings option (operator ruling, 2026-10-01). Gmail's
 * read/write scope above is `gmail.modify`, and Google refuses every write
 * under `users.settings` to it: creating or deleting a filter and changing the
 * vacation reply need `gmail.settings.basic`, so reconnecting with the same
 * choices can never fix a refused filter. The option adds that one scope, and
 * only to a connection that already has Gmail with read/write access. It never
 * adds `gmail.settings.sharing` (forwarding, delegates, send-as aliases).
 */
export const GMAIL_SETTINGS = {
  option: "gmailSettings",
  capability: "gmail-settings",
  service: "gmail",
  access: "readwrite",
  label: "Gmail settings: filters and vacation reply",
  description:
    "Filters can archive, delete or relabel incoming mail. Off unless you turn it on; needs Gmail with read and write access.",
  scope: "https://www.googleapis.com/auth/gmail.settings.basic",
} as const;

export type GoogleWorkspaceService = keyof typeof SERVICE_CATALOGUE;
export type GoogleWorkspaceAccess = "readonly" | "readwrite";
export type GoogleWorkspaceOptions = {
  services: GoogleWorkspaceService[];
  access: GoogleWorkspaceAccess;
  gmailSettings: boolean;
};

/** What a connection can be used for: each service, plus the opt-in Gmail settings. */
export type GoogleWorkspaceCapability = GoogleWorkspaceService | typeof GMAIL_SETTINGS.capability;
export type GoogleWorkspaceGrantedAccess = GoogleWorkspaceAccess | "none";

export type GoogleWorkspaceRequirements = GoogleWorkspaceOptions & {
  callbackUrl: string;
  apis: string[];
  scopes: string[];
};

export function isGoogleWorkspaceCapability(value: string): value is GoogleWorkspaceCapability {
  return value === GMAIL_SETTINGS.capability || Object.hasOwn(SERVICE_CATALOGUE, value);
}

/**
 * The access a set of granted OAuth scopes gives one capability. Status
 * reporting and the use check both read this, so what a connection reports
 * is exactly what it will be allowed to do.
 */
export function grantedGoogleWorkspaceAccess(
  scopes: readonly string[],
  capability: GoogleWorkspaceCapability,
): GoogleWorkspaceGrantedAccess {
  if (capability === GMAIL_SETTINGS.capability) {
    return grantedGoogleWorkspaceAccess(scopes, GMAIL_SETTINGS.service) === GMAIL_SETTINGS.access &&
      scopes.includes(GMAIL_SETTINGS.scope)
      ? GMAIL_SETTINGS.access
      : "none";
  }
  const service = SERVICE_CATALOGUE[capability];
  if (scopes.includes(service.readwrite)) {
    return "readwrite";
  }
  return scopes.includes(service.readonly) ? "readonly" : "none";
}

/** Every capability in a stable order, with the access the granted scopes cover. */
export function describeGoogleWorkspaceGrant(
  scopes: readonly string[],
): Array<{ capability: GoogleWorkspaceCapability; access: GoogleWorkspaceGrantedAccess }> {
  const capabilities: GoogleWorkspaceCapability[] = [
    ...(Object.keys(SERVICE_CATALOGUE) as GoogleWorkspaceService[]).toSorted(),
    GMAIL_SETTINGS.capability,
  ];
  return capabilities.map((capability) => ({
    capability,
    access: grantedGoogleWorkspaceAccess(scopes, capability),
  }));
}

export type GoogleOAuthWebClient = {
  clientId: string;
  clientSecret: string;
};

export function uniqueStrings(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}

export function optionalText(value: unknown, maxLength = 1_024): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  // oxlint-disable-next-line no-control-regex -- a NUL or newline in a config value is what this rejects.
  if (!normalized || normalized.length > maxLength || /[\0\r\n]/u.test(normalized)) {
    return undefined;
  }
  return normalized;
}

export function optionalEmail(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (
    !normalized ||
    normalized.length > 320 ||
    // oxlint-disable-next-line no-control-regex -- a NUL or newline in a config value is what this rejects.
    /[\0\r\n]/u.test(normalized) ||
    !/^[^@\s]+@[^@\s]+$/u.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

function canonicalHttpsUrl(value: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid HTTPS URL`);
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`${label} must be a valid HTTPS URL`);
  }
  return parsed.toString();
}

export function resolveGoogleWorkspaceCallbackUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw =
    env.PLAYER_ONE_GATEWAY_PUBLIC_URL?.trim() || env.PLAYER_ONE_PUBLIC_URL?.trim() || readPlayerOneEnv(env, PLAYER_ONE_GATEWAY_LISTEN_URL_ENV);
  if (!raw) {
    throw new Error("This Player One instance has no public gateway URL configured for OAuth callbacks");
  }
  const base = canonicalHttpsUrl(raw.replace(/\/+$/u, ""), "public gateway URL");
  return new URL(GOOGLE_WORKSPACE_CALLBACK_PATH, base).toString();
}

export function normalizeGoogleWorkspaceOptions(input: Record<string, unknown>): GoogleWorkspaceOptions {
  const rawServices = input.services;
  if (!Array.isArray(rawServices) || rawServices.length === 0 || rawServices.length > 7) {
    throw new Error("select between one and seven supported Google Workspace services");
  }
  const services = rawServices.map((entry) => (typeof entry === "string" ? entry.trim().toLowerCase() : ""));
  if (services.some((service) => !Object.hasOwn(SERVICE_CATALOGUE, service))) {
    throw new Error(`services must use: ${Object.keys(SERVICE_CATALOGUE).toSorted().join(", ")}`);
  }
  const access = input.access === undefined ? "readwrite" : input.access;
  if (access !== "readonly" && access !== "readwrite") {
    throw new Error("access must be readonly or readwrite");
  }
  // A form's unanswered optional confirm arrives as null; off is the default.
  const gmailSettings = input.gmailSettings ?? false;
  if (typeof gmailSettings !== "boolean") {
    throw new Error("gmailSettings must be true or false");
  }
  if (gmailSettings && (!services.includes(GMAIL_SETTINGS.service) || access !== GMAIL_SETTINGS.access)) {
    throw new Error(
      "Gmail settings needs Gmail selected with read and write access. Select Gmail and read/write, or leave Gmail settings off.",
    );
  }
  return {
    services: [...new Set(services as GoogleWorkspaceService[])].toSorted(),
    access,
    gmailSettings,
  };
}

/**
 * The options an OAuth intent row keeps. Gmail settings is written only when it
 * is on, so a connection that does not opt in stores exactly what it did before.
 */
export function googleWorkspaceIntentOptions(options: GoogleWorkspaceOptions): Record<string, unknown> {
  return {
    services: options.services,
    access: options.access,
    ...(options.gmailSettings ? { [GMAIL_SETTINGS.option]: true } : {}),
  };
}

/** The one derivation of the OAuth scopes a set of choices requests. */
export function googleWorkspaceScopes(options: GoogleWorkspaceOptions): string[] {
  return uniqueStrings([
    ...IDENTITY_SCOPES,
    ...options.services.map((service) => SERVICE_CATALOGUE[service][options.access]),
    ...(options.gmailSettings ? [GMAIL_SETTINGS.scope] : []),
  ]).toSorted((left, right) => {
    if (left === "openid") {
      return -1;
    }
    if (right === "openid") {
      return 1;
    }
    return left.localeCompare(right);
  });
}

export function parseGoogleWorkspaceIntentOptions(input: Record<string, unknown>): GoogleWorkspaceOptions {
  if (input.access !== "readonly" && input.access !== "readwrite") {
    throw new Error("Google Workspace OAuth intent is corrupt");
  }
  try {
    return normalizeGoogleWorkspaceOptions(input);
  } catch {
    throw new Error("Google Workspace OAuth intent is corrupt");
  }
}

export function getGoogleWorkspaceConnectionRequirements(
  input: Record<string, unknown>,
  dependencies: { callbackUrl?: string; env?: NodeJS.ProcessEnv } = {},
): GoogleWorkspaceRequirements {
  const options = normalizeGoogleWorkspaceOptions(input);
  const callbackUrl = canonicalHttpsUrl(
    dependencies.callbackUrl ?? resolveGoogleWorkspaceCallbackUrl(dependencies.env),
    "Google Workspace callback URL",
  );
  return {
    ...options,
    callbackUrl,
    apis: options.services.map((service) => SERVICE_CATALOGUE[service].api).toSorted(),
    scopes: googleWorkspaceScopes(options),
  };
}

export function parseVaultRef(value: unknown): VaultRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("credentialRef must be the native Vault reference from secure capture");
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => !["source", "provider", "id"].includes(key)) ||
    record.source !== "vault" ||
    record.provider !== "easy"
  ) {
    throw new Error("credentialRef must be the native Vault reference from secure capture");
  }
  const id = optionalText(record.id, 200);
  if (!id) {
    throw new Error("credentialRef must include an item ID");
  }
  return { source: "vault", provider: "easy", id };
}

export function parseGoogleOAuthWebClient(material: Uint8Array, expectedCallbackUrl: string): GoogleOAuthWebClient {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(material).toString("utf8")) as unknown;
  } catch {
    throw new Error("Google OAuth client JSON is invalid");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Google OAuth client JSON is invalid");
  }
  const root = parsed as Record<string, unknown>;
  if (root.installed !== undefined && root.web === undefined) {
    throw new Error("Google OAuth client must be a Web application client");
  }
  if (!root.web || typeof root.web !== "object" || Array.isArray(root.web)) {
    throw new Error("Google OAuth client must be a Web application client");
  }
  const web = root.web as Record<string, unknown>;
  const clientId = optionalText(web.client_id, 32 * 1_024);
  const clientSecret = optionalText(web.client_secret, 32 * 1_024); // secret-scan-ok: captured client JSON
  const redirectUris = Array.isArray(web.redirect_uris)
    ? web.redirect_uris.filter((value): value is string => typeof value === "string")
    : [];
  if (!clientId || !clientId.endsWith(".apps.googleusercontent.com") || !clientSecret) {
    throw new Error("Google OAuth web client JSON is incomplete");
  }
  const expected = canonicalHttpsUrl(expectedCallbackUrl, "Google Workspace callback URL");
  const hasExpectedCallback = redirectUris.some((candidate) => {
    try {
      return canonicalHttpsUrl(candidate, "Google OAuth redirect URI") === expected;
    } catch {
      return false;
    }
  });
  if (!hasExpectedCallback) {
    throw new Error(`add ${expected} as an authorised redirect URI in the Google OAuth client`);
  }
  return { clientId, clientSecret };
}

export function normalizeConnectionOrigin(value: SessionInputOrigin | undefined): SessionInputOrigin | undefined {
  if (!value) {
    return undefined;
  }
  const provider = optionalText(value.provider, 200);
  const accountId = optionalText(value.accountId, 200);
  const to = optionalText(value.to, 1_024);
  const threadId =
    typeof value.threadId === "number" && Number.isSafeInteger(value.threadId)
      ? value.threadId
      : optionalText(value.threadId, 500);
  if (!provider && !accountId && !to && threadId === undefined) {
    return undefined;
  }
  return {
    ...(provider ? { provider } : {}),
    ...(accountId ? { accountId } : {}),
    ...(to ? { to } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
  };
}

export function newOAuthState(): string {
  return randomBytes(32).toString("base64url");
}

export function validateOAuthState(value: string): string {
  const state = value.trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(state)) {
    throw new Error("Google Workspace OAuth state is invalid");
  }
  return state;
}

export function buildGoogleAuthorisationUrl(input: {
  clientId: string;
  callbackUrl: string;
  scopes: string[];
  state: string;
}): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.callbackUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", input.scopes.join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", input.state);
  return url.toString();
}

export function connectionOperatorContext(projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "connections",
    projectId,
    consumer: "connections",
    purpose: "manage a tenant-owned external connection",
    operator: true,
  };
}

export function googleSetupContext(projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "integration",
    principalId: GOOGLE_WORKSPACE_SETUP_CONSUMER,
    projectId,
    consumer: GOOGLE_WORKSPACE_SETUP_CONSUMER,
    purpose: "complete a tenant-owned Google Workspace OAuth exchange",
  };
}

function intentSourceId(intentId: string): string {
  return `google-workspace-oauth:${intentId}`;
}

export function metadataHasGoogleIntent(metadata: VaultItemMetadata, intentId: string): boolean {
  const expected = intentSourceId(intentId);
  return (
    metadata.provenance?.sourceId === expected ||
    metadata.provenance?.sources?.some((source) => source.sourceId === expected) === true
  );
}

export function connectedGoogleMetadata(
  previous: VaultItemMetadata,
  intentId: string,
  accountEmail?: string,
): VaultItemMetadata {
  const provenance = previous.provenance;
  const primarySource =
    provenance?.sourceId && provenance.sourceType
      ? [
          {
            sourceType: provenance.sourceType,
            sourceId: provenance.sourceId,
            sourceName: provenance.sourceName,
          },
        ]
      : [];
  const sources = [
    ...new Map(
      [
        ...primarySource,
        ...(provenance?.sources ?? []),
        {
          sourceType: "google-workspace-oauth",
          sourceId: intentSourceId(intentId),
          sourceName: "Google Workspace OAuth",
        },
      ].map((source) => [source.sourceId, source]),
    ).values(),
  ];
  return {
    kind: "oauth-bundle",
    exposure: "secure-only",
    title: accountEmail ? `Google Workspace (${accountEmail})` : "Google Workspace",
    description: "Tenant-owned Google Workspace OAuth connection used through Player One Vault.",
    tags: uniqueStrings([...previous.tags, "google-workspace", "oauth"]),
    aliases: uniqueStrings([...previous.aliases, "google workspace", "gws", accountEmail]),
    provenance: {
      ...provenance,
      sourceType: provenance?.sourceType ?? "google-workspace-oauth",
      sourceId: provenance?.sourceId ?? intentSourceId(intentId),
      sourceName: provenance?.sourceName ?? "Google Workspace OAuth",
      sources,
      provider: GOOGLE_WORKSPACE_BROKER_CONSUMER,
      accountHint: accountEmail ?? provenance?.accountHint,
      consumers: uniqueStrings([...(provenance?.consumers ?? []), GOOGLE_WORKSPACE_BROKER_CONSUMER]),
    },
  };
}

export function disconnectedGoogleMetadata(previous: VaultItemMetadata): VaultItemMetadata {
  const provenance = previous.provenance;
  const nextProvenance = provenance
    ? {
        ...provenance,
        provider: undefined,
        accountHint: undefined,
        consumers: provenance.consumers?.filter((consumer) => consumer !== GOOGLE_WORKSPACE_BROKER_CONSUMER),
      }
    : undefined;
  return {
    ...previous,
    kind: "credential-bundle",
    title: "Google Workspace OAuth client",
    description: "Tenant-owned Google OAuth web client, currently disconnected.",
    tags: uniqueStrings(previous.tags.filter((tag) => tag !== "oauth")),
    aliases: uniqueStrings([...previous.aliases, "google workspace", "gws"]),
    provenance: nextProvenance,
  };
}

export async function ensureGoogleRuntimeGrant(
  service: VaultService,
  management: VaultAuthorizationContext,
  item: VaultStoredItem,
): Promise<void> {
  const grants = await service.listItemGrants(management, item.id);
  if (
    grants.some(
      (grant) =>
        grant.effect === "allow" &&
        grant.principalType === "integration" &&
        grant.principalId === GOOGLE_WORKSPACE_BROKER_CONSUMER &&
        grant.expiresAt === undefined &&
        grant.actions.includes("use"),
    )
  ) {
    return;
  }
  await service.grantItem(management, {
    itemId: item.id,
    principalType: "integration",
    principalId: GOOGLE_WORKSPACE_BROKER_CONSUMER,
    projectId: item.projectId,
    actions: ["use"],
  });
}

export async function revokeGoogleIntegrationGrants(
  service: VaultService,
  management: VaultAuthorizationContext,
  itemId: string,
): Promise<void> {
  const grants = await service.listItemGrants(management, itemId);
  const targets = grants.filter(
    (grant) =>
      grant.principalType === "integration" &&
      (grant.principalId === GOOGLE_WORKSPACE_BROKER_CONSUMER || grant.principalId === GOOGLE_WORKSPACE_SETUP_CONSUMER),
  );
  await Promise.all(targets.map((grant) => service.revokeGrant(management, grant.id).catch(() => undefined)));
}
