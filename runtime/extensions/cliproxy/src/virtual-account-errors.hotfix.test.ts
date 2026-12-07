import type { AdapterConnectionContext, VirtualAccountVia } from "player-one/plugin-sdk/virtual-account-adapter";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLIPROXY_CONNECTION_UNREACHABLE_HOLD_MS,
  classifyCliProxyWireError,
  clearCliProxyConnectionHealth,
  getCliProxyConnectionHealth,
  parseRetryAfterSeconds,
} from "./virtual-account-errors.js";

const CONN: AdapterConnectionContext = {
  connectionProfileId: "cliproxy:default",
  providerId: "cliproxy",
  baseUrl: "http://127.0.0.1:8317",
};

const VIA_A2: VirtualAccountVia = {
  adapter: "cliproxy",
  connectionProfileId: "cliproxy:default",
  prefix: "a2",
  ref: "antigravity-d1.json",
  label: "CLIProxyAPI",
};

describe("classifyCliProxyWireError — live roll 69 regressions", () => {
  afterEach(() => {
    clearCliProxyConnectionHealth();
  });

  it("classifies CLIProxyAPI 8.1.14 429 model_cooldown (with or without status) as account_model_cooldown without holding the router", () => {
    const now = 1_765_000_000_000;
    const body = JSON.stringify({
      error: {
        code: "model_cooldown",
        message: "All credentials for model gemini-4-neon-high are cooling down",
        reset_seconds: 338_400, // 94 h
      },
    });

    // With explicit status 429
    const withStatus = classifyCliProxyWireError(CONN, VIA_A2, {
      status: 429,
      message: body,
      modelId: "gemini-4-neon-high",
      profileId: "google-antigravity:via:cliproxy:a2",
      now,
    });
    expect(withStatus.kind).toBe("account_model_cooldown");
    if (withStatus.kind === "account_model_cooldown") {
      expect(withStatus.reason).toBe("model_cooldown");
      expect(withStatus.retryAt).toBe(now + 338_400_000);
    }
    expect(getCliProxyConnectionHealth(CONN.connectionProfileId, now).healthy).toBe(true);

    // Without status (e.g. surfaced from stream error or thrown Error) — and even with a stray networkError flag.
    const withoutStatus = classifyCliProxyWireError(CONN, VIA_A2, {
      message: `429 ${body}`,
      networkError: true,
      modelId: "gemini-4-neon-high",
      profileId: "google-antigravity:via:cliproxy:a2",
      now,
    });
    expect(withoutStatus.kind).toBe("account_model_cooldown");
    if (withoutStatus.kind === "account_model_cooldown") {
      expect(withoutStatus.reason).toBe("model_cooldown");
      expect(withoutStatus.retryAt).toBe(now + 338_400_000);
    }
    expect(getCliProxyConnectionHealth(CONN.connectionProfileId, now).healthy).toBe(true);
  });

  it("classifies Antigravity 429 Individual quota reached (with or without status) and parses Resets in 3d 22h", () => {
    const now = 1_765_000_000_000;
    const msg = '429 "Individual quota reached for Gemini Models. Resets in 3d 22h."';

    const result = classifyCliProxyWireError(CONN, VIA_A2, {
      message: msg,
      modelId: "gemini-4-neon-high",
      profileId: "google-antigravity:via:cliproxy:a2",
      now,
    });
    expect(result.kind).toBe("account_model_cooldown");
    if (result.kind === "account_model_cooldown") {
      expect(result.retryAt).toBe(now + (3 * 86_400 + 22 * 3_600) * 1000);
    }
    expect(getCliProxyConnectionHealth(CONN.connectionProfileId, now).healthy).toBe(true);
  });

  it("classifies 503 auth_unavailable without status as account_model_cooldown and never holds the router", () => {
    const now = 1_765_000_000_000;
    const result = classifyCliProxyWireError(CONN, VIA_A2, {
      message: JSON.stringify({
        error: { code: "auth_unavailable", message: "no auth available", retry_after_ms: 90_000 },
      }),
      modelId: "gemini-4-neon-high",
      profileId: "google-antigravity:via:cliproxy:a2",
      now,
    });
    expect(result.kind).toBe("account_model_cooldown");
    if (result.kind === "account_model_cooldown") {
      expect(result.reason).toBe("auth_unavailable");
      expect(result.retryAt).toBe(now + 90_000);
    }
    expect(getCliProxyConnectionHealth(CONN.connectionProfileId, now).healthy).toBe(true);
  });

  it("holds the router only on an explicit network error and NEVER renews the hold from its own connection_unhealthy refusal", () => {
    const t0 = 1_765_000_000_000;

    // 1. Real transport failure sets a 20 s hold.
    const realNet = classifyCliProxyWireError(CONN, VIA_A2, {
      networkError: true,
      message: "connect ECONNREFUSED 127.0.0.1:8317",
      now: t0,
    });
    expect(realNet.kind).toBe("connection_unreachable");
    const expectedUntil = t0 + CLIPROXY_CONNECTION_UNREACHABLE_HOLD_MS;
    expect(getCliProxyConnectionHealth(CONN.connectionProfileId, t0)).toMatchObject({
      healthy: false,
      until: expectedUntil,
    });

    // 2. Feeding the local outbound-transport refusal back in 10 s later MUST NOT extend or renew the hold.
    const t10 = t0 + 10_000;
    const selfRefusal = classifyCliProxyWireError(CONN, VIA_A2, {
      message: "Router connection cliproxy:default is temporarily unavailable (connection_unreachable).",
      now: t10,
    });
    expect(selfRefusal.kind).toBe("connection_unreachable");
    if (selfRefusal.kind === "connection_unreachable") {
      expect(selfRefusal.holdUntil).toBe(expectedUntil);
    }
    expect(getCliProxyConnectionHealth(CONN.connectionProfileId, t10)).toMatchObject({
      healthy: false,
      until: expectedUntil,
    });

    // 3. Once the original 20 s window elapses, the hold clears naturally — even if a late local refusal arrives.
    const t21 = expectedUntil + 1;
    expect(getCliProxyConnectionHealth(CONN.connectionProfileId, t21).healthy).toBe(true);
    const lateRefusal = classifyCliProxyWireError(CONN, VIA_A2, {
      message: "Router connection cliproxy:default is temporarily unavailable (connection_unreachable).",
      now: t21,
    });
    expect(lateRefusal.kind).toBe("upstream_error");
    expect(getCliProxyConnectionHealth(CONN.connectionProfileId, t21).healthy).toBe(true);
  });

  it("marks a router's 401 to Arc's own key on the hold, and a plain network failure not (T-1206)", () => {
    const now = 1_765_000_000_000;
    // The 6 Dec 2026 line: `401 {"error":"Invalid API key"}` from the router itself.
    const rejected = classifyCliProxyWireError(CONN, VIA_A2, {
      status: 401,
      message: '401 {"error":"Invalid API key"}',
      now,
    });
    expect(rejected).toMatchObject({ kind: "connection_unreachable", reason: "router_client_key_rejected" });
    expect(getCliProxyConnectionHealth(CONN.connectionProfileId, now)).toMatchObject({
      healthy: false,
      reason: "connection_unreachable",
      clientKeyRejected: { status: 401 },
    });
    // The local refusal that follows keeps the hold, and what it says, as it was.
    classifyCliProxyWireError(CONN, VIA_A2, {
      message: "Router connection cliproxy:default is temporarily unavailable (connection_unreachable).",
      now: now + 1_000,
    });
    expect(getCliProxyConnectionHealth(CONN.connectionProfileId, now + 1_000)).toMatchObject({
      clientKeyRejected: { status: 401 },
    });

    clearCliProxyConnectionHealth();
    classifyCliProxyWireError(CONN, VIA_A2, { networkError: true, message: "connect ECONNREFUSED", now });
    expect(getCliProxyConnectionHealth(CONN.connectionProfileId, now)).not.toHaveProperty("clientKeyRejected");
  });

  it("does not hold the router on an opaque status-less error with no network failure signal", () => {
    const now = 1_765_000_000_000;
    const result = classifyCliProxyWireError(CONN, VIA_A2, {
      message: "provider stream error",
      now,
    });
    expect(result.kind).toBe("upstream_error");
    expect(getCliProxyConnectionHealth(CONN.connectionProfileId, now).healthy).toBe(true);
  });

  it("parses Retry-After headers, JSON reset fields, and Google duration text accurately", () => {
    const now = Date.parse("2026-12-04T08:00:00Z");
    expect(parseRetryAfterSeconds({ "Retry-After": "120" }, undefined, now)).toBe(120);
    expect(parseRetryAfterSeconds(undefined, "Your quota will reset after 94h12m30s.", now)).toBe(
      94 * 3600 + 12 * 60 + 30,
    );
    expect(
      parseRetryAfterSeconds(
        undefined,
        JSON.stringify({ error: { details: [{ metadata: { quotaResetTimeStamp: "2026-12-08T06:00:00Z" } }] } }),
        now,
      ),
    ).toBe(94 * 3600);
  });
});
