import { randomBytes } from "node:crypto";
import type { SessionInputOrigin } from "../agents/session-input/types.js";
import { PlatformRefusalError } from "../agents/tools/tool-refusal.js";
import type { VaultService } from "../vault/service.js";
import type { VaultAuthorizationContext, VaultItemMetadata, VaultRef, VaultStoredItem } from "../vault/types.js";
import { canonicalHttpsUrl, connectionCallbackPath, resolveConnectionCallbackUrl } from "./callback-url.js";
import { GOOGLE_WORKSPACE_BROKER_CONSUMER } from "./google-workspace-oauth.js";

export const GOOGLE_WORKSPACE_ADAPTER_ID = "google-workspace";
export const GOOGLE_WORKSPACE_CALLBACK_PATH = connectionCallbackPath(GOOGLE_WORKSPACE_ADAPTER_ID);
export const GOOGLE_WORKSPACE_SETUP_CONSUMER = "google-workspace-setup";

const IDENTITY_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
] as const;

const ADMIN = "https://www.googleapis.com/auth/admin";
const DIRECTORY = `${ADMIN}.directory`;

/**
 * Each service's scopes for each access level. A connection has an access
 * level only when it holds every scope listed for it. Workspace admin is the
 * whole Admin SDK Directory API (operator ruling, 2026-10-21): users, groups
 * and members, org units, devices, domains, roles, schemas and resources,
 * with Reports and Data Transfer beside it as `ADMIN_EXTRAS`. It is optional
 * like every service, and Google answers it only for an account with a
 * Workspace admin role. `user.security` (app passwords, tokens, backup
 * codes, sign-out) and the Chrome printers scope have no read-only twin that
 * covers the same calls, so read-only leaves those calls out.
 *
 * A service without a `readwrite` list (such as `youtube`) is strictly
 * read-only: it always requests only its `readonly` scopes even when the
 * connection's access choice is `readwrite`, never reports `readwrite` as
 * granted, and refuses `readwrite` use.
 */
const SERVICE_CATALOGUE = {
  admin: {
    api: "Admin SDK API",
    readonly: [
      "https://www.googleapis.com/auth/admin.chrome.printers.readonly",
      `${DIRECTORY}.customer.readonly`,
      `${DIRECTORY}.device.chromeos.readonly`,
      `${DIRECTORY}.device.mobile.readonly`,
      `${DIRECTORY}.domain.readonly`,
      `${DIRECTORY}.group.readonly`,
      `${DIRECTORY}.orgunit.readonly`,
      `${DIRECTORY}.resource.calendar.readonly`,
      `${DIRECTORY}.rolemanagement.readonly`,
      `${DIRECTORY}.user.readonly`,
      `${DIRECTORY}.userschema.readonly`,
    ],
    readwrite: [
      "https://www.googleapis.com/auth/admin.chrome.printers",
      `${DIRECTORY}.customer`,
      `${DIRECTORY}.device.chromeos`,
      `${DIRECTORY}.device.mobile`,
      `${DIRECTORY}.domain`,
      `${DIRECTORY}.group`,
      `${DIRECTORY}.orgunit`,
      `${DIRECTORY}.resource.calendar`,
      `${DIRECTORY}.rolemanagement`,
      `${DIRECTORY}.user`,
      `${DIRECTORY}.user.security`,
      `${DIRECTORY}.userschema`,
    ],
  },
  calendar: {
    api: "Google Calendar API",
    readonly: ["https://www.googleapis.com/auth/calendar.readonly"],
    readwrite: ["https://www.googleapis.com/auth/calendar"],
  },
  docs: {
    api: "Google Docs API",
    readonly: ["https://www.googleapis.com/auth/documents.readonly"],
    readwrite: ["https://www.googleapis.com/auth/documents"],
  },
  drive: {
    api: "Google Drive API",
    readonly: ["https://www.googleapis.com/auth/drive.readonly"],
    readwrite: ["https://www.googleapis.com/auth/drive"],
  },
  gmail: {
    api: "Gmail API",
    readonly: ["https://www.googleapis.com/auth/gmail.readonly"],
    readwrite: ["https://www.googleapis.com/auth/gmail.modify"],
  },
  sheets: {
    api: "Google Sheets API",
    readonly: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
    readwrite: ["https://www.googleapis.com/auth/spreadsheets"],
  },
  slides: {
    api: "Google Slides API",
    readonly: ["https://www.googleapis.com/auth/presentations.readonly"],
    readwrite: ["https://www.googleapis.com/auth/presentations"],
  },
  tasks: {
    api: "Google Tasks API",
    readonly: ["https://www.googleapis.com/auth/tasks.readonly"],
    readwrite: ["https://www.googleapis.com/auth/tasks"],
  },
  // Read-only only (T-71b197e063ee): no write scope is ever requested or granted.
  // Scope reference: https://developers.google.com/identity/protocols/oauth2/scopes#youtube
  youtube: {
    api: "YouTube Data API v3",
    readonly: ["https://www.googleapis.com/auth/youtube.readonly"],
  },
} as const satisfies Record<string, { api: string; readonly: readonly string[]; readwrite?: readonly string[] }>;

/**
 * The other Admin SDK APIs the installed gws reaches, requested with Workspace
 * admin (operator ruling, 2026-10-21). Each is its own capability, so a
 * connection that took Workspace admin before they existed keeps its Directory
 * access and gains them by consent expansion. A capability's access is never
 * more than the connection's Directory access. Reports has only read-only
 * scopes; Data Transfer moves a user's Drive and Calendar data to another user.
 */
export const ADMIN_EXTRAS = {
  "admin-reports": {
    label: "Workspace admin reports: audit logs and usage",
    readonly: [`${ADMIN}.reports.audit.readonly`, `${ADMIN}.reports.usage.readonly`],
    readwrite: [`${ADMIN}.reports.audit.readonly`, `${ADMIN}.reports.usage.readonly`],
  },
  "admin-datatransfer": {
    label: "Workspace admin data transfers",
    readonly: [`${ADMIN}.datatransfer.readonly`],
    readwrite: [`${ADMIN}.datatransfer`],
  },
} as const satisfies Record<string, { label: string; readonly: readonly string[]; readwrite: readonly string[] }>;

export type GoogleWorkspaceAdminExtra = keyof typeof ADMIN_EXTRAS;

/** The Workspace admin service the extras come with. */
const ADMIN_SERVICE = "admin";

/** Every service a connection can select, in a stable order. */
export const GOOGLE_WORKSPACE_SERVICES = Object.keys(SERVICE_CATALOGUE).toSorted() as GoogleWorkspaceService[];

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

/**
 * The opt-in mailbox option: the email channel signs in to Gmail's IMAP and SMTP with this
 * connection instead of an app password. Google allows XOAUTH2 only under the full mail scope, so
 * it is asked for only when someone turns this on, and only with Gmail selected for read and write:
 * that scope sends and deletes, which is more than someone who chose read only asked to give.
 */
export const GMAIL_MAILBOX = {
  option: "gmailMailbox",
  service: "gmail",
  access: "readwrite",
  label: "Use this account as an email inbox",
  description:
    "Lets Player One receive and send mail as this account with no app password. This gives it full access to the mailbox, sending and deleting included. Off unless you turn it on; needs Gmail with read and write access.",
  scope: "https://mail.google.com/",
  afterConnect: {
    title: "Set up the inbox",
    description:
      "Google lets Player One sign in to the mailbox now. The inbox itself is not set up yet: the assistant does it with this connection, no app password needed.",
    assistantPrompt:
      "Set up the email inbox for {account} with the Google Workspace connection I just connected, signing in with that connection and no app password. Let only mail from my own address reach an agent, and send nothing.",
  },
} as const;

/**
 * Scopes that allow sending mail through the Gmail API (`users.messages.send`).
 * IMAP XOAUTH2 still requires `GMAIL_MAILBOX.scope` (`https://mail.google.com/`),
 * while HTTPS API sends accept any of these scopes.
 */
export const GMAIL_SEND_SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/gmail.modify",
  GMAIL_MAILBOX.scope,
] as const;

export function hasGmailSendScope(scopes: readonly string[]): boolean {
  return scopes.some((scope) => (GMAIL_SEND_SCOPES as readonly string[]).includes(scope));
}

export type GoogleWorkspaceService = keyof typeof SERVICE_CATALOGUE;

/** Short service names used in user-facing callback status lines (e.g. "Gmail", "Calendar"). */
export const GOOGLE_WORKSPACE_SERVICE_PERMISSION_LABELS: Readonly<Record<GoogleWorkspaceService, string>> = {
  admin: "Workspace admin",
  calendar: "Calendar",
  docs: "Docs",
  drive: "Drive",
  gmail: "Gmail",
  sheets: "Sheets",
  slides: "Slides",
  tasks: "Tasks",
  youtube: "YouTube",
};
export type GoogleWorkspaceAccess = "readonly" | "readwrite";
export type GoogleWorkspaceOptions = {
  services: GoogleWorkspaceService[];
  access: GoogleWorkspaceAccess;
  gmailSettings: boolean;
  gmailMailbox?: true;
};

/** What a connection can be used for: each service, the opt-in Gmail settings and the Workspace admin extras. */
export type GoogleWorkspaceCapability =
  | GoogleWorkspaceService
  | typeof GMAIL_SETTINGS.capability
  | GoogleWorkspaceAdminExtra;
export type GoogleWorkspaceGrantedAccess = GoogleWorkspaceAccess | "none";

export type GoogleWorkspaceRequirements = GoogleWorkspaceOptions & {
  callbackUrl: string;
  apis: string[];
  scopes: string[];
};

export function isGoogleWorkspaceService(value: string): value is GoogleWorkspaceService {
  return Object.hasOwn(SERVICE_CATALOGUE, value);
}

export function isReadOnlyGoogleWorkspaceService(service: GoogleWorkspaceService): boolean {
  return !("readwrite" in SERVICE_CATALOGUE[service]);
}

export function isGoogleWorkspaceCapability(value: string): value is GoogleWorkspaceCapability {
  return value === GMAIL_SETTINGS.capability || Object.hasOwn(ADMIN_EXTRAS, value) || isGoogleWorkspaceService(value);
}

function holdsEvery(scopes: readonly string[], required: readonly string[]): boolean {
  return required.every((scope) => scopes.includes(scope));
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
  const levels = isGoogleWorkspaceService(capability) ? SERVICE_CATALOGUE[capability] : ADMIN_EXTRAS[capability];
  const own =
    "readwrite" in levels && holdsEvery(scopes, levels.readwrite)
      ? "readwrite"
      : holdsEvery(scopes, levels.readonly)
        ? "readonly"
        : "none";
  if (isGoogleWorkspaceService(capability)) {
    return own;
  }
  const directory = grantedGoogleWorkspaceAccess(scopes, ADMIN_SERVICE);
  return directory === "none" || own === "none" ? "none" : directory === "readonly" ? "readonly" : own;
}

/** Every capability in a stable order, with the access the granted scopes cover. */
export function describeGoogleWorkspaceGrant(
  scopes: readonly string[],
): Array<{ capability: GoogleWorkspaceCapability; access: GoogleWorkspaceGrantedAccess }> {
  const capabilities: GoogleWorkspaceCapability[] = [
    ...GOOGLE_WORKSPACE_SERVICES,
    GMAIL_SETTINGS.capability,
    ...(Object.keys(ADMIN_EXTRAS) as GoogleWorkspaceAdminExtra[]),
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

export function resolveGoogleWorkspaceCallbackUrl(env: NodeJS.ProcessEnv = process.env): string {
  return resolveConnectionCallbackUrl(GOOGLE_WORKSPACE_ADAPTER_ID, env);
}

export function normalizeGoogleWorkspaceOptions(input: Record<string, unknown>): GoogleWorkspaceOptions {
  const rawServices = input.services;
  if (
    !Array.isArray(rawServices) ||
    rawServices.length === 0 ||
    rawServices.length > GOOGLE_WORKSPACE_SERVICES.length
  ) {
    throw new Error(`select between one and ${GOOGLE_WORKSPACE_SERVICES.length} supported Google Workspace services`);
  }
  const services = rawServices.map((entry) => (typeof entry === "string" ? entry.trim().toLowerCase() : ""));
  if (services.some((service) => !isGoogleWorkspaceService(service))) {
    throw new Error(`services must use: ${GOOGLE_WORKSPACE_SERVICES.join(", ")}`);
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
  const gmailMailbox = input.gmailMailbox ?? false;
  if (typeof gmailMailbox !== "boolean") {
    throw new Error("gmailMailbox must be true or false");
  }
  if (gmailMailbox && (!services.includes(GMAIL_MAILBOX.service) || access !== GMAIL_MAILBOX.access)) {
    throw new Error(
      "Using this account as an email inbox needs Gmail selected with read and write access, since an inbox sends as the account. Select Gmail and read/write, or leave it off.",
    );
  }
  return {
    services: [...new Set(services as GoogleWorkspaceService[])].toSorted(),
    access,
    gmailSettings,
    ...(gmailMailbox ? { gmailMailbox: true as const } : {}),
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
    ...(options.gmailMailbox ? { [GMAIL_MAILBOX.option]: true } : {}),
  };
}

/** The one derivation of the OAuth scopes a set of choices requests. */
export function googleWorkspaceScopes(options: GoogleWorkspaceOptions): string[] {
  return uniqueStrings([
    ...IDENTITY_SCOPES,
    ...options.services.flatMap((service) => {
      const levels = SERVICE_CATALOGUE[service];
      return options.access === "readwrite" && "readwrite" in levels ? levels.readwrite : levels.readonly;
    }),
    ...(options.services.includes(ADMIN_SERVICE)
      ? Object.values(ADMIN_EXTRAS).flatMap((extra) => extra[options.access])
      : []),
    ...(options.gmailSettings ? [GMAIL_SETTINGS.scope] : []),
    ...(options.gmailMailbox ? [GMAIL_MAILBOX.scope] : []),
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

/** Which requested services have at least one scope missing from Google's token response. */
export function missingGoogleWorkspaceServices(
  options: GoogleWorkspaceOptions,
  missingScopes: readonly string[],
): GoogleWorkspaceService[] {
  if (missingScopes.length === 0) {
    return [];
  }
  const missing = new Set(missingScopes);
  return options.services.filter((service) => {
    const levels = SERVICE_CATALOGUE[service];
    const requested: string[] = [
      ...(options.access === "readwrite" && "readwrite" in levels ? levels.readwrite : levels.readonly),
    ];
    if (service === ADMIN_SERVICE) {
      requested.push(...Object.values(ADMIN_EXTRAS).flatMap((extra) => extra[options.access]));
    }
    if (service === GMAIL_SETTINGS.service && options.gmailSettings) {
      requested.push(GMAIL_SETTINGS.scope);
    }
    if (service === GMAIL_MAILBOX.service && options.gmailMailbox) {
      requested.push(GMAIL_MAILBOX.scope);
    }
    return requested.some((scope) => missing.has(scope));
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
    record.provider !== "player-one"
  ) {
    throw new Error("credentialRef must be the native Vault reference from secure capture");
  }
  const id = optionalText(record.id, 200);
  if (!id) {
    throw new Error("credentialRef must include an item ID");
  }
  return { source: "vault", provider: "player-one", id };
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
    throw new GoogleOAuthRedirectUriError(
      describeMissingRedirectUri({
        expected,
        redirectUris,
        javascriptOrigins: web.javascript_origins,
        clientSecret, // secret-scan-ok: only used to keep the secret out of the refusal
      }),
    );
  }
  return { clientId, clientSecret };
}

/** How many of the client's redirect URIs the refusal names before it counts the rest. */
const REDIRECT_URIS_NAMED = 5;
/** The longest piece of client-supplied text the refusal echoes, in characters as shown. */
const ECHO_MAX_LENGTH = 160;
/** How many distinct escaped characters a difference names before it counts the rest. */
const ESCAPED_CHARACTERS_NAMED = 5;
/**
 * What the refusal shows as its code point, `<U+200E>`, instead of as itself:
 * everything outside printable ASCII (control, format and zero-width
 * characters, every kind of space, and any non-ASCII letter, which may be a
 * lookalike), the double quote that would close its quoting, and the `<` that
 * opens an escape, so an entry cannot forge one. Nothing shown is removed.
 * The callback is a canonical URL, printable ASCII with none of these, so an
 * entry that differs from it is never shown as the callback.
 */
const ESCAPED_CHARACTERS = /[^\x21-\x7E]|["<]/gu;

/**
 * The refusal when a captured Web client does not list this instance's
 * callback (#65). It still opens with the instruction to add the callback, and
 * then says what the client does list, which entry is nearest and how it
 * differs, so the operator can fix the client in one step. It is built only
 * from `redirect_uris` and `javascript_origins`, which are not secret.
 */
export class GoogleOAuthRedirectUriError extends PlatformRefusalError {
  constructor(message: string) {
    super(message);
    this.name = "GoogleOAuthRedirectUriError";
  }

  /**
   * The same refusal naming the Vault item the client was read from and when
   * it was last saved, so a capture older than the operator's fix is visible.
   */
  withVaultItem(item: { id: string; updatedAt: number }): GoogleOAuthRedirectUriError {
    const savedAt = new Date(item.updatedAt);
    const saved = Number.isNaN(savedAt.getTime())
      ? "with no recorded save time"
      : `last saved ${savedAt.toISOString()}`;
    return new GoogleOAuthRedirectUriError(
      `${this.message} Player One read this client from Vault item ${item.id}, ${saved}.`,
    );
  }
}

type RedirectUriDifference = { text: string; weight: number };

/**
 * One listed redirect URI against the callback: how it differs, and the sum of
 * the weights that ranks it. `reason` is set when the entry is not a URL even
 * without its escaped characters, and then it ranks below every entry that is.
 */
type RedirectUriAnalysis = { uri: string; differences: RedirectUriDifference[]; score: number; reason?: string };

const REDACTED = "[redacted]";

/** How the refusal names a character: U+200E for a left-to-right mark. */
function codePointName(character: string): string {
  return `U+${(character.codePointAt(0) ?? 0xfffd).toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Client-supplied text without its escaped characters: the form checked for the secret and compared with the callback. */
function withoutEscapedCharacters(value: string): string {
  return value.replace(ESCAPED_CHARACTERS, "");
}

/**
 * Does client-supplied text carry the client secret? Checked on the raw text,
 * on it without its escaped characters and on that percent-decoded, ignoring
 * case, because the URL parser lowercases a host and percent-encodes what it
 * cannot keep in a path.
 */
/**
 * `value` with every run of valid percent escapes decoded, repeated until it
 * stops changing (a few passes at most), so one malformed escape elsewhere in
 * the entry, or the secret encoded twice, cannot hide it from the check below.
 * A run that is not valid UTF-8 is left as it is.
 */
function decodePercentRunsLeniently(value: string): string {
  let current = value;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = current.replace(/(?:%[0-9A-Fa-f]{2})+/gu, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
    if (next === current) {
      break;
    }
    current = next;
  }
  return current;
}

function carriesClientSecret(value: string, clientSecret: string): boolean {
  const needle = clientSecret.toLowerCase();
  const visible = withoutEscapedCharacters(value);
  const decoded = withoutEscapedCharacters(decodePercentRunsLeniently(visible));
  return [value, visible, decoded].some((form) => form.toLowerCase().includes(needle));
}

/**
 * Client-supplied text made safe to quote: every escaped character shown as
 * its code point, so nothing is hidden and the quoting cannot be closed,
 * capped in length, and replaced outright if it carries the client secret.
 */
function echoClientText(value: string, clientSecret: string): string {
  if (carriesClientSecret(value, clientSecret)) {
    return REDACTED;
  }
  let shown = "";
  for (const character of value) {
    if (shown.length >= ECHO_MAX_LENGTH) {
      return `${shown}...`;
    }
    shown += character.replace(ESCAPED_CHARACTERS, (escaped) => `<${codePointName(escaped)}>`);
  }
  return shown;
}

/**
 * The escaped characters an entry carries, as a difference from the callback,
 * which has none of them. Named by code point, unless the entry carries the
 * secret and is redacted with every part of it.
 */
function escapedCharactersDifference(uri: string, redacted: boolean): RedirectUriDifference | undefined {
  const names = [...new Set(Array.from(uri.matchAll(ESCAPED_CHARACTERS), (match) => codePointName(match[0])))];
  if (names.length === 0) {
    return undefined;
  }
  if (redacted) {
    return { text: `characters the callback does not have (${REDACTED})`, weight: 1 };
  }
  const unnamed = names.length - ESCAPED_CHARACTERS_NAMED;
  const named = `${names.slice(0, ESCAPED_CHARACTERS_NAMED).join(", ")}${unnamed > 0 ? ` and ${unnamed} more` : ""}`;
  return {
    text: `${names.length === 1 ? "a character" : "characters"} the callback does not have (${named})`,
    weight: 1,
  };
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/**
 * Why an entry is not a URL, judged without its escaped characters, which are
 * named on their own. Once an entry starts with a scheme, only its host or
 * port can stop the URL parser: it encodes anything in a path or query.
 */
function unparseableReason(visible: string): string {
  return /^[a-z][a-z\d+.-]*:/iu.test(visible)
    ? "has a missing or invalid host or port"
    : "does not start with a scheme such as https://";
}

/**
 * How a listed redirect URI differs from the callback, each difference
 * weighted for ranking. A different host or path more often means another
 * address or another app, so it weighs more than a scheme, port, trailing
 * slash or stray query, the slips the closest match should point at.
 */
function redirectUriDifferences(
  expected: URL,
  candidate: URL,
  echo: (value: string) => string,
): RedirectUriDifference[] {
  const differences: RedirectUriDifference[] = [];
  if (candidate.protocol !== expected.protocol) {
    const scheme = (url: URL) => url.protocol.replace(/:$/u, "");
    differences.push({ text: `scheme (${echo(scheme(candidate))} instead of ${scheme(expected)})`, weight: 2 });
  }
  if (candidate.username || candidate.password) {
    differences.push({ text: "a user name or password, which the callback does not have", weight: 1 });
  }
  if (candidate.hostname !== expected.hostname) {
    const host = candidate.hostname ? echo(candidate.hostname) : "none";
    differences.push({ text: `host (${host} instead of ${expected.hostname})`, weight: 4 });
  }
  if (candidate.port !== expected.port) {
    const port = (url: URL) => url.port || "the default";
    differences.push({ text: `port (${echo(port(candidate))} instead of ${port(expected)})`, weight: 2 });
  }
  if (candidate.pathname !== expected.pathname) {
    const trimmed = (url: URL) => url.pathname.replace(/\/+$/u, "");
    if (trimmed(candidate) === trimmed(expected)) {
      differences.push({
        text: candidate.pathname.endsWith("/")
          ? "trailing slash (the entry ends with /, the callback does not)"
          : "trailing slash (the callback ends with /, the entry does not)",
        weight: 1,
      });
    } else {
      const path = candidate.pathname ? echo(candidate.pathname) : "none";
      differences.push({ text: `path (${path} instead of ${expected.pathname})`, weight: 3 });
    }
  }
  // A bare "?" or "#" leaves search and hash empty but stays in the href, and
  // the callback match refuses it, so it is a difference to name too.
  if (candidate.search || candidate.hash || /[?#]/u.test(candidate.href)) {
    differences.push({ text: "a query string or fragment, which the callback does not have", weight: 1 });
  }
  return differences;
}

/**
 * How one listed entry differs from the callback. An entry that is the
 * callback once its escaped characters are gone (a leading mark, a trailing
 * zero-width space, quotes around it) differs only in those characters, which
 * is the entry an operator sure they added the callback is looking at (#65).
 */
function analyseRedirectUri(expected: URL, uri: string, clientSecret: string): RedirectUriAnalysis {
  // Every part of an entry that carries the secret is redacted with it: a
  // parsed host or path is a different spelling of the same text.
  const redacted = carriesClientSecret(uri, clientSecret);
  const echo = redacted ? () => REDACTED : (part: string) => echoClientText(part, clientSecret);
  const escaped = escapedCharactersDifference(uri, redacted);
  const visible = withoutEscapedCharacters(uri);
  const visibleUrl = parseUrl(visible);
  const candidate = visibleUrl?.href === expected.href ? visibleUrl : (parseUrl(uri) ?? visibleUrl);
  if (!candidate) {
    return {
      uri,
      differences: escaped ? [escaped] : [],
      score: Number.POSITIVE_INFINITY,
      reason: unparseableReason(visible),
    };
  }
  const differences = [...redirectUriDifferences(expected, candidate, echo), ...(escaped ? [escaped] : [])];
  if (differences.length === 0) {
    differences.push({ text: "its exact spelling", weight: 1 });
  }
  return { uri, differences, score: differences.reduce((total, difference) => total + difference.weight, 0) };
}

/** Does the client list the callback's origin as an authorised JavaScript origin? */
function listsCallbackOrigin(expected: URL, javascriptOrigins: unknown): boolean {
  if (!Array.isArray(javascriptOrigins)) {
    return false;
  }
  return javascriptOrigins.some((value) => {
    if (typeof value !== "string") {
      return false;
    }
    try {
      return new URL(value).origin === expected.origin;
    } catch {
      return false;
    }
  });
}

function describeMissingRedirectUri(input: {
  expected: string;
  redirectUris: readonly string[];
  javascriptOrigins: unknown;
  clientSecret: string;
}): string {
  const expected = new URL(input.expected);
  const echo = (value: string) => echoClientText(value, input.clientSecret);
  const sentences = [`add ${input.expected} as an authorised redirect URI in the Google OAuth client.`];
  if (input.redirectUris.length === 0) {
    sentences.push("The client's authorised redirect URIs: none.");
  } else {
    const named = input.redirectUris
      .slice(0, REDIRECT_URIS_NAMED)
      .map((uri) => `"${echo(uri)}"`)
      .join(", ");
    const unnamed = input.redirectUris.length - REDIRECT_URIS_NAMED;
    sentences.push(`The client's authorised redirect URIs: ${named}${unnamed > 0 ? ` and ${unnamed} more` : ""}.`);
    // The nearest entry, the first on a tie, so the first of them when none is a URL.
    const closest = input.redirectUris
      .map((uri) => analyseRedirectUri(expected, uri, input.clientSecret))
      .reduce((best, analysis) => (analysis.score < best.score ? analysis : best));
    const differences = closest.differences.map((difference) => difference.text);
    sentences.push(
      closest.reason === undefined
        ? `The closest, "${echo(closest.uri)}", differs in ${differences.join(", ")}.`
        : `None of them is a valid URL: the first, "${echo(closest.uri)}", ${[closest.reason, ...differences.map((text) => `has ${text}`)].join(" and ")}.`,
    );
  }
  if (listsCallbackOrigin(expected, input.javascriptOrigins)) {
    sentences.push(
      `${expected.origin} is listed under Authorised JavaScript origins, which Google does not use for redirects; add the full callback under Authorised redirect URIs.`,
    );
  }
  sentences.push(
    "If you added the URI after downloading the client JSON, download the JSON again and save the new file.",
  );
  return sentences.join(" ");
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
  /** The account a reconnect signs in again, so Google opens on it instead of asking. */
  accountHint?: string;
}): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.callbackUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", input.scopes.join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("prompt", "consent");
  if (input.accountHint) {
    url.searchParams.set("login_hint", input.accountHint);
  }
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
    description: "Tenant-owned Google Workspace OAuth connection used through Arc's Vault.",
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
