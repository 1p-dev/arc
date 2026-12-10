import type { ConnectionClientRegistration } from "../../plugins/types.js";
import type { VaultService } from "../../vault/service.js";
import type { TokenFreeLinkRule } from "../answer-links.js";
import type { ConnectionOAuthIntentStore } from "../store.js";
import type { ConnectionDelivery, ConnectionManifest } from "../types.js";

/**
 * A provider the user brings their own OAuth app for: the user creates the app
 * in the provider's developer console, registers this instance's callback, and
 * captures the app's client secret into Vault through the setup form. The
 * descriptor is everything provider-specific; `adapter.ts` supplies the rest.
 *
 * The adapter id doubles as the Vault integration principal that holds the
 * runtime grant on a connected item (`<id>`) and, suffixed, the short-lived
 * principal that completes the exchange (`<id>-setup`).
 */
export type ByoOAuthProviderDescriptor = {
  id: string;
  label: string;
  /** What one connected item is, for titles: "Dropbox account". */
  accountNoun: string;
  /** Vault tags the captured client carries besides the adapter id and `oauth-client`. */
  clientTags: readonly string[];
  /** Tags a connected item gains, and loses again on disconnect. */
  connectedTags: readonly string[];
  manifest: ConnectionManifest;
  /**
   * The non-secret client options this provider takes besides the client ID,
   * validated. They travel in the intent and the bundle (a Microsoft tenant).
   * Only what the caller supplied: they override what a stored client or
   * connection carries, so a default belongs in the endpoint functions, never
   * here, or a re-consent with no options would replace the stored value.
   */
  normalizeClientOptions(input: Record<string, unknown>): Record<string, string>;
  authorizeUrl(options: Record<string, string>): string;
  tokenUrl(options: Record<string, string>): string;
  /** Scopes sent with the authorisation request (and token requests, where `scopeOnTokenRequest`). */
  requestedScopes: readonly string[];
  scopeOnTokenRequest: boolean;
  extraAuthorizeParams?(options: Record<string, string>, sign: { accountHint?: string }): Record<string, string>;
  /**
   * The parameter that opens the provider's sign-in on a known account, for a reconnect. Absent for
   * a provider that takes none, whose sign-in then asks as it always does.
   */
  accountHintParam?: string;
  /** Scopes the grant must hold, compared case-insensitively; unchecked when the provider reports none. */
  requiredScopes: readonly string[];
  /** The account label for a fresh grant, when the token response carries none. */
  identify?(input: ProviderCall): Promise<string | undefined>;
  /** Revoke the grant at the provider. Absent where the provider has no revocation endpoint. */
  revoke?(input: ProviderRevocation): Promise<void>;
  /**
   * The provider's API, one capability per host, since a Vault use binding is for one host. An
   * agent calls it through the broker with what it already knows of the API; none, none offered.
   */
  apiTargets?: readonly ByoApiTarget[];
  /** Setup facts for `connections requirements`, besides the callback URL and scopes. */
  requirements(options: Record<string, string>): Record<string, unknown>;
};

export type ByoApiTarget = {
  capability: string;
  label: string;
  host: string;
  pathPrefixes: readonly string[];
  /** Keys in this API's answers whose values open content with no token, taken out before an agent reads them. */
  tokenFreeLinks?: readonly TokenFreeLinkRule[];
};

export type ProviderCall = {
  accessToken: string; // secret-scan-ok: short-lived provider call
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
};

export type ProviderRevocation = {
  bundle: ByoOAuthBundle;
  /** A current access token, drawn only by a provider whose revocation needs one. */
  accessToken(): Promise<string>;
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
};

export type ByoOAuthBundle = {
  version: 1;
  provider: string;
  clientId: string; // secret-scan-ok: type only
  clientSecret: string; // secret-scan-ok: type only
  refreshToken: string; // secret-scan-ok: type only
  scopes: string[];
  accountEmail?: string;
  options: Record<string, string>;
};

export type ByoOAuthClient = {
  clientId: string; // secret-scan-ok: type only
  clientSecret: string; // secret-scan-ok: type only
  options: Record<string, string>;
};

type Logger = { warn(message: string): void };

export type ByoOAuthAdapterDependencies = {
  store?: ConnectionOAuthIntentStore;
  service?: VaultService;
  deliver: ConnectionDelivery;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  logger?: Logger;
  now?: () => number;
  stateToken?: () => string;
  requestTimeoutMs?: number;
  /** Test override for each adapter's public callback URL, keyed by adapter id. */
  callbackUrls?: Readonly<Record<string, string>>;
  connectionClients?: readonly ConnectionClientRegistration[];
};

export type ByoAccessToken = {
  accessToken: string; // secret-scan-ok: short-lived trusted projection
  expiresAt: number;
  accountEmail?: string;
};
