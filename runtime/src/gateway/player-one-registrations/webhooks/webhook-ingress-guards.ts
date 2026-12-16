// Rate-limit, in-flight concurrency, and consumer replay guards for `/webhooks/` ingress.
// Reuses the shared webhook fixed-window and in-flight limiters (`plugin-sdk/webhook-*`).

import { createHash } from "node:crypto";
import { IDEMPOTENCY_KEY_HEADER, readWireHeader } from "../../../canon/wire-headers.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import { pruneMapToMaxSize } from "../../../infra/map-size.js";
import {
  createFixedWindowRateLimiter,
  WEBHOOK_RATE_LIMIT_DEFAULTS,
  type FixedWindowRateLimiter,
} from "../../../plugin-sdk/webhook-memory-guards.js";
import {
  createWebhookInFlightLimiter,
  WEBHOOK_BODY_READ_DEFAULTS,
  WEBHOOK_IN_FLIGHT_DEFAULTS,
  type WebhookInFlightLimiter,
} from "../../../plugin-sdk/webhook-request-guards.js";
import { DEDUPE_MAX, DEDUPE_TTL_MS } from "../../server-constants.js";

export type WebhookIngressLimits = {
  maxRequests: number;
  windowMs: number;
  maxInFlightPerIp: number;
  maxInFlightPerEndpoint: number;
  maxInFlightGlobal: number;
  bodyReadTimeoutMs: number;
};

export const DEFAULT_WEBHOOK_INGRESS_LIMITS: Readonly<WebhookIngressLimits> = Object.freeze({
  maxRequests: WEBHOOK_RATE_LIMIT_DEFAULTS.maxRequests,
  windowMs: WEBHOOK_RATE_LIMIT_DEFAULTS.windowMs,
  maxInFlightPerIp: 4,
  maxInFlightPerEndpoint: WEBHOOK_IN_FLIGHT_DEFAULTS.maxInFlightPerKey,
  maxInFlightGlobal: 32,
  bodyReadTimeoutMs: WEBHOOK_BODY_READ_DEFAULTS.preAuth.timeoutMs,
});

const MAX_IDEMPOTENCY_KEY_LENGTH = 256;
const EXPLICIT_IDEMPOTENCY_HEADERS = ["idempotency-key", "x-idempotency-key"] as const;

const AUTH_OR_SIGNATURE_HEADERS = new Set([
  "authorization",
  "x-webhook-signature",
  "x-hub-signature",
  "x-hub-signature-256",
  "x-signature",
  "stripe-signature",
  "svix-signature",
  "webhook-signature",
  "x-vapi-secret",
  "x-webhook-timestamp",
  "svix-timestamp",
  "webhook-timestamp",
]);

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        return parsed;
      }
    }
  }
  return undefined;
}

export function resolveWebhookIngressLimits(
  cfg?: PlayerOneConfig,
  env: NodeJS.ProcessEnv = process.env,
): WebhookIngressLimits {
  const configured = cfg?.hooks?.ingressRateLimit;
  return {
    maxRequests:
      parsePositiveInt(env.PLAYER_ONE_WEBHOOK_RATE_LIMIT_MAX_REQUESTS) ??
      parsePositiveInt(configured?.maxRequests) ??
      DEFAULT_WEBHOOK_INGRESS_LIMITS.maxRequests,
    windowMs:
      parsePositiveInt(env.PLAYER_ONE_WEBHOOK_RATE_LIMIT_WINDOW_MS) ??
      parsePositiveInt(configured?.windowMs) ??
      DEFAULT_WEBHOOK_INGRESS_LIMITS.windowMs,
    maxInFlightPerIp:
      parsePositiveInt(env.PLAYER_ONE_WEBHOOK_MAX_IN_FLIGHT_PER_IP) ??
      parsePositiveInt(configured?.maxInFlightPerIp) ??
      DEFAULT_WEBHOOK_INGRESS_LIMITS.maxInFlightPerIp,
    maxInFlightPerEndpoint:
      parsePositiveInt(env.PLAYER_ONE_WEBHOOK_MAX_IN_FLIGHT_PER_ENDPOINT) ??
      parsePositiveInt(configured?.maxInFlightPerEndpoint) ??
      DEFAULT_WEBHOOK_INGRESS_LIMITS.maxInFlightPerEndpoint,
    maxInFlightGlobal:
      parsePositiveInt(env.PLAYER_ONE_WEBHOOK_MAX_IN_FLIGHT_GLOBAL) ??
      parsePositiveInt(configured?.maxInFlightGlobal) ??
      DEFAULT_WEBHOOK_INGRESS_LIMITS.maxInFlightGlobal,
    bodyReadTimeoutMs:
      parsePositiveInt(env.PLAYER_ONE_WEBHOOK_BODY_READ_TIMEOUT_MS) ??
      parsePositiveInt(configured?.bodyReadTimeoutMs) ??
      DEFAULT_WEBHOOK_INGRESS_LIMITS.bodyReadTimeoutMs,
  };
}

function normalizeIdempotencyValue(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return undefined;
  }
  return trimmed;
}

function isAuthOrSignatureHeader(headerName: string): boolean {
  const lower = headerName.toLowerCase();
  return AUTH_OR_SIGNATURE_HEADERS.has(lower) || /(?:signature|secret)/i.test(lower);
}

/**
 * Derive a replay key for a consumer-branch webhook POST, or `undefined` when
 * the request carries neither an auth/signature header nor an explicit
 * idempotency key (so unsigned contentless pokes such as A2A reply pokes
 * remain handled by their own consumer debounce).
 *
 * When any auth/signature header is present, always key on the auth/signature
 * headers plus raw body bytes rather than unsigned delivery/request-id headers,
 * so appending a fresh unsigned header cannot bypass deduplication.
 */
export function resolveConsumerReplayKey(params: {
  name: string;
  headers: Record<string, string>;
  body: Buffer;
  bodyParsed: unknown;
}): string | undefined {
  const { name, headers, body, bodyParsed } = params;
  const lowerHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    lowerHeaders[key.toLowerCase()] = value;
  }

  const authHeaderPairs = Object.entries(lowerHeaders)
    .filter(([key, value]) => value.trim().length > 0 && isAuthOrSignatureHeader(key))
    .toSorted(([a], [b]) => a.localeCompare(b));
  if (authHeaderPairs.length > 0) {
    const hash = createHash("sha256");
    hash.update(`signed:${name}\0`, "utf8");
    for (const [key, value] of authHeaderPairs) {
      hash.update(`${key}:${value}\0`, "utf8");
    }
    hash.update(body);
    return hash.digest("hex");
  }

  for (const headerName of EXPLICIT_IDEMPOTENCY_HEADERS) {
    const id = normalizeIdempotencyValue(lowerHeaders[headerName]);
    if (id) {
      return createHash("sha256").update(`id:${name}\0${headerName}\0${id}`, "utf8").digest("hex");
    }
  }
  const wireId = normalizeIdempotencyValue(readWireHeader((k) => lowerHeaders[k], IDEMPOTENCY_KEY_HEADER));
  if (wireId) {
    return createHash("sha256").update(`id:${name}\0wire\0${wireId}`, "utf8").digest("hex");
  }
  if (bodyParsed && typeof bodyParsed === "object" && !Array.isArray(bodyParsed)) {
    const payloadId = normalizeIdempotencyValue((bodyParsed as Record<string, unknown>).idempotencyKey);
    if (payloadId) {
      return createHash("sha256").update(`id:${name}\0payload\0${payloadId}`, "utf8").digest("hex");
    }
  }

  return undefined;
}

export type WebhookIngressGuardController = {
  checkIpRateLimit: (
    clientIpKey: string,
    limits: WebhookIngressLimits,
    nowMs?: number,
  ) => { ok: true } | { ok: false; retryAfterSec: number; scope: "ip" };
  checkEndpointRateLimit: (
    endpointName: string,
    limits: WebhookIngressLimits,
    nowMs?: number,
  ) => { ok: true } | { ok: false; retryAfterSec: number; scope: "endpoint" };
  tryAcquireInFlight: (
    clientIpKey: string,
    endpointName: string,
    limits: WebhookIngressLimits,
  ) => { ok: true; release: () => void } | { ok: false; scope: "global" | "ip" | "endpoint" };
  tryReserveConsumerReplay: (key: string, nowMs?: number) => boolean;
  releaseConsumerReplay: (key: string) => void;
  reset: () => void;
};

export function createWebhookIngressGuardController(): WebhookIngressGuardController {
  let rateLimitsKey = "";
  let ipLimiter: FixedWindowRateLimiter | null = null;
  let endpointLimiter: FixedWindowRateLimiter | null = null;

  let inFlightLimitsKey = "";
  let ipInFlight: WebhookInFlightLimiter | null = null;
  let endpointInFlight: WebhookInFlightLimiter | null = null;
  let globalInFlight: WebhookInFlightLimiter | null = null;

  const consumerReplay = new Map<string, number>();

  const ensureRateLimiters = (limits: WebhookIngressLimits) => {
    const key = `${limits.maxRequests}:${limits.windowMs}`;
    if (key === rateLimitsKey && ipLimiter && endpointLimiter) {
      return;
    }
    rateLimitsKey = key;
    ipLimiter = createFixedWindowRateLimiter({
      maxRequests: limits.maxRequests,
      windowMs: limits.windowMs,
      maxTrackedKeys: WEBHOOK_RATE_LIMIT_DEFAULTS.maxTrackedKeys,
    });
    endpointLimiter = createFixedWindowRateLimiter({
      maxRequests: limits.maxRequests,
      windowMs: limits.windowMs,
      maxTrackedKeys: WEBHOOK_RATE_LIMIT_DEFAULTS.maxTrackedKeys,
    });
  };

  const ensureInFlightLimiters = (limits: WebhookIngressLimits) => {
    const key = `${limits.maxInFlightPerIp}:${limits.maxInFlightPerEndpoint}:${limits.maxInFlightGlobal}`;
    if (key === inFlightLimitsKey && ipInFlight && endpointInFlight && globalInFlight) {
      return;
    }
    inFlightLimitsKey = key;
    ipInFlight = createWebhookInFlightLimiter({
      maxInFlightPerKey: limits.maxInFlightPerIp,
      maxTrackedKeys: WEBHOOK_IN_FLIGHT_DEFAULTS.maxTrackedKeys,
    });
    endpointInFlight = createWebhookInFlightLimiter({
      maxInFlightPerKey: limits.maxInFlightPerEndpoint,
      maxTrackedKeys: WEBHOOK_IN_FLIGHT_DEFAULTS.maxTrackedKeys,
    });
    globalInFlight = createWebhookInFlightLimiter({
      maxInFlightPerKey: limits.maxInFlightGlobal,
      maxTrackedKeys: 16,
    });
  };

  const pruneReplay = (nowMs: number) => {
    const cutoff = nowMs - DEDUPE_TTL_MS;
    for (const [k, ts] of consumerReplay) {
      if (ts < cutoff) {
        consumerReplay.delete(k);
      }
    }
    pruneMapToMaxSize(consumerReplay, DEDUPE_MAX);
  };

  return {
    checkIpRateLimit(clientIpKey, limits, nowMs = Date.now()) {
      ensureRateLimiters(limits);
      const retryAfterSec = Math.max(1, Math.ceil(limits.windowMs / 1000));
      if (ipLimiter!.isRateLimited(`ip:${clientIpKey}`, nowMs)) {
        return { ok: false, retryAfterSec, scope: "ip" };
      }
      return { ok: true };
    },
    checkEndpointRateLimit(endpointName, limits, nowMs = Date.now()) {
      ensureRateLimiters(limits);
      const retryAfterSec = Math.max(1, Math.ceil(limits.windowMs / 1000));
      if (endpointLimiter!.isRateLimited(`name:${endpointName}`, nowMs)) {
        return { ok: false, retryAfterSec, scope: "endpoint" };
      }
      return { ok: true };
    },
    tryAcquireInFlight(clientIpKey, endpointName, limits) {
      ensureInFlightLimiters(limits);
      const activeIp = ipInFlight!;
      const activeGlobal = globalInFlight!;
      const activeEndpoint = endpointInFlight!;
      const ipKey = `ip:${clientIpKey}`;
      if (!activeIp.tryAcquire(ipKey)) {
        return { ok: false, scope: "ip" };
      }
      if (!activeGlobal.tryAcquire("global")) {
        activeIp.release(ipKey);
        return { ok: false, scope: "global" };
      }
      if (!activeEndpoint.tryAcquire(endpointName)) {
        activeGlobal.release("global");
        activeIp.release(ipKey);
        return { ok: false, scope: "endpoint" };
      }
      let released = false;
      return {
        ok: true,
        release: () => {
          if (released) {
            return;
          }
          released = true;
          activeEndpoint.release(endpointName);
          activeGlobal.release("global");
          activeIp.release(ipKey);
        },
      };
    },
    tryReserveConsumerReplay(key, nowMs = Date.now()) {
      pruneReplay(nowMs);
      const seenAt = consumerReplay.get(key);
      if (seenAt !== undefined) {
        // Refresh insertion order for LRU eviction.
        consumerReplay.delete(key);
        consumerReplay.set(key, seenAt);
        return false;
      }
      consumerReplay.set(key, nowMs);
      pruneMapToMaxSize(consumerReplay, DEDUPE_MAX);
      return true;
    },
    releaseConsumerReplay(key) {
      consumerReplay.delete(key);
    },
    reset() {
      ipLimiter?.clear();
      endpointLimiter?.clear();
      ipInFlight?.clear();
      endpointInFlight?.clear();
      globalInFlight?.clear();
      consumerReplay.clear();
      rateLimitsKey = "";
      inFlightLimitsKey = "";
    },
  };
}
