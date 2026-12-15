import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import { registerSubscriptionCallback } from "../../../flowdown/ingress/subscription-consumers.js";
import { registerSubscription } from "../../../flowdown/ingress/subscriptions.js";
import type { FlowTriggerSubscription } from "../../../flowdown/store/trigger-registry.js";
import { setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import * as webhookIngress from "./webhookIngress.js";

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean> | boolean;

function mountIngressHandler(cfg: Partial<PlayerOneConfig> = {}): RouteHandler {
  let captured: RouteHandler | undefined;
  const api = {
    config: cfg as PlayerOneConfig,
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    registerHttpRoute(opts: { handler: RouteHandler }) {
      captured = opts.handler;
    },
  } as unknown as PlayerOnePluginApi;
  webhookIngress.registerWebhookIngressRoute(api);
  if (!captured) {
    throw new Error("registerWebhookIngressRoute did not register a route handler");
  }
  return captured;
}

function makeReq(opts: {
  url: string;
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  remoteAddress?: string;
  deferEnd?: boolean;
}): { req: IncomingMessage; finish: () => void } {
  const stream = new PassThrough() as PassThrough & {
    method: string;
    url: string;
    headers: Record<string, string>;
    socket: { remoteAddress: string };
  };
  stream.method = opts.method ?? "POST";
  stream.url = opts.url;
  stream.headers = { "content-type": "application/json", ...opts.headers };
  stream.socket = { remoteAddress: opts.remoteAddress ?? "203.0.113.10" };

  const finish = () => {
    if (opts.body !== undefined && opts.body.length > 0) {
      stream.write(Buffer.from(opts.body, "utf8"));
    }
    stream.end();
  };

  if (!opts.deferEnd) {
    finish();
  }
  return { req: stream as unknown as IncomingMessage, finish };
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
  };
}

describe("webhook ingress rate limit, in-flight cap, and consumer replay protection", () => {
  const cleanups: Array<() => void> = [];
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "PLAYER_ONE_WEBHOOK_RATE_LIMIT_MAX_REQUESTS",
    "PLAYER_ONE_WEBHOOK_RATE_LIMIT_WINDOW_MS",
    "PLAYER_ONE_WEBHOOK_MAX_IN_FLIGHT_PER_IP",
    "PLAYER_ONE_WEBHOOK_MAX_IN_FLIGHT_PER_ENDPOINT",
    "PLAYER_ONE_WEBHOOK_MAX_IN_FLIGHT_GLOBAL",
    "PLAYER_ONE_WEBHOOK_BODY_READ_TIMEOUT_MS",
  ];

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    setOrchestrationDbPathForTests(":memory:");
    const reset = (webhookIngress as { resetWebhookIngressGuardsForTests?: () => void })
      .resetWebhookIngressGuardsForTests;
    reset?.();
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    setOrchestrationDbPathForTests(null);
  });

  it("enforces configurable per-IP and per-endpoint rate limits and resists X-Forwarded-For spoofing", async () => {
    const cb = vi.fn();
    cleanups.push(registerSubscriptionCallback("cb_rate_test", cb));
    registerSubscription({
      eventType: "webhook.fired",
      filter: { name: "rate-hook" },
      consumer: { kind: "callback", id: "cb_rate_test" },
      ownerTag: "test:rate",
    });

    const handler = mountIngressHandler({
      hooks: {
        ingressRateLimit: { maxRequests: 2, windowMs: 60_000, maxInFlightPerEndpoint: 8, maxInFlightGlobal: 32 },
      },
    });

    for (let i = 0; i < 2; i++) {
      const r = makeRes();
      await handler(makeReq({ url: "/webhooks/rate-hook", body: "{}" }).req, r.res);
      expect(r.res.statusCode).toBe(200);
    }

    // Third request from the same IP is rate-limited.
    const blocked = makeRes();
    await handler(makeReq({ url: "/webhooks/rate-hook", body: "{}" }).req, blocked.res);
    expect(blocked.res.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ ok: false, error: "rate_limited", scope: "ip" });
    expect(blocked.headers.get("retry-after")).toBe("60");
    expect(cb).toHaveBeenCalledTimes(2);

    // A different IP hitting the same endpoint hits the per-endpoint cap.
    const otherIp = makeRes();
    await handler(makeReq({ url: "/webhooks/rate-hook", body: "{}", remoteAddress: "198.51.100.7" }).req, otherIp.res);
    expect(otherIp.res.statusCode).toBe(429);
    expect(otherIp.json()).toMatchObject({ ok: false, error: "rate_limited", scope: "endpoint" });

    // Spoofing X-Forwarded-For from an untrusted peer cannot evade the per-IP bucket.
    const spoofed = makeRes();
    await handler(
      makeReq({
        url: "/webhooks/other-missing",
        body: "{}",
        remoteAddress: "203.0.113.10",
        headers: { "x-forwarded-for": "192.0.2.99" },
      }).req,
      spoofed.res,
    );
    expect(spoofed.res.statusCode).toBe(429);
    expect(spoofed.json()).toMatchObject({ ok: false, error: "rate_limited", scope: "ip" });
  });

  it("lets the owner adjust rate limits through environment variables", async () => {
    process.env.PLAYER_ONE_WEBHOOK_RATE_LIMIT_MAX_REQUESTS = "1";
    process.env.PLAYER_ONE_WEBHOOK_RATE_LIMIT_WINDOW_MS = "10000";
    const handler = mountIngressHandler();

    const first = makeRes();
    await handler(makeReq({ url: "/webhooks/unknown-hook", body: "{}" }).req, first.res);
    expect(first.res.statusCode).toBe(404);

    const second = makeRes();
    await handler(makeReq({ url: "/webhooks/unknown-hook", body: "{}" }).req, second.res);
    expect(second.res.statusCode).toBe(429);
    expect(second.headers.get("retry-after")).toBe("10");
  });

  it("caps concurrent in-flight requests per endpoint and globally and releases slots on completion", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const slowCb = vi.fn(async () => {
      await firstGate;
    });
    cleanups.push(registerSubscriptionCallback("cb_slow_a", slowCb));
    cleanups.push(registerSubscriptionCallback("cb_slow_b", vi.fn()));
    registerSubscription({
      eventType: "webhook.fired",
      filter: { name: "slow-a" },
      consumer: { kind: "callback", id: "cb_slow_a" },
      ownerTag: "test:slow-a",
    });
    registerSubscription({
      eventType: "webhook.fired",
      filter: { name: "slow-b" },
      consumer: { kind: "callback", id: "cb_slow_b" },
      ownerTag: "test:slow-b",
    });

    const handler = mountIngressHandler({
      hooks: {
        ingressRateLimit: { maxRequests: 100, windowMs: 60_000, maxInFlightPerEndpoint: 1, maxInFlightGlobal: 2 },
      },
    });

    const firstRes = makeRes();
    const firstPromise = handler(makeReq({ url: "/webhooks/slow-a", body: '{"n":1}' }).req, firstRes.res);
    await vi.waitFor(() => expect(slowCb).toHaveBeenCalledTimes(1));

    // Concurrent request to the same endpoint hits the per-endpoint cap.
    const sameEndpointRes = makeRes();
    await handler(
      makeReq({ url: "/webhooks/slow-a", body: '{"n":2}', remoteAddress: "198.51.100.2" }).req,
      sameEndpointRes.res,
    );
    expect(sameEndpointRes.res.statusCode).toBe(429);
    expect(sameEndpointRes.json()).toMatchObject({ ok: false, error: "too_many_in_flight", scope: "endpoint" });

    // A second endpoint fills the global cap of 2; a third concurrent request hits global cap.
    const secondEndpoint = makeReq({
      url: "/webhooks/slow-b",
      body: '{"n":3}',
      remoteAddress: "198.51.100.3",
      deferEnd: true,
    });
    const secondEndpointRes = makeRes();
    const secondPromise = handler(secondEndpoint.req, secondEndpointRes.res);

    const thirdRes = makeRes();
    await handler(makeReq({ url: "/webhooks/slow-c", body: "{}", remoteAddress: "198.51.100.4" }).req, thirdRes.res);
    expect(thirdRes.res.statusCode).toBe(429);
    expect(thirdRes.json()).toMatchObject({ ok: false, error: "too_many_in_flight", scope: "global" });

    releaseFirst();
    secondEndpoint.finish();
    await Promise.all([firstPromise, secondPromise]);
    expect(firstRes.res.statusCode).toBe(200);
    expect(secondEndpointRes.res.statusCode).toBe(200);

    // Slots are released after completion.
    const afterRes = makeRes();
    await handler(makeReq({ url: "/webhooks/slow-b", body: '{"n":4}' }).req, afterRes.res);
    expect(afterRes.res.statusCode).toBe(200);
  });

  it("blocks replays on the consumer branch while preserving distinct events and unsigned reply pokes", async () => {
    const lineCb = vi.fn();
    const pokeCb = vi.fn();
    cleanups.push(registerSubscriptionCallback("cb_line_1", lineCb));
    cleanups.push(registerSubscriptionCallback("cb_a2a_poke", pokeCb));
    registerSubscription({
      eventType: "webhook.fired",
      filter: { name: "line_1" },
      consumer: { kind: "callback", id: "cb_line_1" },
      ownerTag: "phone-line:line_1",
    });
    registerSubscription({
      eventType: "webhook.fired",
      filter: { name: "a2a_poke" },
      consumer: { kind: "callback", id: "cb_a2a_poke" },
      ownerTag: "a2a-reply:ctx-1",
    });

    const handler = mountIngressHandler();

    // 1. Captured signed/authenticated consumer POST replay is deduplicated.
    const signedBody = JSON.stringify({ message: { type: "end-of-call-report", call: { id: "c1" } } });
    const signedHeaders = { "x-vapi-secret": "line-secret-value" }; // secret-scan-ok: test fixture

    const firstSigned = makeRes();
    await handler(makeReq({ url: "/webhooks/line_1", body: signedBody, headers: signedHeaders }).req, firstSigned.res);
    expect(firstSigned.res.statusCode).toBe(200);
    expect(firstSigned.json()).toMatchObject({ ok: true, fired: 1, kind: "consumer" });

    const replayedSigned = makeRes();
    await handler(
      makeReq({ url: "/webhooks/line_1", body: signedBody, headers: signedHeaders }).req,
      replayedSigned.res,
    );
    expect(replayedSigned.res.statusCode).toBe(200);
    expect(replayedSigned.json()).toMatchObject({ ok: true, deduped: true, kind: "consumer" });
    expect(lineCb).toHaveBeenCalledTimes(1);

    // 2. Distinct signed event on the same line fires normally.
    const nextEventBody = JSON.stringify({ message: { type: "status-update", call: { id: "c1" }, status: "ended" } });
    const distinctSigned = makeRes();
    await handler(
      makeReq({ url: "/webhooks/line_1", body: nextEventBody, headers: signedHeaders }).req,
      distinctSigned.res,
    );
    expect(distinctSigned.res.statusCode).toBe(200);
    expect(distinctSigned.json()).toMatchObject({ ok: true, fired: 1, kind: "consumer" });
    expect(lineCb).toHaveBeenCalledTimes(2);

    // 3. Explicit Idempotency-Key deduplicates repeat deliveries.
    const idem1 = makeRes();
    await handler(
      makeReq({ url: "/webhooks/line_1", body: '{"step":1}', headers: { "idempotency-key": "evt-42" } }).req,
      idem1.res,
    );
    const idem2 = makeRes();
    await handler(
      makeReq({ url: "/webhooks/line_1", body: '{"step":1}', headers: { "idempotency-key": "evt-42" } }).req,
      idem2.res,
    );
    expect(idem1.json()).toMatchObject({ ok: true, fired: 1 });
    expect(idem2.json()).toMatchObject({ ok: true, deduped: true });
    expect(lineCb).toHaveBeenCalledTimes(3);

    // 4. Unsigned contentless A2A reply pokes (`{}`) are not blocked on repeat deliveries.
    const poke1 = makeRes();
    await handler(makeReq({ url: "/webhooks/a2a_poke", body: "{}" }).req, poke1.res);
    const poke2 = makeRes();
    await handler(makeReq({ url: "/webhooks/a2a_poke", body: "{}" }).req, poke2.res);
    expect(poke1.json()).toMatchObject({ ok: true, fired: 1, kind: "consumer" });
    expect(poke2.json()).toMatchObject({ ok: true, fired: 1, kind: "consumer" });
    expect(pokeCb).toHaveBeenCalledTimes(2);
  });

  it("does not let unsigned floods lock out HMAC-verified deliveries on the same endpoint", async () => {
    const signingSecret = Buffer.from("signed-flow-secret"); // secret-scan-ok: test fixture
    const fireTrigger = vi.fn(async () => ({ ok: true as const, runId: "run-signed-1" }));
    const signedSub: FlowTriggerSubscription = {
      id: "sub_signed_flow",
      subscriptionId: "sub_signed_flow",
      workspaceId: "ws-1",
      flowName: "signed-hook-flow",
      flowPath: "/ws/flows/signed-hook-flow/FLOW.md",
      type: "event",
      state: "active",
      declaration: {
        type: "event",
        eventType: "webhook.fired",
        name: "signed-hook",
        filter: { name: "signed-hook" },
        signingSecretRef: { source: "vault", provider: "player-one", id: "item-signed-1" },
        signingHeader: "x-hub-signature-256",
        signingAlgorithm: "sha256",
      },
      registeredAt: 1,
      fireCount: 0,
      nextFireAt: null,
    };

    const api = {
      config: {
        hooks: {
          ingressRateLimit: { maxRequests: 2, windowMs: 60_000 },
        },
      } as PlayerOneConfig,
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    } as unknown as PlayerOnePluginApi;

    const deps: webhookIngress.WebhookIngressDependencies = {
      triggerDeps: {
        getSubscriptions: async () => [signedSub],
        fireTrigger,
        verifyHmac: (sub, body, headers) =>
          webhookIngress.verifyHmacIfConfigured(sub, body, headers, async () => Buffer.from(signingSecret)),
      },
    };

    // Flood the endpoint with unsigned requests from distinct IPs until the endpoint bucket saturates.
    for (let i = 1; i <= 2; i++) {
      const r = makeRes();
      await webhookIngress.handleWebhookIngress(
        api,
        makeReq({ url: "/webhooks/signed-hook", body: '{"bad":true}', remoteAddress: `198.51.100.${i}` }).req,
        r.res,
        deps,
      );
      expect(r.res.statusCode).toBe(401);
    }

    const saturatedUnsigned = makeRes();
    await webhookIngress.handleWebhookIngress(
      api,
      makeReq({ url: "/webhooks/signed-hook", body: '{"bad":true}', remoteAddress: "198.51.100.3" }).req,
      saturatedUnsigned.res,
      deps,
    );
    expect(saturatedUnsigned.res.statusCode).toBe(429);
    expect(saturatedUnsigned.json()).toMatchObject({ ok: false, error: "rate_limited", scope: "endpoint" });

    // A legitimately signed delivery still succeeds despite the saturated unverified endpoint bucket.
    const goodBody = '{"event":"push","ref":"refs/heads/main"}';
    const sig = `sha256=${createHmac("sha256", signingSecret).update(goodBody).digest("hex")}`;
    const signedRes = makeRes();
    await webhookIngress.handleWebhookIngress(
      api,
      makeReq({
        url: "/webhooks/signed-hook",
        body: goodBody,
        headers: { "x-hub-signature-256": sig },
        remoteAddress: "198.51.100.50",
      }).req,
      signedRes.res,
      deps,
    );
    expect(signedRes.res.statusCode).toBe(200);
    expect(signedRes.json()).toMatchObject({ ok: true, name: "signed-hook", fired: 1 });
    expect(fireTrigger).toHaveBeenCalledTimes(1);
  });

  it("caps per-IP in-flight slow bodies so one IP cannot exhaust global slots and times out within pre-auth limit", async () => {
    vi.useFakeTimers();
    try {
      const cb = vi.fn();
      cleanups.push(registerSubscriptionCallback("cb_slow_body", cb));
      for (const name of ["ip-cap-1", "ip-cap-2", "ip-cap-3", "ip-cap-4", "ip-cap-5"]) {
        registerSubscription({
          eventType: "webhook.fired",
          filter: { name },
          consumer: { kind: "callback", id: "cb_slow_body" },
          ownerTag: `test:${name}`,
        });
      }

      const handler = mountIngressHandler({
        hooks: {
          ingressRateLimit: {
            maxRequests: 100,
            windowMs: 60_000,
            maxInFlightPerEndpoint: 8,
            maxInFlightGlobal: 10,
          },
        },
      });

      // Default per-IP in-flight cap is 4; opening 4 stalled bodies from one IP fills only its IP cap.
      const stalledReqs: Array<{ finish: () => void }> = [];
      const stalledResList: ReturnType<typeof makeRes>[] = [];
      const stalledPromises: Array<Promise<boolean> | boolean> = [];
      for (let i = 1; i <= 4; i++) {
        const reqObj = makeReq({
          url: `/webhooks/ip-cap-${i}`,
          body: '{"slow":true}',
          remoteAddress: "203.0.113.77",
          deferEnd: true,
        });
        const r = makeRes();
        stalledReqs.push(reqObj);
        stalledResList.push(r);
        stalledPromises.push(handler(reqObj.req, r.res));
      }

      // 5th concurrent request from the same IP is rejected at the per-IP cap.
      const fifthSameIp = makeRes();
      await handler(
        makeReq({ url: "/webhooks/ip-cap-5", body: "{}", remoteAddress: "203.0.113.77" }).req,
        fifthSameIp.res,
      );
      expect(fifthSameIp.res.statusCode).toBe(429);
      expect(fifthSameIp.json()).toMatchObject({ ok: false, error: "too_many_in_flight", scope: "ip" });

      // A different IP is unaffected and succeeds because global slots are still available.
      const otherIp = makeRes();
      await handler(
        makeReq({ url: "/webhooks/ip-cap-5", body: '{"ok":true}', remoteAddress: "198.51.100.88" }).req,
        otherIp.res,
      );
      expect(otherIp.res.statusCode).toBe(200);
      expect(cb).toHaveBeenCalledTimes(1);

      // Advancing past the 5 s pre-auth body timeout aborts stalled bodies and releases their slots.
      await vi.advanceTimersByTimeAsync(5_001);
      await Promise.all(stalledPromises);
      for (const r of stalledResList) {
        expect(r.res.statusCode).toBe(408);
        expect(r.json()).toMatchObject({ ok: false, error: "body_read_timeout" });
      }

      // Same IP can now send a normal request once its stalled slots were released.
      const recovered = makeRes();
      await handler(
        makeReq({ url: "/webhooks/ip-cap-1", body: '{"recovered":true}', remoteAddress: "203.0.113.77" }).req,
        recovered.res,
      );
      expect(recovered.res.statusCode).toBe(200);
      expect(cb).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates signed replays despite fresh unsigned request-id headers, dedupes concurrent duplicates, and honours replayProtection:false", async () => {
    let releaseDispatch!: () => void;
    const dispatchGate = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    const slowSignedCb = vi.fn(async () => {
      await dispatchGate;
    });
    const noReplayCb = vi.fn();
    let shouldFail = true;
    const flakyCb = vi.fn(async () => {
      if (shouldFail) {
        throw new Error("transient failure");
      }
    });

    cleanups.push(registerSubscriptionCallback("cb_signed_concurrent", slowSignedCb));
    cleanups.push(registerSubscriptionCallback("cb_no_replay", noReplayCb));
    cleanups.push(registerSubscriptionCallback("cb_flaky_replay", flakyCb));

    registerSubscription({
      eventType: "webhook.fired",
      filter: { name: "signed_conc" },
      consumer: { kind: "callback", id: "cb_signed_concurrent" },
      ownerTag: "test:signed-conc",
    });
    registerSubscription({
      eventType: "webhook.fired",
      filter: { name: "no_replay_hook", replayProtection: false },
      consumer: { kind: "callback", id: "cb_no_replay" },
      ownerTag: "test:no-replay",
    });
    registerSubscription({
      eventType: "webhook.fired",
      filter: { name: "flaky_hook" },
      consumer: { kind: "callback", id: "cb_flaky_replay" },
      ownerTag: "test:flaky",
    });

    const handler = mountIngressHandler();
    const signedBody = JSON.stringify({ event: "call.ended", callId: "call-77" });
    const secretHeader = { "x-vapi-secret": "consumer-secret-token" }; // secret-scan-ok: test fixture

    // 1. Two concurrent identical signed deliveries produce exactly one consumer invocation.
    const conc1 = makeRes();
    const conc2 = makeRes();
    const p1 = handler(
      makeReq({ url: "/webhooks/signed_conc", body: signedBody, headers: secretHeader }).req,
      conc1.res,
    );
    await vi.waitFor(() => expect(slowSignedCb).toHaveBeenCalledTimes(1));
    const p2 = handler(
      makeReq({ url: "/webhooks/signed_conc", body: signedBody, headers: secretHeader }).req,
      conc2.res,
    );
    await p2;
    expect(conc2.res.statusCode).toBe(200);
    expect(conc2.json()).toMatchObject({ ok: true, deduped: true, kind: "consumer" });

    releaseDispatch();
    await p1;
    expect(conc1.res.statusCode).toBe(200);
    expect(conc1.json()).toMatchObject({ ok: true, fired: 1, kind: "consumer" });
    expect(slowSignedCb).toHaveBeenCalledTimes(1);

    // 2. Replaying the same signed body with a fresh unsigned x-request-id or idempotency-key is still deduped.
    const replayWithReqId = makeRes();
    await handler(
      makeReq({
        url: "/webhooks/signed_conc",
        body: signedBody,
        headers: { ...secretHeader, "x-request-id": "fresh-unsigned-req-1" },
      }).req,
      replayWithReqId.res,
    );
    expect(replayWithReqId.res.statusCode).toBe(200);
    expect(replayWithReqId.json()).toMatchObject({ ok: true, deduped: true, kind: "consumer" });

    const replayWithIdemKey = makeRes();
    await handler(
      makeReq({
        url: "/webhooks/signed_conc",
        body: signedBody,
        headers: { ...secretHeader, "idempotency-key": "fresh-unsigned-idem-2" },
      }).req,
      replayWithIdemKey.res,
    );
    expect(replayWithIdemKey.res.statusCode).toBe(200);
    expect(replayWithIdemKey.json()).toMatchObject({ ok: true, deduped: true, kind: "consumer" });
    expect(slowSignedCb).toHaveBeenCalledTimes(1);

    // 3. When every dispatch fails, the replay reservation is released so a retry can succeed.
    const failRes = makeRes();
    await handler(
      makeReq({ url: "/webhooks/flaky_hook", body: '{"attempt":1}', headers: secretHeader }).req,
      failRes.res,
    );
    expect(failRes.res.statusCode).toBe(500);

    shouldFail = false;
    const retryRes = makeRes();
    await handler(
      makeReq({ url: "/webhooks/flaky_hook", body: '{"attempt":1}', headers: secretHeader }).req,
      retryRes.res,
    );
    expect(retryRes.res.statusCode).toBe(200);
    expect(retryRes.json()).toMatchObject({ ok: true, fired: 1, kind: "consumer" });
    expect(flakyCb).toHaveBeenCalledTimes(2);

    // 4. replayProtection: false disables deduplication for identical signed deliveries.
    const nr1 = makeRes();
    const nr2 = makeRes();
    await handler(makeReq({ url: "/webhooks/no_replay_hook", body: signedBody, headers: secretHeader }).req, nr1.res);
    await handler(makeReq({ url: "/webhooks/no_replay_hook", body: signedBody, headers: secretHeader }).req, nr2.res);
    expect(nr1.json()).toMatchObject({ ok: true, fired: 1, kind: "consumer" });
    expect(nr2.json()).toMatchObject({ ok: true, fired: 1, kind: "consumer" });
    expect(noReplayCb).toHaveBeenCalledTimes(2);
  });
});
