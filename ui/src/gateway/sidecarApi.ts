import type { SidecarLoginResponse } from "./types";

export class SidecarHttpError extends Error {
  readonly name = "SidecarHttpError";
  constructor(
    readonly status: number,
    readonly statusText: string,
    readonly body: unknown,
    message: string,
  ) {
    super(message);
  }
}

export class SidecarNetworkError extends Error {
  readonly name = "SidecarNetworkError";
  constructor(
    readonly url: string,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
  }
}

function extractBodyMessage(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const b = body as Record<string, unknown>;
  if (typeof b.message === "string" && b.message) return b.message;
  if (typeof b.error === "string" && b.error) return b.error;
  if (typeof b.detail === "string" && b.detail) return b.detail;
  if (typeof b.title === "string" && b.title) return b.title;
  return undefined;
}

export interface SidecarApi {
  // deviceId binds this session to the browser's device so an operator can
  // revoke it server-side (Phase 2 cascade).
  login(username: string, password: string, deviceId?: string): Promise<SidecarLoginResponse>;
  logout(): Promise<void>;
  me(): Promise<{ id: string; username: string; role: string } | null>;
  refresh(): Promise<SidecarLoginResponse | null>;
  gatewayStatus(): Promise<{ gatewayReachable: boolean }>;
  // Operator-only: kill another device's Easy auth session (Devices page revoke).
  revokeDevice(deviceId: string): Promise<void>;
}

export function createSidecarApi(baseUrl: string, getToken: () => string): SidecarApi {
  const normalizeUrl = (url: string) => url.replace(/\/+$/, "");

  async function request<T>(
    path: string,
    options: RequestInit = {},
  ): Promise<T> {
    const url = `${normalizeUrl(baseUrl)}${path}`;
    const token = getToken();

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(options.headers as Record<string, string>),
    };

    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    let res: Response;
    try {
      res = await fetch(url, { ...options, headers });
    } catch (err) {
      throw new SidecarNetworkError(
        url,
        `Cannot reach the Easy gateway at ${url}`,
        err,
      );
    }

    if (!res.ok) {
      let body: unknown = null;
      try {
        const text = await res.text();
        if (text) {
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
        }
      } catch {
        // body unreadable -- ignore
      }
      // Only surface body content as the error message when the server
      // returned structured JSON. Raw text/HTML bodies (e.g. an nginx 405
      // error page) leak server internals and confuse users, so we keep
      // them on the error object for debugging but show only the status.
      const bodyMessage = extractBodyMessage(body);
      throw new SidecarHttpError(
        res.status,
        res.statusText,
        body,
        bodyMessage ?? `${res.status} ${res.statusText || "Request failed"}`,
      );
    }

    return res.json() as Promise<T>;
  }

  return {
    async login(username: string, password: string, deviceId?: string): Promise<SidecarLoginResponse> {
      return request<SidecarLoginResponse>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password, deviceId }),
      });
    },

    async revokeDevice(deviceId: string): Promise<void> {
      await request(`/api/devices/${encodeURIComponent(deviceId)}/revoke`, { method: "POST" });
    },

    async logout(): Promise<void> {
      await request("/api/auth/logout", { method: "POST" });
    },

    async me(): Promise<{ id: string; username: string; role: string } | null> {
      try {
        return await request("/api/auth/me");
      } catch {
        return null;
      }
    },

    async refresh(): Promise<SidecarLoginResponse | null> {
      try {
        return await request<SidecarLoginResponse>("/api/auth/refresh", {
          method: "POST",
        });
      } catch {
        return null;
      }
    },

    async gatewayStatus(): Promise<{ gatewayReachable: boolean }> {
      try {
        return await request<{ gatewayReachable: boolean }>("/api/auth/gateway-status");
      } catch {
        // Fail open: if the probe itself can't be reached, don't block login on
        // it (an unavailable gateway will surface its own error on login).
        return { gatewayReachable: true };
      }
    },
  };
}
