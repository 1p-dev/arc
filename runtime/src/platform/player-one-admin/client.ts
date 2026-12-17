export interface PlayerOneAdminConfig {
  baseUrl: string;
  instanceToken: string;
}

export interface AdminConfigResponse {
  instanceId: string;
  limits: {
    maxSites: number;
    maxCustomDomains: number;
    maxStorageGb: number;
  };
  plan: {
    code: string;
    name: string;
  };
}

/** Who made a binding or changed its state (the platform repo ADR-056 rule 1). */
export type SiteActorKind = "installation" | "person" | "admin";

/** One of a binding's two newest state changes. */
export interface BindingChange {
  isActive: boolean;
  by: { kind: SiteActorKind };
  /** ISO time of the change. */
  at: string;
}

/**
 * A site: a domain to a port of this instance. `status`, `createdBy` and
 * `changes` come from platform releases since v1.0.380; a binding stored before
 * them reads as made by the installation with no changes.
 */
export interface BindingResponse {
  id: string;
  port: number;
  domain: string;
  isActive: boolean;
  status?: "live" | "applying" | "failed" | "off" | "waiting-for-dns";
  createdBy?: { kind: SiteActorKind };
  changes?: BindingChange[];
}

/**
 * What the person who set this instance up told the platform's welcome while
 * it came up (the platform repo `GET /api/sidecar/sign-up-welcome`). Interests and
 * team size are the welcome's fixed ids; `teamName` is the organization's name
 * when it is a team's own, else null.
 */
export interface SignUpWelcomeResponse {
  callMe: string | null;
  interests: string[];
  teamSize: string | null;
  teamName: string | null;
  answeredAt: string;
}

export interface MoveSiteResponse {
  port: number;
  bindings: BindingResponse[];
}

export interface CreateSiteResponse {
  domain: string;
  port: number;
}

export interface SiteEvent {
  type: string;
  message: string;
  timestamp?: string | null;
}

export interface DomainResponse {
  domain: string;
  type: string;
  verified: boolean;
  cnameTarget?: string | null;
  createdAt: string;
}

export interface AddDomainResponse {
  domain: string;
  type: string;
  verified: boolean;
  cnameTarget?: string | null;
  message?: string | null;
}

export interface VerifyDomainResponse {
  domain: string;
  verified: boolean;
  message?: string | null;
}

/** The release the control plane would roll this instance to. */
export interface SidecarUpgradeTarget {
  name: string;
  gateway: string;
  ui: string;
}

/**
 * What the control plane says about an upgrade for this instance (camelCase,
 * as it serializes its `SidecarUpgradeStatusResponse`). `current` is the control
 * plane's own record of the running images, not read from the pod. `deadline`
 * is set only while the instance waits in a rollout; `state` is its member
 * state in that rollout, null outside one.
 */
export interface SidecarUpgradeStatus {
  upgradeAvailable: boolean;
  current: { gateway: string; ui: string };
  target: SidecarUpgradeTarget | null;
  deadline: string | null;
  state: string | null;
  operationId: string | null;
}

/**
 * Who pressed Upgrade inside the instance. Audit attribution only: the control
 * plane records it and never authorizes on it, and the instance vouches for it.
 */
export interface SidecarUpgradeRequest {
  userId?: string;
  userEmail?: string;
}

/** `202 Accepted`: the upgrade is queued, not done. Re-read the status later. */
export interface SidecarUpgradeResponse {
  operationId: string;
}

export type PlayerOneAdminFetch = typeof fetch;

/** How long a read of the bindings may take before it is abandoned. */
export const BINDINGS_READ_TIMEOUT_MS = 10_000;

export class PlayerOneAdminApiError extends Error {
  readonly status: number;
  readonly body: string;
  readonly method: string;
  readonly path: string;

  constructor(options: { operation: string; status: number; body: string; method: string; path: string }) {
    const detail = options.body || `HTTP ${options.status}`;
    super(`Failed to ${options.operation}: ${detail}`);
    this.name = "PlayerOneAdminApiError";
    this.status = options.status;
    this.body = options.body;
    this.method = options.method;
    this.path = options.path;
  }
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

export function getPlayerOneAdminConfig(env: NodeJS.ProcessEnv = process.env): PlayerOneAdminConfig | undefined {
  const baseUrl = firstNonEmpty(env.PLAYER_ONE_ADMIN_API_URL, env.Sidecar__AdminApiUrl);
  const instanceToken = /* secret-scan-ok: runtime environment lookup */ firstNonEmpty(
    env.PLAYER_ONE_ADMIN_INSTANCE_TOKEN,
    env.Sidecar__InstanceToken,
  );
  if (!baseUrl || !instanceToken) {
    return undefined;
  }
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    instanceToken,
  };
}

export function createPlayerOneAdminClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: PlayerOneAdminFetch = fetch,
): PlayerOneAdminClient | undefined {
  const config = getPlayerOneAdminConfig(env);
  return config ? new PlayerOneAdminClient(config, fetchImpl) : undefined;
}

export class PlayerOneAdminClient {
  private readonly config: PlayerOneAdminConfig;
  private readonly fetchImpl: PlayerOneAdminFetch;

  constructor(config: PlayerOneAdminConfig, fetchImpl: PlayerOneAdminFetch = fetch) {
    this.config = { ...config, baseUrl: config.baseUrl.replace(/\/+$/, "") };
    this.fetchImpl = fetchImpl;
  }

  getConfig(): Promise<AdminConfigResponse> {
    return this.requestJson<AdminConfigResponse>("get config", "GET", "/api/sidecar/config");
  }

  /**
   * The instance's bindings. The read is aborted after `timeoutMs` (10 s by
   * default), so a hung platform never holds a caller -- `hosting list` or the
   * boot reconcile -- open: it fails as any unanswered read does.
   */
  getBindings(options: { timeoutMs?: number } = {}): Promise<BindingResponse[]> {
    return this.requestJson<BindingResponse[]>("get bindings", "GET", "/api/sidecar/bindings", undefined, {
      timeoutMs: options.timeoutMs ?? BINDINGS_READ_TIMEOUT_MS,
    });
  }

  createSite(port: number): Promise<CreateSiteResponse> {
    return this.requestJson<CreateSiteResponse>("create site", "POST", "/api/sidecar/sites", {
      port,
    });
  }

  stopSite(port: number): Promise<void> {
    return this.requestVoid("stop site", "POST", `/api/sidecar/sites/${port}/stop`);
  }

  postEvents(events: SiteEvent[]): Promise<void> {
    return this.requestVoid("post events", "POST", "/api/sidecar/events", { events });
  }

  getDomains(): Promise<DomainResponse[]> {
    return this.requestJson<DomainResponse[]>("get domains", "GET", "/api/sidecar/domains");
  }

  addDomain(domain: string): Promise<AddDomainResponse> {
    return this.requestJson<AddDomainResponse>("add domain", "POST", "/api/sidecar/domains", {
      domain,
    });
  }

  verifyDomain(domain: string): Promise<VerifyDomainResponse> {
    return this.requestJson<VerifyDomainResponse>(
      "verify domain",
      "POST",
      `/api/sidecar/domains/${encodeURIComponent(domain)}/verify`,
    );
  }

  deleteDomain(domain: string): Promise<void> {
    return this.requestVoid("delete domain", "DELETE", `/api/sidecar/domains/${encodeURIComponent(domain)}`);
  }

  createBinding(port: number, domain: string): Promise<BindingResponse> {
    return this.requestJson<BindingResponse>("create binding", "POST", "/api/sidecar/bindings", {
      port,
      domain,
    });
  }

  /**
   * Move every address on `fromPort` to `toPort`, ids and history kept. 404 when
   * no site is on `fromPort`, 409 when `toPort` already has one.
   */
  moveSite(fromPort: number, toPort: number): Promise<MoveSiteResponse> {
    return this.requestJson<MoveSiteResponse>("move site", "POST", `/api/sidecar/sites/${fromPort}/move`, {
      port: toPort,
    });
  }

  updateBinding(bindingId: string, isActive: boolean): Promise<BindingResponse> {
    return this.requestJson<BindingResponse>(
      "update binding",
      "PUT",
      `/api/sidecar/bindings/${encodeURIComponent(bindingId)}`,
      { isActive },
    );
  }

  deleteBinding(bindingId: string): Promise<void> {
    return this.requestVoid("delete binding", "DELETE", `/api/sidecar/bindings/${encodeURIComponent(bindingId)}`);
  }

  /**
   * The welcome's answers, or null while there are none (a `204`: not given
   * yet, or skipped). A platform from before the welcome answers `404`, which
   * surfaces as `PlayerOneAdminApiError`.
   */
  async getSignUpWelcome(options: { timeoutMs?: number } = {}): Promise<SignUpWelcomeResponse | null> {
    const text = await this.request("get sign-up welcome", "GET", "/api/sidecar/sign-up-welcome", undefined, {
      timeoutMs: options.timeoutMs ?? BINDINGS_READ_TIMEOUT_MS,
    });
    return text ? (JSON.parse(text) as SignUpWelcomeResponse) : null;
  }

  getUpgradeStatus(): Promise<SidecarUpgradeStatus> {
    return this.requestJson<SidecarUpgradeStatus>("get upgrade status", "GET", "/api/sidecar/upgrade");
  }

  /**
   * Ask the control plane to upgrade this instance. A `202` answers with the
   * operation id; the pod is replaced later, so the caller never observes the
   * upgrade finish from inside. `409` (an operation is already active) and
   * `400` (nothing published, a downgrade, already current, intent not active)
   * surface as `PlayerOneAdminApiError` with the control plane's `{message}`
   * body.
   */
  requestUpgrade(request: SidecarUpgradeRequest = {}): Promise<SidecarUpgradeResponse> {
    return this.requestJson<SidecarUpgradeResponse>("request upgrade", "POST", "/api/sidecar/upgrade", request);
  }

  private async requestJson<T>(
    operation: string,
    method: string,
    path: string,
    body?: unknown,
    options: { timeoutMs?: number } = {},
  ): Promise<T> {
    const text = await this.request(operation, method, path, body, options);
    if (!text) {
      throw new Error(`Player One Admin API ${operation} returned an empty response`);
    }
    return JSON.parse(text) as T;
  }

  private async requestVoid(operation: string, method: string, path: string, body?: unknown): Promise<void> {
    await this.request(operation, method, path, body);
  }

  private async request(
    operation: string,
    method: string,
    path: string,
    body?: unknown,
    options: { timeoutMs?: number } = {},
  ): Promise<string> {
    const response = await this.fetchImpl(`${this.config.baseUrl}${path}`, {
      ...(options.timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(options.timeoutMs) }),
      method,
      headers: {
        Authorization: `Bearer ${this.config.instanceToken}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const responseBody = await response.text();
    if (!response.ok) {
      throw new PlayerOneAdminApiError({
        operation,
        status: response.status,
        body: responseBody,
        method,
        path,
      });
    }
    return responseBody;
  }
}
