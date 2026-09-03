import { describe, expect, it, vi } from "vitest";
import type { WebhookEndpoint } from "../infra/webhook-endpoints.js";
import type { HooksConfigResolved } from "./hooks.js";
import type { HookNotifyResult } from "./server/hooks.js";
import { dispatchRegistryEndpoint, type RegistryDispatchDeps } from "./webhook-dispatch.js";

function endpoint(over: Partial<WebhookEndpoint> = {}): WebhookEndpoint {
  return {
    id: "whk_1",
    name: "hook1",
    kind: "notify",
    target: { channel: "telegram", to: "1" },
    source: "agent",
    owner: null,
    creator: "main",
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

const hooksConfig = {
  agentPolicy: { knownAgentIds: new Set<string>(), defaultAgentId: "main", allowedAgentIds: undefined },
  sessionPolicy: {
    allowRequestSessionKey: true,
    allowedSessionKeyPrefixes: undefined,
    defaultSessionKey: "agent:main:main",
  },
} as unknown as HooksConfigResolved;

const url = new URL("http://localhost/hooks/hook1");

function deps(over: Partial<RegistryDispatchDeps> = {}): RegistryDispatchDeps {
  return {
    hooksConfig,
    dispatchNotify: vi.fn(async (): Promise<HookNotifyResult> => ({ ok: true })),
    dispatchAgent: vi.fn(() => "run_123"),
    ...over,
  };
}

function call(
  epOver: Partial<WebhookEndpoint>,
  body: string,
  d: RegistryDispatchDeps,
  headers: Record<string, string> = {},
) {
  const ep = endpoint(epOver);
  return dispatchRegistryEndpoint(
    {
      endpoint: ep,
      requestName: ep.name,
      rawBody: Buffer.from(body, "utf8"),
      headers,
      token: undefined,
      clientIp: "1.2.3.4",
      url,
    },
    d,
  );
}

describe("dispatchRegistryEndpoint (Plan 04 slice 2.3b)", () => {
  it("403s when the client IP is outside the allowlist (before dispatch)", async () => {
    const d = deps();
    const r = await call({ ipAllowlist: ["10.0.0.0/8"] }, "{}", d);
    expect(r).toMatchObject({ status: 403, fire: { ok: false } });
    expect(d.dispatchNotify).not.toHaveBeenCalled();
  });

  it("401s when the resolved row name does not match the request path", async () => {
    const ep = endpoint({ name: "other" });
    const r = await dispatchRegistryEndpoint(
      {
        endpoint: ep,
        requestName: "hook1",
        rawBody: Buffer.from("{}"),
        headers: {},
        token: undefined,
        clientIp: null,
        url,
      },
      deps(),
    );
    expect(r.status).toBe(401);
  });

  it("notify: renders the template and delivers, returning 200 + fire ok", async () => {
    const d = deps();
    const r = await call(
      { target: { channel: "telegram", to: "1", messageTemplate: "alert: {{payload.text}}" } },
      JSON.stringify({ text: "disk full" }),
      d,
    );
    expect(r).toMatchObject({ status: 200, body: { ok: true, delivered: true }, fire: { ok: true } });
    expect(d.dispatchNotify).toHaveBeenCalledWith(
      expect.objectContaining({ message: "alert: disk full", channel: "telegram", to: "1" }),
    );
  });

  it("notify: maps a delivery failure to its status + records a failed fire", async () => {
    const d = deps({
      dispatchNotify: vi.fn(
        async (): Promise<HookNotifyResult> => ({ ok: false, error: "notify delivery failed", status: 502 }),
      ),
    });
    const r = await call({ target: { channel: "telegram", to: "1", message: "x" } }, "{}", d);
    expect(r).toMatchObject({ status: 502, fire: { ok: false } });
  });

  it("notify: falls back to a literal target.message when no template", async () => {
    const d = deps();
    await call({ target: { channel: "telegram", to: "1", message: "hello" } }, "{}", d);
    expect(d.dispatchNotify).toHaveBeenCalledWith(expect.objectContaining({ message: "hello" }));
  });

  it("notify: with no template/message delivers a NEUTRAL default, never the raw body", async () => {
    const d = deps();
    await call({ target: { channel: "telegram", to: "1" } }, JSON.stringify({ secret: "leak-me" }), d);
    const sent = (d.dispatchNotify as ReturnType<typeof vi.fn>).mock.calls[0][0] as { message: string };
    expect(sent.message).toBe('Webhook "hook1" received');
    expect(sent.message).not.toContain("leak-me");
  });

  it("400s on an invalid JSON body", async () => {
    const d = deps();
    const r = await call({}, "not json", d);
    expect(r.status).toBe(400);
    expect(d.dispatchNotify).not.toHaveBeenCalled();
  });

  it("415s when the content-type is not in the endpoint allowlist", async () => {
    const d = deps();
    const ep = endpoint({ contentTypes: ["application/json"] });
    const r = await dispatchRegistryEndpoint(
      {
        endpoint: ep,
        requestName: ep.name,
        rawBody: Buffer.from("{}"),
        headers: { "content-type": "text/plain" },
        token: undefined,
        clientIp: null,
        url,
      },
      d,
    );
    expect(r).toMatchObject({ status: 415, fire: { ok: false } });
  });

  it("replay: dedupes a repeated idempotency key without re-dispatching", async () => {
    const store = new Map<string, string>();
    const d = deps({ replay: { check: (k) => store.get(k), remember: (k, v) => void store.set(k, v) } });
    const hdr = { "idempotency-key": "idem-1" };
    const first = await call({ target: { channel: "telegram", to: "1", message: "x" } }, "{}", d, hdr);
    expect(first.status).toBe(200);
    const second = await call({ target: { channel: "telegram", to: "1", message: "x" } }, "{}", d, hdr);
    expect(second).toMatchObject({ status: 200, body: { ok: true, deduped: true } });
    expect(d.dispatchNotify).toHaveBeenCalledOnce();
  });

  it("agent_turn: resolves the session key and dispatches, returning the runId", async () => {
    const d = deps();
    const r = await call(
      { kind: "agent_turn", target: { message: "summarise this", deliver: false } },
      JSON.stringify({ x: 1 }),
      d,
    );
    expect(r).toMatchObject({ status: 200, body: { ok: true, runId: "run_123" }, fire: { ok: true } });
    expect(d.dispatchAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "summarise this",
        sessionKey: "agent:main:main",
        externalContentSource: "webhook",
      }),
    );
  });
});
