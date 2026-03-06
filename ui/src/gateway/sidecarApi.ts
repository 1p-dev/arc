import type { SidecarLoginResponse } from "./types";

export interface SidecarApi {
  login(username: string, password: string): Promise<SidecarLoginResponse>;
  logout(): Promise<void>;
  me(): Promise<{ id: string; username: string; role: string } | null>;
}

export function createSidecarApi(baseUrl: string, getToken: () => string): SidecarApi {
  const normalizeUrl = (url: string) => url.replace(/\/+$/, "");

  async function request<T>(
    path: string,
    options: RequestInit = {}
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

    const res = await fetch(url, {
      ...options,
      headers,
    });

    if (!res.ok) {
      throw new Error(`Sidecar API error: ${res.status} ${res.statusText}`);
    }

    return res.json();
  }

  return {
    async login(username: string, password: string): Promise<SidecarLoginResponse> {
      return request<SidecarLoginResponse>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password }),
      });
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
  };
}
