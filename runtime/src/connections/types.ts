import type {
  DeliverSessionInputParams,
  DeliverSessionInputResult,
  SessionInputOrigin,
} from "../agents/session-input/types.js";
import type { OAuthProvider } from "../orchestration/types.js";
import type { ConnectionClientAdapterId, ConnectionClientCapability } from "../plugins/types.js";
import type { VaultRef } from "../vault/types.js";
import type { VaultItemProvenance, VaultUseLimits, VaultUsePolicy } from "../vault/types.js";
import type { TokenFreeLinkRule } from "./answer-links.js";

export type ConnectionAuthKind = "oauth1" | "oauth2" | "api-key" | "basic" | "service-account" | "custom";
export type ConnectionAccess = string;

export type ConnectionFormOption = {
  value: string;
  label: string;
  description?: string;
  /** Drawn behind "More options" on the Connections page: offered, but most people never need it. */
  advanced?: boolean;
};

/** A field of a setup step's form, shown as a form card (`ui-cards/form-card.ts`). Secret values go straight to Vault in the browser. */
export type ConnectionFormField = {
  type: "text" | "choice" | "multi-choice" | "confirm" | "secret" | "key-value";
  id: string;
  label: string;
  description?: string;
  required?: boolean;
  default?: string | boolean;
  options?: ConnectionFormOption[];
  allowCustom?: boolean;
  min?: number;
  max?: number;
  confirmLabel?: string;
  denyLabel?: string;
  keys?: string[];
  allowCustomKeys?: boolean;
  placeholder?: string;
  /** Drawn behind "More options" on the Connections page; the agent's card shows it as usual. */
  advanced?: boolean;
  /**
   * Asked only in the chat, where the agent uses the answer to guide the person; the runtime
   * ignores it, so the Connections page leaves it out rather than ask a question with no effect.
   */
  chatOnly?: boolean;
  /** Shown on the page only while another field's answer includes this value, as Gmail's options need Gmail. */
  showWhen?: { field: string; includes: string };
  /**
   * What is still to do once a connection made with this turned on is connected, which the page
   * offers to hand to the assistant: Gmail's inbox option signs an inbox in, and the inbox itself is
   * set up afterwards. `{account}` in the prompt is the connected account's address.
   */
  afterConnect?: { title: string; description: string; assistantPrompt: string };
  /** A secret's shape: `longText` for one of several lines (a key, a certificate, a downloaded credential file), taken by paste or from a chosen file. */
  variant?: "shortText" | "longText";
  disablePasswordManager?: boolean;
  persist?: {
    name: string;
    label?: string;
    default?: boolean;
    title?: string;
    description?: string;
    kind?:
      | "secret-text"
      | "secure-note"
      | "api-key"
      | "private-key"
      | "certificate"
      | "password"
      | "oauth-bundle"
      | "credential-bundle";
    tags?: string[];
    aliases?: string[];
  };
};

export type ConnectionSetupForm = {
  title: string;
  description?: string;
  fields: ConnectionFormField[];
  skippable?: boolean;
  submitLabel?: string;
};

export type ConnectionSetupStep = {
  id: string;
  stage: "options" | "credentials";
  form: ConnectionSetupForm;
};

export type ConnectionCapabilityManifest = {
  id: string;
  label: string;
  description: string;
  access: ConnectionAccess[];
};

/** What a provider gives, named the same across providers, so a feature asks for `storage` and not for Dropbox. */
export type ConnectionGives = "email" | "storage" | "calendar" | "documents" | "tasks";

/** How a provider is shown: a provider is data on the common core (`provider-packs.ts`). */
export type ConnectionPresentation = {
  group: "accounts" | "storage";
  gives: ConnectionGives[];
  /** The provider's mark, an `https:` or `data:image/` address; without one the page draws its own for the adapter. */
  iconUrl?: string;
  termsUrl?: string;
  privacyUrl?: string;
  /** The provider's own name for its sign-in button, "Continue with Google", where the label names a product. */
  brand?: string;
  /** The provider's colour as `#rrggbb`, for the connect dialog's accents. */
  accent?: string;
  /** A mark for each setup option, by the option's value, so a choice of products shows the products. */
  optionIcons?: Record<string, string>;
};

/**
 * One thing to do at the provider before a connection can start, in the order
 * to do it: what `requirements` returns as `guide`, so the page and the agent
 * walk the person through the same steps with the same links.
 */
export type ConnectionSetupGuideStep = {
  title: string;
  body?: string;
  links?: Array<{ label: string; url: string }>;
  /** A value to paste at the provider, with a Copy button. */
  copy?: { label: string; value: string };
  /** What to do when the step does not look like this. */
  tip?: string;
};

/** Availability of an operator-registered managed OAuth client for this adapter. */
export type ConnectionBrokeredManifestInfo =
  | {
      offered: true;
      clientId: string;
      capabilities: ConnectionClientCapability[];
    }
  | {
      offered: false;
      reason: string;
    };

/** Public, non-secret adapter contract used by tools, forms and flow compilation. */
export type ConnectionManifest = {
  id: string;
  label: string;
  description: string;
  auth: {
    kind: ConnectionAuthKind;
    bringYourOwnClient?: boolean;
  };
  /** Present when an operator extension registers a managed OAuth client covering this adapter. */
  brokered?: ConnectionBrokeredManifestInfo;
  setup: {
    steps: ConnectionSetupStep[];
  };
  capabilities: ConnectionCapabilityManifest[];
  presentation?: ConnectionPresentation;
  defaults: {
    access?: ConnectionAccess;
    maxConcurrentRequests: number;
  };
};

/** Stable semantic reference. Its opaque id may point at a versioned Vault-backed account. */
export type ConnectionRef = {
  source: "connection";
  provider: "player-one";
  adapter: string;
  id: string;
};

export type ConnectionItemView = {
  id: string;
  projectId?: string;
  status: string;
  kind: string;
  tags: string[];
  currentVersion?: number;
  provenance?: VaultItemProvenance;
};

export type ConnectionUseSpec = {
  consumer: string;
  purpose: string;
  policy: VaultUsePolicy;
  limits?: Partial<VaultUseLimits>;
  /** Keys in the API's answers whose values open content with no token, taken out of the gateway's own call. */
  tokenFreeLinks?: readonly TokenFreeLinkRule[];
};

/** One call to a provider's API that the gateway makes itself, adding the token on the way out. */
export type ConnectionRequestInput = {
  connectionRef: ConnectionRef;
  capability: string;
  access?: ConnectionAccess;
  method: string;
  /** The path on the capability's own host, such as `/2/files/list_folder`. */
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: string;
  caller: ConnectionCallerContext;
};

export type ConnectionRequestResult = {
  status: number;
  contentType?: string;
  /** The answer as text; absent for one that is not text, which `bytes` then sizes. */
  body?: string;
  /** The size of the answer as the provider sent it, before anything was taken out of `body`. */
  bytes: number;
  truncated: boolean;
  /** How many links that open content with no token were taken out of `body`. */
  linksLeftOut?: number;
  /** True when `providerRequest` already wrapped `body` with `wrapExternalContent`. */
  externalContentFenced?: boolean;
};

export type ConnectionPrepareUseResult = {
  status: "ready";
  connectionRef: ConnectionRef;
  bindingId: string;
  consumer: string;
  purpose: string;
};

export type ConnectionOAuthIntentStatus = "pending" | "processing" | "complete" | "failed" | "expired";

export type ConnectionCallerContext = {
  sessionKey: string;
  agentId?: string;
  projectId?: string;
  /**
   * The caller runs jailed. Vault refuses a sandboxed agent on this flag, and only whoever builds
   * the caller knows it, so it comes from the real agent and is never assumed.
   */
  sandboxed?: boolean;
  origin?: SessionInputOrigin;
};

export type ConnectionOAuthIntent = {
  id: string;
  adapter: string;
  sessionKey: string;
  agentId?: string;
  projectId?: string;
  origin?: SessionInputOrigin;
  credentialItemId: string;
  setupGrantId?: string;
  options: Record<string, unknown>;
  scopes: string[];
  callbackUrl: string;
  status: ConnectionOAuthIntentStatus;
  expiresAt: number;
  processingUntil?: number;
  accountHint?: string;
  errorCode?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
};

export type ConnectionOAuthCallbackInput = {
  state?: string;
  code?: string;
  error?: string;
  /** RFC 9207 authorization server issuer identifier, when returned by the provider. */
  iss?: string;
};

export type ConnectionOAuthCallbackResult = {
  statusCode: number;
  html: string;
};

export type BrokeredOAuthCallbackInput = {
  intent?: string;
  handle?: string;
  error?: string;
};

export type BrokeredOAuthCallbackResult = {
  /** Relative clean result or finish path (never carries handles or tokens). */
  location: string;
  /** Optional browser-binding `Set-Cookie` header (`__Host-cfin`) when pending confirmation. */
  setCookie?: string;
};

export type BrokeredFinishInspectInput = {
  intent?: string;
  cfinCookie?: string;
  isOperatorSession: boolean;
};

export type BrokeredFinishInspectResult =
  | {
      kind: "confirm";
      intentId: string;
      adapter: ConnectionClientAdapterId;
      label: string;
      accountEmail?: string;
      capabilities: ConnectionClientCapability[];
      csrfToken: string;
    }
  | {
      kind: "sign_in_required";
      intentId: string;
      adapter: ConnectionClientAdapterId;
      label: string;
    }
  | {
      kind: "browser_mismatch";
      adapter?: ConnectionClientAdapterId;
      label?: string;
      clearCookie: true;
    }
  | {
      kind: "expired";
      adapter?: ConnectionClientAdapterId;
      label?: string;
      clearCookie?: true;
    }
  | {
      kind: "already_complete";
      adapter: ConnectionClientAdapterId;
      label: string;
      clearCookie?: true;
    }
  | {
      kind: "not_found";
      clearCookie?: true;
    };

export type BrokeredFinishSubmitInput = {
  intent?: string;
  action?: string;
  cfinCookie?: string;
  csrfToken?: string;
  isOperatorSession: boolean;
};

export type BrokeredFinishSubmitResult =
  | {
      kind: "connected";
      adapter: ConnectionClientAdapterId;
      label: string;
      accountEmail?: string;
      clearCookie: true;
    }
  | {
      kind: "cancelled";
      adapter: ConnectionClientAdapterId;
      label: string;
      clearCookie: true;
    }
  | {
      kind: "unauthorized";
    }
  | {
      kind: "invalid_csrf";
    }
  | {
      kind: "browser_mismatch";
      adapter?: ConnectionClientAdapterId;
      label?: string;
      clearCookie: true;
    }
  | {
      kind: "expired";
      adapter?: ConnectionClientAdapterId;
      label?: string;
      clearCookie: true;
    }
  | {
      kind: "not_found";
    };

/** A cloud drive Workspaces syncs with: Google Drive rides Google Workspace, the others the user's own app. */
export type CloudDriveProvider = OAuthProvider;

export type CloudDriveReadinessStatus =
  | "ready"
  | "choose_account"
  | "missing_connection"
  | "missing_scope"
  | "api_disabled"
  | "drive_unavailable"
  | "reconnect_required"
  | "temporarily_unavailable";

export type CloudDriveAccount = {
  connectionId: string;
  accountEmail?: string;
};

export type CloudDriveReadiness = {
  status: CloudDriveReadinessStatus;
  connectionId?: string;
  accountEmail?: string;
  accounts?: CloudDriveAccount[];
  /** Non-secret rclone backend options a ready drive needs, such as a OneDrive drive ID. */
  remoteOptions?: Record<string, string>;
};

/** A short-lived access token for a connected cloud drive. Trusted in-process projection: never persisted or returned to a UI or an agent. */
export type CloudDriveAccessToken = {
  accessToken: string; // secret-scan-ok: short-lived trusted projection
  expiresAt: number;
  accountEmail?: string;
};

/**
 * What a mailbox access token will be used for.
 * - `"mailbox"` (default): full mailbox sign-in (IMAP/SMTP XOAUTH2).
 * - `"send"`: sending mail over the provider's HTTPS API (accepts send-only scopes).
 */
export type ConnectionMailboxTokenPurpose = "mailbox" | "send";

/**
 * A short-lived access token for signing in to a connected mailbox (XOAUTH2 or
 * HTTPS API send). Trusted in-process projection for the email channel: never
 * persisted, never returned to a UI or an agent.
 */
export type ConnectionMailboxAccessToken = {
  accessToken: string; // secret-scan-ok: short-lived mailbox sign-in token
  expiresAt: number;
  accountEmail?: string;
  /** Granted OAuth scopes on the connection, non-secret metadata (e.g. so Gmail API send knows if metadata reads are permitted). */
  scopes?: string[];
};

/** A connected account as the page and any agent see it: no credential material. */
export type ConnectionAccount = {
  adapter: string;
  label: string;
  /** User-chosen display name for adapters that hold multiple distinct services (such as custom OAuth). */
  displayName?: string;
  /** Pinned API host and path prefix (non-secret summary, e.g. `youtube.googleapis.com/youtube/v3/`). */
  apiTarget?: string;
  /** Pinned HTTP method access level (`readonly` = GET/HEAD filter, `readwrite` = full REST methods). */
  access?: "readonly" | "readwrite";
  /** Granted (or requested) OAuth scopes, non-secret summary. */
  scopes?: string[];
  /** True when the connection has an RFC 7009 revocation endpoint configured. */
  revocationConfigured?: boolean;
  /** Which OAuth client kind backs this connection. */
  clientKind?: "own-app" | "brokered";
  /** False when a brokered connection's registered client is no longer loaded on this install. */
  clientAvailable?: boolean;
  /** Neutral capabilities granted at consent (present for brokered connections). */
  grantedCapabilities?: ConnectionClientCapability[];
  connectionRef: ConnectionRef;
  accountEmail?: string;
  projectId?: string;
  enabled: boolean;
  gives: ConnectionGives[];
  /**
   * The parts of the provider's API an agent can call through this connection, by the ids `use` and
   * `request` take. Empty for a connection that offers no API, such as a mailbox.
   */
  capabilities: Array<{ id: string; label: string }>;
  connectedAt?: number;
};

export type ConnectionRuntime = {
  catalogue(params?: { adapter?: string; projectId?: string }): Promise<ConnectionManifest[]>;
  /** What is connected, across every adapter, as seen from `projectId` (every project without one). */
  list(params?: { projectId?: string }): Promise<ConnectionAccount[]>;
  requirements(params: { adapter: string; options: Record<string, unknown> }): Promise<Record<string, unknown>>;
  start(params: {
    adapter: string;
    credentialRef?: VaultRef;
    options: Record<string, unknown>;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>>;
  status(params: {
    adapter: string;
    connectionId?: string;
    credentialRef?: VaultRef;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>>;
  disconnect(params: {
    adapter: string;
    credentialRef: VaultRef;
    caller: ConnectionCallerContext;
    /** Explicit local removal when a brokered connection's client is not registered. Ignored while a client is registered. */
    localOnly?: boolean;
  }): Promise<Record<string, unknown>>;
  /** Calls the provider's API for an agent Vault has given the account, on the capability's own host. */
  request(params: ConnectionRequestInput): Promise<ConnectionRequestResult>;
  prepareUse(params: {
    connectionRef: ConnectionRef;
    capability: string;
    access?: ConnectionAccess;
    transport?: "structured" | "proxy";
    caller: ConnectionCallerContext;
  }): Promise<ConnectionPrepareUseResult>;
  /** Is this cloud drive connected and usable for the caller's project, and through which account? */
  cloudDriveReadiness(params: {
    provider: CloudDriveProvider;
    connectionId?: string;
    caller: ConnectionCallerContext;
  }): Promise<CloudDriveReadiness>;
  /**
   * A short-lived access token for a connected Dropbox, OneDrive or Box
   * account. The client secret and refresh token never leave the connection
   * service; the gateway refreshes. Google Drive uses its own credentials path.
   */
  cloudDriveAccessToken(params: {
    provider: CloudDriveProvider;
    connectionId: string;
    caller: ConnectionCallerContext;
    forceRefresh?: boolean;
  }): Promise<CloudDriveAccessToken>;
  /**
   * An access token for a mailbox connection (XOAUTH2 for IMAP/SMTP, or
   * HTTPS API send when `purpose: "send"`). Background path with no chat
   * caller: the email account configuration that names the connection is the
   * authority. Adapters without mailboxes refuse.
   */
  mailboxAccessToken(params: {
    connectionRef: ConnectionRef;
    /** The last token was refused: refresh rather than serve the cached one. */
    forceRefresh?: boolean;
    /** Mailbox operation needing the token. Defaults to `"mailbox"`. */
    purpose?: ConnectionMailboxTokenPurpose;
  }): Promise<ConnectionMailboxAccessToken>;
};

export type ConnectionGuardedFetchResult = {
  response: Response;
  release: () => Promise<void>;
};

export type ConnectionAdapter = {
  id: string;
  manifest: ConnectionManifest;
  requirements(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  start(input: {
    credentialRef: VaultRef;
    options: Record<string, unknown>;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>>;
  /** Optional start path when no Vault credentialRef was supplied (for example agent handoff to the Connections page). */
  startWithoutCredential?(input: {
    options: Record<string, unknown>;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>>;
  status(input: {
    connectionId?: string;
    credentialRef?: VaultRef;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>>;
  disconnect(input: {
    credentialRef: VaultRef;
    caller: ConnectionCallerContext;
    localOnly?: boolean;
  }): Promise<Record<string, unknown>>;
  acceptsConnectionItem(item: ConnectionItemView): boolean;
  /** Throws a `needs_reconnect` failure when this connection's sign-in no longer works. */
  checkUsable?(input: { item: ConnectionItemView }): Promise<void>;
  /** A short-lived token for the gateway's own call to the provider. Absent, no direct request. */
  requestToken?(input: { item: ConnectionItemView }): Promise<string>;
  /** Optional SSRF-guarded outbound fetcher for adapters with user-configured API hosts. */
  requestFetch?(this: void, url: string, init: RequestInit, timeoutMs: number): Promise<ConnectionGuardedFetchResult>;
  /** When true, `providerRequest` also rejects `//`, `.`, control chars, and encoded `%2e`/`%2f`/`%5c` in paths. */
  strictRequestPath?: boolean;
  use(input: { capability: string; access?: ConnectionAccess; transport?: "structured" | "proxy" }): ConnectionUseSpec;
  /**
   * Optional metadata-only check run before `discoverConnectionItem` writes an unasked
   * owner/flow grant and before `useForItem` resolves Vault material. Throw a `ConnectionFailure`
   * (or an `Error`, normalized to `missing_capability`) when this item cannot serve the request.
   */
  validateItemUse?(input: {
    item: ConnectionItemView;
    capability: string;
    access?: ConnectionAccess;
    transport?: "structured" | "proxy";
  }): void;
  /** Per-item use spec for adapters whose pinned host, path prefixes, and methods live inside each Vault bundle. */
  useForItem?(input: {
    item: ConnectionItemView;
    capability: string;
    access?: ConnectionAccess;
    transport?: "structured" | "proxy";
  }): Promise<ConnectionUseSpec>;
  /** Optional non-secret display summary read from a connected item for `connections list`. */
  describeAccount?(input: {
    item: ConnectionItemView;
  }): Promise<
    Partial<
      Pick<
        ConnectionAccount,
        | "displayName"
        | "apiTarget"
        | "access"
        | "scopes"
        | "revocationConfigured"
        | "clientKind"
        | "clientAvailable"
        | "grantedCapabilities"
        | "gives"
        | "capabilities"
      >
    >
  >;
  authorizeUse?(input: {
    item: ConnectionItemView;
    capability: string;
    access?: ConnectionAccess;
    caller: ConnectionCallerContext;
  }): Promise<void>;
  oauthCallback(input: ConnectionOAuthCallbackInput): Promise<ConnectionOAuthCallbackResult>;
  /** Present on adapters whose connection is a mailbox or outbound mail sender. */
  mailboxAccessToken?(input: {
    connectionId: string;
    forceRefresh?: boolean;
    purpose?: ConnectionMailboxTokenPurpose;
  }): Promise<ConnectionMailboxAccessToken>;
};

export type ConnectionDelivery = (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>;
