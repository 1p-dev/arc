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

export interface BindingResponse {
  id: string;
  port: number;
  domain: string;
  isActive: boolean;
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

export type PlayerOneAdminFetch = typeof fetch;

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

  getBindings(): Promise<BindingResponse[]> {
    return this.requestJson<BindingResponse[]>("get bindings", "GET", "/api/sidecar/bindings");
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

  private async requestJson<T>(operation: string, method: string, path: string, body?: unknown): Promise<T> {
    const text = await this.request(operation, method, path, body);
    if (!text) {
      throw new Error(`Player One Admin API ${operation} returned an empty response`);
    }
    return JSON.parse(text) as T;
  }

  private async requestVoid(operation: string, method: string, path: string, body?: unknown): Promise<void> {
    await this.request(operation, method, path, body);
  }

  private async request(operation: string, method: string, path: string, body?: unknown): Promise<string> {
    const response = await this.fetchImpl(`${this.config.baseUrl}${path}`, {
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
