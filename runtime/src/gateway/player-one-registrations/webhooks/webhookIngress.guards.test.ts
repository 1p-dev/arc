import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import type { SubscriptionRow } from "../../../flowdown/ingress/subscriptions.js";
import type { WebhookRow } from "../../../flowdown/ingress/webhook-registry.js";
import type { FlowTriggerSubscription } from "../../../flowdown/store/trigger-registry.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { createWebhookIngressGuardController } from "./webhook-ingress-guards.js";
import {
  handleWebhookIngress,
  resetWebhookIngressGuardsForTests,
  type WebhookIngressDependencies,
} from "./webhookIngress.js";

function makeReq(opts: {
  url: string;
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  remoteAddress?: string;
  deferEnd?: boolean;
}): { req: IncomingMessage; finish: () => void } {
  const emitter = new EventEmitter() as EventEmitter & {
    method: string;
    url: string;
    headers: Record<string, string>;
    socket: { remoteAddress: string };
    destroy: () => void;
  };
  emitter.method = opts.method ?? "POST";
  emitter.url = opts.url;
  emitter.headers = { "content-type": "application/json", ...opts.headers };
  emitter.socket = { remoteAddress: opts.remoteAddress ?? "203.0.113.10" };
  emitter.destroy = () => {};

  const finish = () => {
    if (opts.body !== undefined && opts.body.length > 0) {
      emitter.emit("data", Buffer.from(opts.body, "utf8"));
    }
    emitter.emit("end");
  };

  if (!opts.deferEnd) {
    queueMicrotask(finish);
  }
  return { req: emitter as unknown as IncomingMessage, finish };
}

function makeRes() {
  const headers = new Map<string, string>();
  let body = "";
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string | number) {
      headers.set(name.toLowerCase(), String(value));
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    end(chunk?: string) {
      if (chunk) {
        body += chunk;
      }
    },
  } as unknown as ServerResponse;
  return {
    res,
    headers,
    json: () => JSON.parse(body) as Record<string, unknown>,
    text: () => body,
  };
}

function makeApi(cfg: Partial<PlayerOneConfig> = {}): PlayerOnePluginApi {
  return {
    config: cfg as PlayerOneConfig,
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  } as unknown as PlayerOnePluginApi;
}

function makeConsumerRow(name: string, filterExtra: Record<string, unknown> = {}): SubscriptionRow {
  return {
    id: `sub_${name}`,
    eventType: "webhook.fired",
    filter: { name, ...filterExtra },
    consumer: { kind: "callback", id: `cb_${name}` },
    ownerTag: `owner:${name}`,
    enabled: 1,
    createdAt: 1,
    lastFiredAt: null,
    fireCount: 0,
  };
}

function makeOneShotRow(name: string): WebhookRow {
  return {
    name,
    runId: "run-1",
    correlationId: "corr-1",
    oneShot: 0,
    signingSecret: null,
    contentTypes: [],
    maxBytes: 65_536,
    ipAllowlist: null,
    expiresAt: Date.now() + 60_000,
    createdAt: Date.now(),
    revokedAt: null,
    revokedReason: null,
    lastFiredAt: null,
    fireCount: 0,
  };
}

function makeFlowTrigger(name: string): FlowTriggerSubscription {
  return {
    id: `trig_${name}`,
    subscriptionId: `trig_${name}`,
    workspaceId: "ws-1",
    flowName: "demo-flow",
    flowPath: "/ws/flows/demo/FLOW.md",
    type: "event",
    state: "active",
    declaration: {
      type: "event",
      eventType: "webhook.fired",
      name,
      filter: { name },
    },
    registeredAt: 1,
    fireCount: 0,
  };
}

describe("webhook ingress rate limit, in-flight cap, and consumer replay protection", () => {
  beforeEach(() => {
    resetWebhookIngressGuardsForTests();
  });

  it("enforces configurable per-IP and per-endpoint rate limits across all branches", async () => {
    const guards = createWebhookIngressGuardController();
    let now = 1_000_000;
    const api = makeApi({
      hooks: {
        ingressRateLimit: { maxRequests: 2, windowMs: 60_000, maxInFlightPerEndpoint: 8, maxInFlightGlobal: 32 },
      },
    });
    const publishOneShotEvent = vi.fn();
    const deps: WebhookIngressDependencies = {
      now: () => now,
      guards,
      env: {},
      lookupWebhook: (name) => (name === "oneshot" ? makeOneShotRow("oneshot") : null),
      revokeOneShot: vi.fn(),
      recordOneShotDelivery: vi.fn(),
      publishOneShotEvent,
      triggerDeps: { getSubscriptions: async () => [] },
      listConsumerSubscriptions: () => [],
    };

    for (let i = 0; i < 2; i++) {
      const { req } = makeReq({ url: "/webhooks/oneshot", body: JSON.stringify({ n: i }) });
      const r = makeRes();
      await handleWebhookIngress(api, req, r.res, deps);
      expect(r.res.statusCode).toBe(200);
    }

    // Third request from the same IP within the window is rate-limited before dispatch.
    const { req: blockedReq } = makeReq({ url: "/webhooks/oneshot", body: "{}" });
    const blockedRes = makeRes();
    await handleWebhookIngress(api, blockedReq, blockedRes.res, deps);
    expect(blockedRes.res.statusCode).toBe(429);
    expect(blockedRes.json()).toMatchObject({ ok: false, error: "rate_limited", scope: "ip" });
    expect(blockedRes.headers.get("retry-after")).toBe("60");
    expect(publishOneShotEvent).toHaveBeenCalledTimes(2);

    // Different IP hitting the same endpoint is still bounded by the per-endpoint cap.
    const { req: diffIpReq } = makeReq({
      url: "/webhooks/oneshot",
      body: "{}",
      remoteAddress: "198.51.100.7",
    });
    const diffIpRes = makeRes();
    await handleWebhookIngress(api, diffIpReq, diffIpRes.res, deps);
    expect(diffIpRes.res.statusCode).toBe(429);
    expect(diffIpRes.json()).toMatchObject({ ok: false, error: "rate_limited", scope: "endpoint" });

    // Spoofed X-Forwarded-For from an untrusted peer cannot bypass the per-IP bucket.
    const { req: spoofReq } = makeReq({
      url: "/webhooks/other-name",
      body: "{}",
      remoteAddress: "203.0.113.10",
      headers: { "x-forwarded-for": "192.0.2.99" },
    });
    const spoofRes = makeRes();
    await handleWebhookIngress(api, spoofReq, spoofRes.res, deps);
    expect(spoofRes.res.statusCode).toBe(429);
    expect(spoofRes.json()).toMatchObject({ ok: false, error: "rate_limited", scope: "ip" });

    // After the window elapses, requests succeed again.
    now += 60_001;
    const { req: nextReq } = makeReq({ url: "/webhooks/oneshot", body: "{}" });
    const nextRes = makeRes();
    await handleWebhookIngress(api, nextReq, nextRes.res, deps);
    expect(nextRes.res.statusCode).toBe(200);
  });

  it("lets the owner override rate limits via environment variables", async () => {
    const guards = createWebhookIngressGuardController();
    const api = makeApi();
    const deps: WebhookIngressDependencies = {
      now: () => 5_000,
      guards,
      env: { PLAYER_ONE_WEBHOOK_RATE_LIMIT_MAX_REQUESTS: "1", PLAYER_ONE_WEBHOOK_RATE_LIMIT_WINDOW_MS: "10000" },
      lookupWebhook: () => null,
      triggerDeps: { getSubscriptions: async () => [] },
      listConsumerSubscriptions: () => [],
    };

    const first = makeRes();
    await handleWebhookIngress(api, makeReq({ url: "/webhooks/missing" }).req, first.res, deps);
    expect(first.res.statusCode).toBe(404);

    const second = makeRes();
    await handleWebhookIngress(api, makeReq({ url: "/webhooks/missing" }).req, second.res, deps);
    expect(second.res.statusCode).toBe(429);
    expect(second.headers.get("retry-after")).toBe("10");
  });

  it("caps concurrent in-flight requests per endpoint and globally across trigger and consumer branches", async () => {
    const guards = createWebhookIngressGuardController();
    const api = makeApi({
      hooks: {
        ingressRateLimit: { maxRequests: 100, windowMs: 60_000, maxInFlightPerEndpoint: 1, maxInFlightGlobal: 2 },
      },
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const fireTrigger = vi.fn(async () => {
      await firstGate;
      return { ok: true, runId: "run-1" };
    });

    const deps: WebhookIngressDependencies = {
      guards,
      env: {},
      lookupWebhook: () => null,
      triggerDeps: {
        getSubscriptions: async () => [makeFlowTrigger("github-push")],
        verifyHmac: async () => ({ ok: true }),
        fireTrigger,
      },
      listConsumerSubscriptions: () => [makeConsumerRow("other-hook")],
      dispatchConsumer: vi.fn(async () => ({ ok: true })),
      recordConsumerFire: vi.fn(),
    };

    const first = makeReq({ url: "/webhooks/github-push", body: '{"a":1}' });
    const firstRes = makeRes();
    const firstPromise = handleWebhookIngress(api, first.req, firstRes.res, deps);

    // Wait until the first request enters fireTrigger.
    await vi.waitFor(() => expect(fireTrigger).toHaveBeenCalledTimes(1));

    // Second concurrent request to the same endpoint hits the per-endpoint cap.
    const second = makeReq({ url: "/webhooks/github-push", body: '{"a":2}', remoteAddress: "198.51.100.2" });
    const secondRes = makeRes();
    await handleWebhookIngress(api, second.req, secondRes.res, deps);
    expect(secondRes.res.statusCode).toBe(429);
    expect(secondRes.json()).toMatchObject({ ok: false, error: "too_many_in_flight", scope: "endpoint" });

    // A different endpoint while global cap is 2 is allowed, then a third concurrent request hits global cap.
    const third = makeReq({
      url: "/webhooks/other-hook",
      body: '{"b":1}',
      remoteAddress: "198.51.100.3",
      deferEnd: true,
    });
    const thirdRes = makeRes();
    const thirdPromise = handleWebhookIngress(api, third.req, thirdRes.res, deps);

    const fourth = makeReq({ url: "/webhooks/third-hook", body: "{}", remoteAddress: "198.51.100.4" });
    const fourthRes = makeRes();
    await handleWebhookIngress(api, fourth.req, fourthRes.res, deps);
    expect(fourthRes.res.statusCode).toBe(429);
    expect(fourthRes.json()).toMatchObject({ ok: false, error: "too_many_in_flight", scope: "global" });

    // Complete in-flight requests and verify slots are released.
    releaseFirst();
    third.finish();
    await Promise.all([firstPromise, thirdPromise]);
    expect(firstRes.res.statusCode).toBe(200);
    expect(thirdRes.res.statusCode).toBe(200);

    const after = makeReq({ url: "/webhooks/github-push", body: '{"a":3}' });
    const afterRes = makeRes();
    await handleWebhookIngress(api, after.req, afterRes.res, deps);
    expect(afterRes.res.statusCode).toBe(200);
  });

  it("blocks replays on the consumer branch while preserving distinct events and unsigned reply pokes", async () => {
    const guards = createWebhookIngressGuardController();
    let now = 10_000;
    const api = makeApi();
    const dispatchConsumer = vi.fn(async () => ({ ok: true }));
    const recordConsumerFire = vi.fn();
    const deps: WebhookIngressDependencies = {
      now: () => now,
      guards,
      env: {},
      lookupWebhook: () => null,
      triggerDeps: { getSubscriptions: async () => [] },
      listConsumerSubscriptions: () => [makeConsumerRow("line_1"), makeConsumerRow("a2a_poke")],
      dispatchConsumer,
      recordConsumerFire,
    };

    // 1. Captured signed/authenticated consumer webhook replay is deduplicated.
    const signedBody = JSON.stringify({ message: { type: "end-of-call-report", call: { id: "c1" } } });
    const signedHeaders = { "x-vapi-secret": "line-secret-value" }; // secret-scan-ok: test fixture

    const firstSigned = makeRes();
    await handleWebhookIngress(
      api,
      makeReq({ url: "/webhooks/line_1", body: signedBody, headers: signedHeaders }).req,
      firstSigned.res,
      deps,
    );
    expect(firstSigned.res.statusCode).toBe(200);
    expect(firstSigned.json()).toMatchObject({ ok: true, fired: 1, kind: "consumer" });

    const replayedSigned = makeRes();
    await handleWebhookIngress(
      api,
      makeReq({ url: "/webhooks/line_1", body: signedBody, headers: signedHeaders }).req,
      replayedSigned.res,
      deps,
    );
    expect(replayedSigned.res.statusCode).toBe(200);
    expect(replayedSigned.json()).toMatchObject({ ok: true, deduped: true, kind: "consumer" });
    expect(dispatchConsumer).toHaveBeenCalledTimes(1);

    // 2. A distinct signed event on the same line fires normally.
    const nextEventBody = JSON.stringify({ message: { type: "status-update", call: { id: "c1" }, status: "ended" } });
    const distinctSigned = makeRes();
    await handleWebhookIngress(
      api,
      makeReq({ url: "/webhooks/line_1", body: nextEventBody, headers: signedHeaders }).req,
      distinctSigned.res,
      deps,
    );
    expect(distinctSigned.res.statusCode).toBe(200);
    expect(distinctSigned.json()).toMatchObject({ ok: true, fired: 1, kind: "consumer" });
    expect(dispatchConsumer).toHaveBeenCalledTimes(2);

    // 3. Explicit Idempotency-Key header deduplicates even across different bodies.
    const idem1 = makeRes();
    await handleWebhookIngress(
      api,
      makeReq({ url: "/webhooks/line_1", body: '{"step":1}', headers: { "idempotency-key": "evt-42" } }).req,
      idem1.res,
      deps,
    );
    const idem2 = makeRes();
    await handleWebhookIngress(
      api,
      makeReq({ url: "/webhooks/line_1", body: '{"step":1}', headers: { "idempotency-key": "evt-42" } }).req,
      idem2.res,
      deps,
    );
    expect(idem1.json()).toMatchObject({ ok: true, fired: 1 });
    expect(idem2.json()).toMatchObject({ ok: true, deduped: true });
    expect(dispatchConsumer).toHaveBeenCalledTimes(3);

    // 4. Unsigned contentless A2A reply pokes (`{}`) are not blocked on repeat deliveries.
    const poke1 = makeRes();
    await handleWebhookIngress(api, makeReq({ url: "/webhooks/a2a_poke", body: "{}" }).req, poke1.res, deps);
    const poke2 = makeRes();
    await handleWebhookIngress(api, makeReq({ url: "/webhooks/a2a_poke", body: "{}" }).req, poke2.res, deps);
    expect(poke1.json()).toMatchObject({ ok: true, fired: 1, kind: "consumer" });
    expect(poke2.json()).toMatchObject({ ok: true, fired: 1, kind: "consumer" });
    expect(dispatchConsumer).toHaveBeenCalledTimes(5);
  });
});
