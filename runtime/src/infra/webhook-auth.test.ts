import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { authenticateEndpoint, ipAllowed, replayProtectionEnabled, verifyWebhookHmac } from "./webhook-auth.js";
import type { WebhookAuth, WebhookEndpoint } from "./webhook-endpoints.js";

function endpoint(over: Partial<WebhookEndpoint> = {}): WebhookEndpoint {
  return {
    id: "whk_test",
    name: "test",
    kind: "notify",
    target: {},
    source: "agent",
    owner: null,
    creator: null,
    auth: { mode: "path" },
    enabled: true,
    oneShot: false,
    contentTypes: [],
    maxBytes: 1_048_576,
    ipAllowlist: null,
    createdAt: 0,
    expiresAt: null,
    revokedAt: null,
    revokedReason: null,
    lastFiredAt: null,
    fireCount: 0,
    lastError: null,
    ...over,
  };
}

const EMPTY = Buffer.alloc(0);

describe("ipAllowed", () => {
  it("allows all when the allowlist is empty/absent", () => {
    expect(ipAllowed("1.2.3.4", null)).toBe(true);
    expect(ipAllowed("1.2.3.4", [])).toBe(true);
    expect(ipAllowed(undefined, null)).toBe(true);
  });
  it("denies when restricted but the client IP is unknown", () => {
    expect(ipAllowed(undefined, ["10.0.0.0/8"])).toBe(false);
    expect(ipAllowed(null, ["10.0.0.0/8"])).toBe(false);
  });
  it("matches exact IPs and CIDR ranges, rejects outsiders", () => {
    expect(ipAllowed("10.1.2.3", ["10.0.0.0/8"])).toBe(true);
    expect(ipAllowed("10.1.2.3", ["192.168.0.0/16", "10.0.0.0/8"])).toBe(true);
    expect(ipAllowed("203.0.113.5", ["203.0.113.5"])).toBe(true);
    expect(ipAllowed("8.8.8.8", ["10.0.0.0/8"])).toBe(false);
    expect(ipAllowed("203.0.113.6", ["203.0.113.5"])).toBe(false);
  });
});

describe("verifyWebhookHmac", () => {
  const secret = "s3cr3t";
  const body = Buffer.from(JSON.stringify({ hello: "world" }));
  const sig = createHmac("sha256", secret).update(body).digest("hex");
  const env = { WH_SECRET: secret } as NodeJS.ProcessEnv;
  const auth = (over: Partial<WebhookAuth> = {}): WebhookAuth => ({
    mode: "hmac",
    secretRef: "WH_SECRET",
    ...over,
  });

  it("fails closed when secretRef is absent", () => {
    const r = verifyWebhookHmac({ auth: { mode: "hmac" }, rawBody: body, headers: {}, env });
    expect(r.ok).toBe(false);
  });
  it("fails closed when the referenced env var is unset", () => {
    const r = verifyWebhookHmac({ auth: auth(), rawBody: body, headers: { "x-webhook-signature": sig }, env: {} });
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) {
      expect(r.reason).toContain("unset");
    }
  });
  it("fails when the signature header is missing", () => {
    const r = verifyWebhookHmac({ auth: auth(), rawBody: body, headers: {}, env });
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) {
      expect(r.reason).toContain("missing signature header");
    }
  });
  it("accepts a correct signature (default header)", () => {
    const r = verifyWebhookHmac({ auth: auth(), rawBody: body, headers: { "x-webhook-signature": sig }, env });
    expect(r.ok).toBe(true);
  });
  it("strips the <algo>= provider prefix (GitHub style)", () => {
    const r = verifyWebhookHmac({
      auth: auth(),
      rawBody: body,
      headers: { "x-webhook-signature": `sha256=${sig}` },
      env,
    });
    expect(r.ok).toBe(true);
  });
  it("honours a custom signing header", () => {
    const r = verifyWebhookHmac({
      auth: auth({ signingHeader: "X-Hub-Signature-256" }),
      rawBody: body,
      headers: { "x-hub-signature-256": sig },
      env,
    });
    expect(r.ok).toBe(true);
  });
  it("rejects a wrong signature", () => {
    const r = verifyWebhookHmac({ auth: auth(), rawBody: body, headers: { "x-webhook-signature": "deadbeef" }, env });
    expect(r).toMatchObject({ ok: false, reason: "hmac_mismatch" });
  });
  it("rejects a signature computed over a different body", () => {
    const other = createHmac("sha256", secret).update(Buffer.from("tampered")).digest("hex");
    const r = verifyWebhookHmac({ auth: auth(), rawBody: body, headers: { "x-webhook-signature": other }, env });
    expect(r).toMatchObject({ ok: false, reason: "hmac_mismatch" });
  });
  it("rejects non-hex garbage without throwing", () => {
    const r = verifyWebhookHmac({ auth: auth(), rawBody: body, headers: { "x-webhook-signature": "not-hex!!" }, env });
    expect(r.ok).toBe(false);
  });
  it("rejects an unsupported signing algorithm", () => {
    const r = verifyWebhookHmac({
      auth: auth({ signingAlgorithm: "sha9999" }),
      rawBody: body,
      headers: { "x-webhook-signature": sig },
      env,
    });
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) {
      expect(r.reason).toContain("unsupported signing algorithm");
    }
  });
  it("accepts sha512 as an allowlisted algorithm", () => {
    const sig512 = createHmac("sha512", secret).update(body).digest("hex");
    const r = verifyWebhookHmac({
      auth: auth({ signingAlgorithm: "sha512" }),
      rawBody: body,
      headers: { "x-webhook-signature": sig512 },
      env,
    });
    expect(r.ok).toBe(true);
  });
});

describe("authenticateEndpoint", () => {
  const body = Buffer.from("{}");
  const name = "test"; // matches the endpoint() fixture's name
  it("path mode: allowed once resolved (name was the secret)", () => {
    const r = authenticateEndpoint({
      endpoint: endpoint(),
      requestName: name,
      token: undefined,
      rawBody: body,
      headers: {},
      clientIp: "1.2.3.4",
    });
    expect(r.ok).toBe(true);
  });
  it("fails closed when the resolved row's name does not match the request path", () => {
    const r = authenticateEndpoint({
      endpoint: endpoint({ name: "other" }),
      requestName: name,
      token: undefined,
      rawBody: body,
      headers: {},
      clientIp: null,
    });
    expect(r).toMatchObject({ ok: false, status: 401, reason: "endpoint_name_mismatch" });
  });
  it("CIDR block returns 403 before any auth-mode check", () => {
    const r = authenticateEndpoint({
      endpoint: endpoint({ ipAllowlist: ["10.0.0.0/8"] }),
      requestName: name,
      token: undefined,
      rawBody: body,
      headers: {},
      clientIp: "8.8.8.8",
    });
    expect(r).toMatchObject({ ok: false, status: 403, reason: "ip_not_allowed" });
  });
  it("bearer mode: accepts the matching secret, 401s a mismatch, fails closed without a secret", () => {
    const ep = endpoint({ auth: { mode: "bearer", secretRef: "EP_TOKEN" } });
    const env = { EP_TOKEN: "let-me-in" } as NodeJS.ProcessEnv;
    expect(
      authenticateEndpoint({
        endpoint: ep,
        requestName: name,
        token: "let-me-in",
        rawBody: body,
        headers: {},
        clientIp: null,
        env,
      }).ok,
    ).toBe(true);
    expect(
      authenticateEndpoint({
        endpoint: ep,
        requestName: name,
        token: "nope",
        rawBody: body,
        headers: {},
        clientIp: null,
        env,
      }),
    ).toMatchObject({ ok: false, status: 401, reason: "bearer_mismatch" });
    expect(
      authenticateEndpoint({
        endpoint: ep,
        requestName: name,
        token: "let-me-in",
        rawBody: body,
        headers: {},
        clientIp: null,
        env: {},
      }),
    ).toMatchObject({ ok: false, status: 401 });
    expect(
      authenticateEndpoint({
        endpoint: endpoint({ auth: { mode: "bearer" } }),
        requestName: name,
        token: "x",
        rawBody: body,
        headers: {},
        clientIp: null,
      }),
    ).toMatchObject({ ok: false, status: 401 });
  });
  it("bearer mode: a missing token reports missing_authorization, not a mismatch", () => {
    const ep = endpoint({ auth: { mode: "bearer", secretRef: "EP_TOKEN" } });
    const env = { EP_TOKEN: "let-me-in" } as NodeJS.ProcessEnv;
    expect(
      authenticateEndpoint({
        endpoint: ep,
        requestName: name,
        token: undefined,
        rawBody: body,
        headers: {},
        clientIp: null,
        env,
      }),
    ).toMatchObject({ ok: false, status: 401, reason: "missing_authorization" });
  });
  it("hmac mode: delegates to verifyWebhookHmac and maps failure to 401", () => {
    const secret = "k";
    const env = { H: secret } as NodeJS.ProcessEnv;
    const ep = endpoint({ auth: { mode: "hmac", secretRef: "H" } });
    const good = createHmac("sha256", secret).update(body).digest("hex");
    expect(
      authenticateEndpoint({
        endpoint: ep,
        requestName: name,
        token: undefined,
        rawBody: body,
        headers: { "x-webhook-signature": good },
        clientIp: null,
        env,
      }).ok,
    ).toBe(true);
    expect(
      authenticateEndpoint({
        endpoint: ep,
        requestName: name,
        token: undefined,
        rawBody: body,
        headers: {},
        clientIp: null,
        env,
      }),
    ).toMatchObject({ ok: false, status: 401 });
  });
  it("unknown mode fails closed", () => {
    const ep = endpoint({ auth: { mode: "weird" as unknown as WebhookAuth["mode"] } });
    expect(
      authenticateEndpoint({
        endpoint: ep,
        requestName: name,
        token: undefined,
        rawBody: body,
        headers: {},
        clientIp: null,
      }),
    ).toMatchObject({ ok: false, status: 401 });
  });
});

describe("replayProtectionEnabled", () => {
  it("is on for notify/agent_turn/one_shot/consumer, off for flow_trigger", () => {
    expect(replayProtectionEnabled({ kind: "notify" })).toBe(true);
    expect(replayProtectionEnabled({ kind: "agent_turn" })).toBe(true);
    expect(replayProtectionEnabled({ kind: "one_shot" })).toBe(true);
    expect(replayProtectionEnabled({ kind: "flow_trigger" })).toBe(false);
  });
});
