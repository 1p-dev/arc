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
  WEBHOOK_IN_FLIGHT_DEFAULTS,
  type WebhookInFlightLimiter,
} from "../../../plugin-sdk/webhook-request-guards.js";
import { DEDUPE_MAX, DEDUPE_TTL_MS } from "../../server-constants.js";

export type WebhookIngressLimits = {
  maxRequests: number;
  windowMs: number;
  maxInFlightPerEndpoint: number;
  maxInFlightGlobal: number;
};

export const DEFAULT_WEBHOOK_INGRESS_LIMITS: Readonly<WebhookIngressLimits> = Object.freeze({
  maxRequests: WEBHOOK_RATE_LIMIT_DEFAULTS.maxRequests,
  windowMs: WEBHOOK_RATE_LIMIT_DEFAULTS.windowMs,
  maxInFlightPerEndpoint: WEBHOOK_IN_FLIGHT_DEFAULTS.maxInFlightPerKey,
  maxInFlightGlobal: 32,
});

const MAX_IDEMPOTENCY_KEY_LENGTH = 256;
const DELIVERY_ID_HEADERS = [
  "idempotency-key",
  "x-idempotency-key",
  "x-webhook-id",
  "webhook-id",
  "svix-id",
  "x-delivery-id",
  "x-github-delivery",
  "x-request-id",
] as const;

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
    maxInFlightPerEndpoint:
      parsePositiveInt(env.PLAYER_ONE_WEBHOOK_MAX_IN_FLIGHT_PER_ENDPOINT) ??
      parsePositiveInt(configured?.maxInFlightPerEndpoint) ??
      DEFAULT_WEBHOOK_INGRESS_LIMITS.maxInFlightPerEndpoint,
    maxInFlightGlobal:
      parsePositiveInt(env.PLAYER_ONE_WEBHOOK_MAX_IN_FLIGHT_GLOBAL) ??
      parsePositiveInt(configured?.maxInFlightGlobal) ??
      DEFAULT_WEBHOOK_INGRESS_LIMITS.maxInFlightGlobal,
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
 * the request carries neither an explicit idempotency/delivery ID nor any
 * authentication/signature header (so unsigned contentless pokes such as A2A
 * reply pokes remain handled by their own consumer debounce).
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

  for (const headerName of DELIVERY_ID_HEADERS) {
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

  const authHeaderPairs = Object.entries(lowerHeaders)
    .filter(([key, value]) => value.trim().length > 0 && isAuthOrSignatureHeader(key))
    .toSorted(([a], [b]) => a.localeCompare(b));
  if (authHeaderPairs.length === 0) {
    return undefined;
  }

  const hash = createHash("sha256");
  hash.update(`signed:${name}\0`, "utf8");
  for (const [key, value] of authHeaderPairs) {
    hash.update(`${key}:${value}\0`, "utf8");
  }
  hash.update(body);
  return hash.digest("hex");
}

export type WebhookIngressGuardController = {
  checkRateLimit: (
    clientIpKey: string,
    endpointName: string | null,
    limits: WebhookIngressLimits,
    nowMs?: number,
  ) => { ok: true } | { ok: false; retryAfterSec: number; scope: "ip" | "endpoint" };
  tryAcquireInFlight: (
    endpointName: string,
    limits: WebhookIngressLimits,
  ) => { ok: true; release: () => void } | { ok: false; scope: "global" | "endpoint" };
  hasConsumerReplay: (key: string, nowMs?: number) => boolean;
  rememberConsumerReplay: (key: string, nowMs?: number) => void;
  reset: () => void;
};

export function createWebhookIngressGuardController(): WebhookIngressGuardController {
  let rateLimitsKey = "";
  let ipLimiter: FixedWindowRateLimiter | null = null;
  let endpointLimiter: FixedWindowRateLimiter | null = null;

  let inFlightLimitsKey = "";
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
    const key = `${limits.maxInFlightPerEndpoint}:${limits.maxInFlightGlobal}`;
    if (key === inFlightLimitsKey && endpointInFlight && globalInFlight) {
      return;
    }
    inFlightLimitsKey = key;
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
    checkRateLimit(clientIpKey, endpointName, limits, nowMs = Date.now()) {
      ensureRateLimiters(limits);
      const retryAfterSec = Math.max(1, Math.ceil(limits.windowMs / 1000));
      if (ipLimiter!.isRateLimited(`ip:${clientIpKey}`, nowMs)) {
        return { ok: false, retryAfterSec, scope: "ip" };
      }
      if (endpointName && endpointLimiter!.isRateLimited(`name:${endpointName}`, nowMs)) {
        return { ok: false, retryAfterSec, scope: "endpoint" };
      }
      return { ok: true };
    },
    tryAcquireInFlight(endpointName, limits) {
      ensureInFlightLimiters(limits);
      const activeGlobal = globalInFlight!;
      const activeEndpoint = endpointInFlight!;
      if (!activeGlobal.tryAcquire("global")) {
        return { ok: false, scope: "global" };
      }
      if (!activeEndpoint.tryAcquire(endpointName)) {
        activeGlobal.release("global");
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
        },
      };
    },
    hasConsumerReplay(key, nowMs = Date.now()) {
      pruneReplay(nowMs);
      const seenAt = consumerReplay.get(key);
      if (seenAt === undefined) {
        return false;
      }
      // Refresh insertion order for LRU eviction.
      consumerReplay.delete(key);
      consumerReplay.set(key, seenAt);
      return true;
    },
    rememberConsumerReplay(key, nowMs = Date.now()) {
      consumerReplay.delete(key);
      consumerReplay.set(key, nowMs);
      pruneReplay(nowMs);
    },
    reset() {
      ipLimiter?.clear();
      endpointLimiter?.clear();
      endpointInFlight?.clear();
      globalInFlight?.clear();
      consumerReplay.clear();
      rateLimitsKey = "";
      inFlightLimitsKey = "";
    },
  };
}
