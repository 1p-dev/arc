import { randomBytes } from "node:crypto";
import type { SessionInputOrigin } from "../agents/session-input/types.js";
import type { VaultService } from "../vault/service.js";
import type {
  VaultAuthorizationContext,
  VaultItemMetadata,
  VaultRef,
  VaultStoredItem,
} from "../vault/types.js";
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

export type GoogleWorkspaceService = keyof typeof SERVICE_CATALOGUE;
export type GoogleWorkspaceAccess = "readonly" | "readwrite";
export type GoogleWorkspaceOptions = {
  services: GoogleWorkspaceService[];
  access: GoogleWorkspaceAccess;
};

export type GoogleWorkspaceRequirements = GoogleWorkspaceOptions & {
  callbackUrl: string;
  apis: string[];
  scopes: string[];
};

export type GoogleOAuthWebClient = {
  clientId: string;
  clientSecret: string;
};

export function uniqueStrings(values: Array<string | undefined>): string[] {
  return [
    ...new Set(
      values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)),
    ),
  ];
}

export function optionalText(value: unknown, maxLength = 1_024): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength || /[\0\r\n]/u.test(normalized)) {
    return undefined;
  }
  return normalized;
}

export function optionalEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (
    !normalized ||
    normalized.length > 320 ||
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
    env.OPENCLAW_GATEWAY_PUBLIC_URL?.trim() ||
    env.OPENCLAW_PUBLIC_URL?.trim() ||
    env.OPENCLAW_GATEWAY_URL?.trim();
  if (!raw) {
    throw new Error("This Easy instance has no public gateway URL configured for OAuth callbacks");
  }
  const base = canonicalHttpsUrl(raw.replace(/\/+$/u, ""), "public gateway URL");
  return new URL(GOOGLE_WORKSPACE_CALLBACK_PATH, base).toString();
}

export function normalizeGoogleWorkspaceOptions(
  input: Record<string, unknown>,
): GoogleWorkspaceOptions {
  const rawServices = input.services;
  if (!Array.isArray(rawServices) || rawServices.length === 0 || rawServices.length > 7) {
    throw new Error("select between one and seven supported Google Workspace services");
  }
  const services = rawServices.map((entry) =>
    typeof entry === "string" ? entry.trim().toLowerCase() : "",
  );
  if (services.some((service) => !(service in SERVICE_CATALOGUE))) {
    throw new Error(`services must use: ${Object.keys(SERVICE_CATALOGUE).sort().join(", ")}`);
  }
  const access = input.access === undefined ? "readwrite" : input.access;
  if (access !== "readonly" && access !== "readwrite") {
    throw new Error("access must be readonly or readwrite");
  }
  return {
    services: [...new Set(services as GoogleWorkspaceService[])].sort(),
    access,
  };
}

export function parseGoogleWorkspaceIntentOptions(
  input: Record<string, unknown>,
): GoogleWorkspaceOptions {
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
    apis: options.services.map((service) => SERVICE_CATALOGUE[service].api).sort(),
    scopes: uniqueStrings([
      ...IDENTITY_SCOPES,
      ...options.services.map((service) => SERVICE_CATALOGUE[service][options.access]),
    ]).sort((left, right) => {
      if (left === "openid") return -1;
      if (right === "openid") return 1;
      return left.localeCompare(right);
    }),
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
  if (!id) throw new Error("credentialRef must include an item ID");
  return { source: "vault", provider: "easy", id };
}

export function parseGoogleOAuthWebClient(
  material: Uint8Array,
  expectedCallbackUrl: string,
): GoogleOAuthWebClient {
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

export function normalizeConnectionOrigin(
  value: SessionInputOrigin | undefined,
): SessionInputOrigin | undefined {
  if (!value) return undefined;
  const provider = optionalText(value.provider, 200);
  const accountId = optionalText(value.accountId, 200);
  const to = optionalText(value.to, 1_024);
  const threadId =
    typeof value.threadId === "number" && Number.isSafeInteger(value.threadId)
      ? value.threadId
      : optionalText(value.threadId, 500);
  if (!provider && !accountId && !to && threadId === undefined) return undefined;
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

export function assertCapturedGoogleClient(item: VaultStoredItem, projectId?: string): void {
  if (item.status !== "active")
    throw new Error("credentialRef must reference an active Vault item");
  if (item.expiresAt !== undefined) {
    throw new Error("save the Google OAuth client permanently before starting the connection");
  }
  if (projectId && item.projectId !== projectId) {
    throw new Error("credentialRef belongs to a different Easy project");
  }
  if (item.metadata.kind !== "credential-bundle" && item.metadata.kind !== "secret-text") {
    throw new Error("credentialRef must reference captured Google OAuth client JSON");
  }
  if (
    item.metadata.provenance?.sourceType !== "user-prompt" &&
    !item.metadata.tags.includes("user-prompt")
  ) {
    throw new Error("credentialRef must come from Easy secure browser capture");
  }
  if (!item.metadata.tags.includes("user-supplied")) {
    throw new Error("credentialRef must come from Easy secure browser capture");
  }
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
    description: "Tenant-owned Google Workspace OAuth connection used through Easy Vault.",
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
      consumers: uniqueStrings([
        ...(provenance?.consumers ?? []),
        GOOGLE_WORKSPACE_BROKER_CONSUMER,
      ]),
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
        consumers: provenance.consumers?.filter(
          (consumer) => consumer !== GOOGLE_WORKSPACE_BROKER_CONSUMER,
        ),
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
      (grant.principalId === GOOGLE_WORKSPACE_BROKER_CONSUMER ||
        grant.principalId === GOOGLE_WORKSPACE_SETUP_CONSUMER),
  );
  await Promise.all(
    targets.map((grant) => service.revokeGrant(management, grant.id).catch(() => undefined)),
  );
}
