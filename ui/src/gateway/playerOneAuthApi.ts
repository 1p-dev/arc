import { recordSelfHosted } from "@/lib/self-hosted";
import type {
  GatewayStatusResponse,
  OidcCompleteRequest,
  PlayerOneAuthLoginResponse,
  PlayerOneAuthLogoutResponse,
} from "./types";

export class PlayerOneAuthHttpError extends Error {
  readonly name = "PlayerOneAuthHttpError";
  constructor(
    readonly status: number,
    readonly statusText: string,
    readonly body: unknown,
    message: string,
  ) {
    super(message);
  }
}

export class PlayerOneAuthNetworkError extends Error {
  readonly name = "PlayerOneAuthNetworkError";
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

/** What `/connect-device` sends when the user approves a companion. */
export interface DeviceCodeRequest {
  state: string;
  codeChallenge: string;
  redirectUri: string;
  deviceName: string;
  platform: string;
  /** A phone's QR code: it signs in only after this page approves the phone that scanned it. */
  approveAfterClaim?: boolean;
  /** True when the browser extension takes the code in the approval page. */
  takenInPage?: boolean;
}

/** What the page that showed a phone's QR code sees of it. */
export type DeviceCodeStatus =
  | { state: "waiting" }
  // `confirmationCode`: the digits the phone that claimed the code shows too.
  | { state: "claimed"; deviceName: string; platform: string; confirmationCode: string }
  | { state: "approved" }
  | { state: "gone" };

export interface PlayerOneAuthApi {
  // deviceId binds this session to the browser's device so an operator can
  // revoke it server-side.
  login(username: string, password: string, deviceId?: string): Promise<PlayerOneAuthLoginResponse>;
  // The approval half of Sidekick's browser sign-in: this session says yes,
  // and the runtime hands back a one-time code the companion redeems itself.
  createDeviceCode(request: DeviceCodeRequest): Promise<{ code: string }>;
  // A phone's QR code: has a phone scanned it, and this page's answer about that phone.
  deviceCodeStatus(code: string): Promise<DeviceCodeStatus>;
  decideDeviceCode(code: string, approve: boolean): Promise<void>;
  withdrawDeviceCode(code: string): Promise<void>;
  // The second half of "Sign in with Player One": the one-time code from
  // /login?code= with the verifier this browser kept, answered in the login
  // shape so what follows is exactly what follows a password login.
  oidcComplete(request: OidcCompleteRequest): Promise<PlayerOneAuthLoginResponse>;
  // Ends the session here; for a platform-backed one the answer also names
  // where to send the browser so the platform session ends as well.
  logout(): Promise<PlayerOneAuthLogoutResponse>;
  // Ends every other session, renewal key and device token for this user while
  // keeping the current browser session and device signed in.
  logoutOtherDevices(): Promise<{ ok: true }>;
  me(): Promise<{ id: string; username: string; role: string } | null>;
  // Throws rather than answering null, so a caller can tell a session the
  // server has ended (PlayerOneAuthHttpError 401) from a request that failed in
  // passing (a network error or a 5xx), which must not sign anybody out.
  refresh(): Promise<PlayerOneAuthLoginResponse>;
  gatewayStatus(): Promise<GatewayStatusResponse>;
  // Operator-only: kill another device's Player One auth session (Devices page revoke).
  revokeDevice(deviceId: string): Promise<void>;
}

export function createPlayerOneAuthApi(baseUrl: string, getToken: () => string): PlayerOneAuthApi {
  const normalizeUrl = (url: string) => url.replace(/\/+$/, "");

  async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const url = `${normalizeUrl(baseUrl)}${path}`;
    const token = getToken();

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(options.headers as Record<string, string>),
    };

    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    let res: Response;
    try {
      res = await fetch(url, { ...options, headers });
    } catch (err) {
      throw new PlayerOneAuthNetworkError(url, `Cannot reach the Arc runtime at ${url}`, err);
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
        // body unreadable, ignore
      }
      // Only surface body content as the error message when the server
      // returned structured JSON. Raw text or HTML bodies may leak server
      // internals, so retain them for debugging but show only the status.
      const bodyMessage = extractBodyMessage(body);
      throw new PlayerOneAuthHttpError(
        res.status,
        res.statusText,
        body,
        bodyMessage ?? `${res.status} ${res.statusText || "Request failed"}`,
      );
    }

    return res.json() as Promise<T>;
  }

  return {
    async login(
      username: string,
      password: string,
      deviceId?: string,
    ): Promise<PlayerOneAuthLoginResponse> {
      return request<PlayerOneAuthLoginResponse>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password, deviceId }),
      });
    },

    async createDeviceCode(approval: DeviceCodeRequest): Promise<{ code: string }> {
      return request<{ code: string }>("/api/auth/device-code", {
        method: "POST",
        body: JSON.stringify(approval),
      });
    },

    async deviceCodeStatus(code: string): Promise<DeviceCodeStatus> {
      return request<DeviceCodeStatus>("/api/auth/device-code/status", {
        method: "POST",
        body: JSON.stringify({ code }),
      });
    },

    async decideDeviceCode(code: string, approve: boolean): Promise<void> {
      await request("/api/auth/device-code/decide", {
        method: "POST",
        body: JSON.stringify({ code, approve }),
      });
    },

    async withdrawDeviceCode(code: string): Promise<void> {
      await request("/api/auth/device-code/withdraw", {
        method: "POST",
        body: JSON.stringify({ code }),
      });
    },

    async revokeDevice(deviceId: string): Promise<void> {
      await request(`/api/devices/${encodeURIComponent(deviceId)}/revoke`, { method: "POST" });
    },

    async oidcComplete(completion: OidcCompleteRequest): Promise<PlayerOneAuthLoginResponse> {
      return request<PlayerOneAuthLoginResponse>("/api/auth/oidc/complete", {
        method: "POST",
        body: JSON.stringify(completion),
      });
    },

    async logout(): Promise<PlayerOneAuthLogoutResponse> {
      const answer = await request<unknown>("/api/auth/logout", { method: "POST" });
      // The runtime answers an object. The check keeps a JSON scalar or null
      // (a proxy's substituted body, say) from being read as one: a logout
      // that got through is still a logout, with nowhere further to go.
      return answer && typeof answer === "object" ? (answer as PlayerOneAuthLogoutResponse) : {};
    },

    async logoutOtherDevices(): Promise<{ ok: true }> {
      return request<{ ok: true }>("/api/auth/logout-other-devices", { method: "POST" });
    },

    async me(): Promise<{ id: string; username: string; role: string } | null> {
      try {
        return await request("/api/auth/me");
      } catch {
        return null;
      }
    },

    async refresh(): Promise<PlayerOneAuthLoginResponse> {
      return request<PlayerOneAuthLoginResponse>("/api/auth/refresh", { method: "POST" });
    },

    async gatewayStatus(): Promise<GatewayStatusResponse> {
      try {
        const res = await request<GatewayStatusResponse>("/api/auth/gateway-status");
        recordSelfHosted(res.selfHosted === true);
        return res;
      } catch {
        // Fail open: an unavailable runtime surfaces its own error on login,
        // and any previously learned selfHosted flag is preserved across the outage.
        return { gatewayReachable: true };
      }
    },
  };
}
