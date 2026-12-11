import type { AdapterConnectionContext, VirtualAccountVia } from "player-one/plugin-sdk/virtual-account-adapter";
import { afterEach, describe, expect, it } from "vitest";
import { classifyCliProxyWireError, clearCliProxyConnectionHealth } from "./virtual-account-errors.js";
import { normalizeCliProxyCredentialsToSnapshots } from "./virtual-account-mapping.js";

// The answer CLIProxyAPI gives for an account its vendor suspended.
const D2_STATUS = 403;
const D2_TRACE = "20260101000000-a1b2c3d4e5f60718-00000000-0000-4000-8000-000000000000";
const D2_BODY =
  '{"error":{"code":403,"message":"This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.","status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"TOS_VIOLATION","domain":"cloudcode-pa.googleapis.com","metadata":{"uiMessage":"true","appeal_url":"https://antigravity.google.com/appeal","appeal_url_link_text":"Submit Appeal"}}]}}';
const APPEAL = "https://antigravity.google.com/appeal";

const CONN: AdapterConnectionContext = {
  connectionProfileId: "cliproxy:default",
  providerId: "cliproxy",
  baseUrl: "http://127.0.0.1:8317",
};

const VIA_A8: VirtualAccountVia = {
  adapter: "cliproxy",
  connectionProfileId: "cliproxy:default",
  prefix: "a8",
  ref: "a1b2c3d4e5f60718",
  label: "CLIProxyAPI",
};

describe("classifyCliProxyWireError: vendor suspension", () => {
  afterEach(() => {
    clearCliProxyConnectionHealth();
  });

  it("classifies a real 403 TOS_VIOLATION as account_suspended with Google's appeal page, not auth_expired", () => {
    const classified = classifyCliProxyWireError(CONN, VIA_A8, {
      status: D2_STATUS,
      message: D2_BODY,
      headers: { "x-cpa-trace-id": D2_TRACE },
      now: 1_000,
    });
    expect(classified).toMatchObject({ kind: "account_suspended", reason: "tos_violation", appealUrl: APPEAL });
    expect(classified.trace.status).toBe(403);
  });

  it("reads the same body when the status only survives inside the message, as Arc's run log showed it", () => {
    const classified = classifyCliProxyWireError(CONN, VIA_A8, { message: `403: ${D2_BODY}`, now: 1_000 });
    expect(classified).toMatchObject({ kind: "account_suspended", appealUrl: APPEAL });
  });

  it("keeps the suspension but drops an appeal link that is not plain https", () => {
    for (const bad of [
      "javascript:alert(1)",
      "http://antigravity.google.com/appeal",
      "https://user:pass@antigravity.google.com/appeal", // secret-scan-ok: a fake userinfo URL the guard must refuse
      `https://example.com/${"a".repeat(600)}`,
    ]) {
      const body = D2_BODY.replace(APPEAL, bad);
      const classified = classifyCliProxyWireError(CONN, VIA_A8, { status: 403, message: body, now: 1_000 });
      expect(classified.kind).toBe("account_suspended");
      expect(classified).not.toHaveProperty("appealUrl");
    }
  });

  it("leaves a 403 without the vendor's suspension code as auth_expired", () => {
    const body = D2_BODY.replace("TOS_VIOLATION", "ACCESS_TOKEN_SCOPE_INSUFFICIENT");
    const classified = classifyCliProxyWireError(CONN, VIA_A8, { status: 403, message: body, now: 1_000 });
    expect(classified.kind).toBe("auth_expired");
  });

  it("does not read the English sentence: the same words without the code are not a suspension", () => {
    const words =
      '{"error":{"code":403,"message":"This service has been disabled in this account for violation of Terms of Service.","status":"PERMISSION_DENIED"}}';
    const classified = classifyCliProxyWireError(CONN, VIA_A8, { status: 403, message: words, now: 1_000 });
    expect(classified.kind).toBe("auth_expired");
  });
});

describe("normalizeCliProxyCredentialsToSnapshots: vendor suspension from the credentials read", () => {
  function d2Entry(overrides: Record<string, unknown>) {
    return {
      auth_index: "a1b2c3d4e5f60718",
      name: "antigravity-d2.json",
      provider: "antigravity",
      account_type: "oauth",
      prefix: "a8",
      ...overrides,
    };
  }

  function snapshotFor(entry: Record<string, unknown>) {
    const [snap] = normalizeCliProxyCredentialsToSnapshots({
      credentials: { files: [entry] },
      modelsByRef: { a1b2c3d4e5f60718: { models: [{ id: "a8/gemini-4-neon-xhigh" }, { id: "gemini-4-neon-xhigh" }] } },
      observedAt: 1_000,
      label: "CLIProxyAPI",
      operatorScoped: false,
    });
    return snap;
  }

  it("carries tos_violation and the appeal link while the router has the account off (v8.1.14 fields)", () => {
    const snap = snapshotFor(
      d2Entry({ disabled: true, status: "disabled", status_message: "tos_violation", tos_appeal_url: APPEAL }),
    );
    expect(snap?.display?.status).toBe("disabled_upstream");
    // Non-operator redaction keeps it: the vendor's public appeal page names no one.
    expect(snap?.display?.suspension).toEqual({ appealUrl: APPEAL });
  });

  it("keeps the suspension without a link when the router gives none or an unsafe one", () => {
    const snap = snapshotFor(
      d2Entry({ disabled: true, status_message: "tos_violation", tos_appeal_url: "javascript:alert(1)" }),
    );
    expect(snap?.display?.suspension).toEqual({});
  });

  it("drops the suspension once the router reports the account active again", () => {
    const snap = snapshotFor(d2Entry({ disabled: false, status: "active", status_message: "" }));
    expect(snap?.display?.status).toBe("active");
    expect(snap?.display?.suspension).toBeUndefined();
  });

  it("does not call a plain router switch-off a suspension", () => {
    const snap = snapshotFor(d2Entry({ disabled: true, status: "disabled", status_message: "" }));
    expect(snap?.display?.status).toBe("disabled_upstream");
    expect(snap?.display?.suspension).toBeUndefined();
  });
});
