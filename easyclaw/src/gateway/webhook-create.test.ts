import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { DeliveryTargetResolution } from "../cron/isolated-agent/delivery-target.js";
import { getEndpointByName, setWebhookDbPathForTests } from "../infra/webhook-endpoints.js";
import { createWebhookEndpoint, type WebhookCreateDeps } from "./webhook-create.js";

const cfg = { hooks: { enabled: true, token: "tok" } } as unknown as OpenClawConfig;
const okTarget: DeliveryTargetResolution = { ok: true, channel: "telegram", to: "123", mode: "explicit" };
const badTarget: DeliveryTargetResolution = {
  ok: false,
  mode: "explicit",
  error: new Error("channel not configured"),
};

function deps(over: Partial<WebhookCreateDeps> = {}): WebhookCreateDeps {
  return {
    cfg,
    agentId: "main",
    publicBaseUrl: () => "https://gw.example",
    resolveTarget: vi.fn(async () => okTarget) as unknown as WebhookCreateDeps["resolveTarget"],
    ...over,
  };
}

describe("createWebhookEndpoint (Plan 04 slice 2.3a)", () => {
  beforeEach(() => setWebhookDbPathForTests(":memory:"));
  afterEach(() => setWebhookDbPathForTests(null));

  it("fails closed when OPENCLAW_PUBLIC_URL is unset", async () => {
    const r = await createWebhookEndpoint(
      { kind: "notify", target: { channel: "telegram", to: "123" } },
      deps({ publicBaseUrl: () => null }),
    );
    expect(r).toMatchObject({ ok: false, error: "feature_unavailable" });
  });

  it("fails closed when hooks are disabled", async () => {
    const r = await createWebhookEndpoint(
      { kind: "notify", target: {} },
      deps({ cfg: { hooks: { enabled: false } } as unknown as OpenClawConfig }),
    );
    expect(r).toMatchObject({ ok: false, error: "feature_unavailable" });
  });

  it("rejects non-agent-creatable kinds", async () => {
    const r = await createWebhookEndpoint(
      { kind: "one_shot" as unknown as "notify", target: {} },
      deps(),
    );
    expect(r).toMatchObject({ ok: false, error: "invalid_kind" });
  });

  it("creates a notify endpoint when the target resolves, returning a public /webhooks URL", async () => {
    const r = await createWebhookEndpoint(
      { name: "alerts", kind: "notify", target: { channel: "telegram", to: "123", messageTemplate: "{{payload.text}}" } },
      deps(),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.name).toBe("alerts");
      // Public prefix, not hooks.basePath: this is the URL an agent hands out, and
      // it has to match the route tenant ingress forwards (ticket 2408).
      expect(r.url).toBe("https://gw.example/webhooks/alerts");
      expect(r.kind).toBe("notify");
    }
    const row = getEndpointByName("alerts");
    expect(row).toMatchObject({ source: "agent", kind: "notify", creator: "main" });
  });

  it("ABUSE GUARD: rejects a notify target that does not resolve to a configured channel", async () => {
    const resolveTarget = vi.fn(async () => badTarget) as unknown as WebhookCreateDeps["resolveTarget"];
    const r = await createWebhookEndpoint(
      { kind: "notify", target: { channel: "telegram", to: "+15551234567" } },
      deps({ resolveTarget }),
    );
    expect(r).toMatchObject({ ok: false, error: "target_not_allowed" });
    expect(resolveTarget).toHaveBeenCalledOnce();
  });

  it("rejects a duplicate active name", async () => {
    await createWebhookEndpoint({ name: "dup", kind: "notify", target: { channel: "telegram", to: "1" } }, deps());
    const r = await createWebhookEndpoint({ name: "dup", kind: "notify", target: { channel: "telegram", to: "1" } }, deps());
    expect(r).toMatchObject({ ok: false, error: "name_in_use" });
  });

  it("mints a path-as-secret name when none is supplied", async () => {
    const r = await createWebhookEndpoint({ kind: "notify", target: { channel: "telegram", to: "1" } }, deps());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.name.length).toBeGreaterThanOrEqual(20);
  });

  it("agent_turn with deliver:false does not require a delivery target", async () => {
    const resolveTarget = vi.fn(async () => badTarget) as unknown as WebhookCreateDeps["resolveTarget"];
    const r = await createWebhookEndpoint(
      { name: "runner", kind: "agent_turn", target: { deliver: false, message: "go" } },
      deps({ resolveTarget }),
    );
    expect(r.ok).toBe(true);
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  it("rejects legacy ENV-backed HMAC auth on the agent creation path", async () => {
    const r = await createWebhookEndpoint(
      {
        name: "signed",
        kind: "notify",
        target: { channel: "telegram", to: "1" },
        auth: { mode: "hmac", secretRef: "GH_SECRET", signingHeader: "x-hub-signature-256" },
        expiresMs: 60_000,
        now: 1_000,
      } as never,
      deps({ now: 1_000 }),
    );
    expect(r).toMatchObject({ ok: false, error: "invalid_auth" });
    expect(getEndpointByName("signed")).toBeNull();
  });
});
