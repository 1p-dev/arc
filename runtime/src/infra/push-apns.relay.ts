import { URL } from "node:url";
import { APNS_RELAY_SEND_SIGNATURE_LABEL } from "../canon/legacy-names.js";
import {
  APNS_RELAY_DEVICE_ID_HEADER,
  APNS_RELAY_SIGNATURE_HEADER,
  APNS_RELAY_SIGNED_AT_HEADER,
} from "../canon/wire-headers.js";
import type { GatewayConfig } from "../config/types.gateway.js";
import { loadOrCreateDeviceIdentity, signDevicePayload, type DeviceIdentity } from "./device-identity.js";

export type ApnsRelayPushType = "alert" | "background" | "liveactivity";

export type ApnsRelayConfig = {
  baseUrl: string;
  timeoutMs: number;
};

export type ApnsRelayConfigResolution = { ok: true; value: ApnsRelayConfig } | { ok: false; error: string };

export type ApnsRelayPushResponse = {
  ok: boolean;
  status: number;
  apnsId?: string;
  reason?: string;
  environment: "production";
  tokenSuffix?: string;
};

export type ApnsRelayRequestSender = (params: {
  relayConfig: ApnsRelayConfig;
  sendGrant: string;
  relayHandle: string;
  gatewayDeviceId: string;
  signature: string;
  signedAtMs: number;
  bodyJson: string;
  pushType: ApnsRelayPushType;
  priority: "10" | "5";
  payload: object;
}) => Promise<ApnsRelayPushResponse>;

const DEFAULT_APNS_RELAY_TIMEOUT_MS = 10_000;
const GATEWAY_DEVICE_ID_HEADER = APNS_RELAY_DEVICE_ID_HEADER;
const GATEWAY_SIGNATURE_HEADER = APNS_RELAY_SIGNATURE_HEADER;
const GATEWAY_SIGNED_AT_HEADER = APNS_RELAY_SIGNED_AT_HEADER;

function normalizeNonEmptyString(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeTimeoutMs(value: string | number | undefined): number {
  const raw = typeof value === "number" ? value : typeof value === "string" ? value.trim() : undefined;
  if (raw === undefined || raw === "") {
    return DEFAULT_APNS_RELAY_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_APNS_RELAY_TIMEOUT_MS;
  }
  return Math.max(1000, Math.trunc(parsed));
}

function readAllowHttp(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function isLoopbackRelayHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

function parseReason(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Stored format: the first line of every payload the gateway signs for the
 * APNs relay, a separately deployed service that verifies these exact bytes.
 * It keeps the spelling the relay was built against for good, with the
 * header names in `canon/wire-headers.ts` (operator ruling 45,
 * private-repo/1p/plans/rename-player-one/PLAN.md). Declared in `canon/legacy-names.ts`;
 * pinned by `canon/held-stored-formats.test.ts`.
 */
export { APNS_RELAY_SEND_SIGNATURE_LABEL };

function buildRelayGatewaySignaturePayload(params: {
  gatewayDeviceId: string;
  signedAtMs: number;
  bodyJson: string;
}): string {
  return [
    APNS_RELAY_SEND_SIGNATURE_LABEL,
    params.gatewayDeviceId.trim(),
    String(Math.trunc(params.signedAtMs)),
    params.bodyJson,
  ].join("\n");
}

/**
 * Where one provider's relay is, from the environment or the config. The
 * rules are the same for every relay (https, or plain http on loopback when
 * the development switch is set; no credentials, query or fragment), so the
 * APNs and FCM relays read theirs through this one function and differ only
 * in the names they pass.
 */
export function resolvePushRelayConfig(params: {
  /** Names the provider in the error text: "APNs", "FCM". */
  label: string;
  /** Each environment setting with the name it was read under, so an error can say which to change. */
  baseUrlEnv: { name: string; value: string | undefined };
  allowHttpEnv: { name: string; value: string | undefined };
  timeoutEnvValue: string | undefined;
  baseUrlConfigPath: string;
  configured?: { baseUrl?: string; timeoutMs?: number };
}): ApnsRelayConfigResolution {
  const { configured } = params;
  const envBaseUrl = normalizeNonEmptyString(params.baseUrlEnv.value);
  const configBaseUrl = normalizeNonEmptyString(configured?.baseUrl);
  const baseUrl = envBaseUrl ?? configBaseUrl;
  const baseUrlSource = envBaseUrl ? params.baseUrlEnv.name : params.baseUrlConfigPath;
  if (!baseUrl) {
    return {
      ok: false,
      error: `${params.label} relay config missing: set ${params.baseUrlConfigPath} or ${params.baseUrlEnv.name}`,
    };
  }

  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("unsupported protocol");
    }
    if (!parsed.hostname) {
      throw new Error("host required");
    }
    if (parsed.protocol === "http:" && !readAllowHttp(params.allowHttpEnv.value)) {
      throw new Error(`http relay URLs require ${params.allowHttpEnv.name}=true (development only)`);
    }
    if (parsed.protocol === "http:" && !isLoopbackRelayHostname(parsed.hostname)) {
      throw new Error("http relay URLs are limited to loopback hosts");
    }
    if (parsed.username || parsed.password) {
      throw new Error("userinfo is not allowed");
    }
    if (parsed.search || parsed.hash) {
      throw new Error("query and fragment are not allowed");
    }
    return {
      ok: true,
      value: {
        baseUrl: parsed.toString().replace(/\/+$/, ""),
        timeoutMs: normalizeTimeoutMs(params.timeoutEnvValue ?? configured?.timeoutMs),
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `invalid ${baseUrlSource} (${baseUrl}): ${message}`,
    };
  }
}

export function resolveApnsRelayConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  gatewayConfig?: GatewayConfig,
): ApnsRelayConfigResolution {
  return resolvePushRelayConfig({
    label: "APNs",
    baseUrlEnv: { name: "PLAYER_ONE_APNS_RELAY_BASE_URL", value: env.PLAYER_ONE_APNS_RELAY_BASE_URL },
    allowHttpEnv: { name: "PLAYER_ONE_APNS_RELAY_ALLOW_HTTP", value: env.PLAYER_ONE_APNS_RELAY_ALLOW_HTTP },
    timeoutEnvValue: env.PLAYER_ONE_APNS_RELAY_TIMEOUT_MS,
    baseUrlConfigPath: "gateway.push.apns.relay.baseUrl",
    configured: gatewayConfig?.push?.apns?.relay,
  });
}

/**
 * The credential a relay knows this instance by, for a send that carries the
 * phone's own token. A hosted instance is given it with the relay's address;
 * the relay refuses a send without the one it issued.
 */
export function resolvePushRelayToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return normalizeNonEmptyString(env.PLAYER_ONE_PUSH_RELAY_TOKEN) ?? undefined;
}

export type PushRelayHttpResponse = {
  httpStatus: number;
  /** The relay answered with a redirect, which is never followed: the body went to the address configured. */
  redirected: boolean;
  /** The JSON object the relay answered with, or an empty one. */
  body: Record<string, unknown>;
};

/** One POST of an already-signed body to a relay, read back as JSON. */
async function postRelayJson(params: {
  url: string;
  bearerToken?: string;
  gatewayDeviceId: string;
  signature: string;
  signedAtMs: number;
  bodyJson: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}): Promise<PushRelayHttpResponse> {
  const response = await (params.fetchImpl ?? fetch)(params.url, {
    method: "POST",
    redirect: "manual",
    headers: {
      ...(params.bearerToken ? { authorization: `Bearer ${params.bearerToken}` } : {}),
      "content-type": "application/json",
      [GATEWAY_DEVICE_ID_HEADER]: params.gatewayDeviceId,
      [GATEWAY_SIGNATURE_HEADER]: params.signature,
      [GATEWAY_SIGNED_AT_HEADER]: String(params.signedAtMs),
    },
    body: params.bodyJson,
    signal: AbortSignal.timeout(params.timeoutMs),
  });
  if (response.status >= 300 && response.status < 400) {
    return { httpStatus: response.status, redirected: true, body: {} };
  }
  let json: unknown = null;
  try {
    json = (await response.json()) as unknown;
  } catch {
    json = null;
  }
  const body = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
  return { httpStatus: response.status, redirected: false, body };
}

/**
 * Sign a body as this gateway and POST it to a relay path. The signature and
 * its three headers are the ones the node relay send has always carried, so a
 * relay verifies every kind of send the same way.
 */
export async function sendSignedRelayRequest(params: {
  relayConfig: ApnsRelayConfig;
  /** Path under the relay's base URL, with its leading slash. */
  path: string;
  bearerToken?: string;
  body: object;
  gatewayIdentity?: Pick<DeviceIdentity, "deviceId" | "privateKeyPem">;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<PushRelayHttpResponse> {
  const gatewayIdentity = params.gatewayIdentity ?? loadOrCreateDeviceIdentity();
  const signedAtMs = (params.now ?? Date.now)();
  const bodyJson = JSON.stringify(params.body);
  const signature = signDevicePayload(
    gatewayIdentity.privateKeyPem,
    buildRelayGatewaySignaturePayload({ gatewayDeviceId: gatewayIdentity.deviceId, signedAtMs, bodyJson }),
  );
  return await postRelayJson({
    url: `${params.relayConfig.baseUrl}${params.path}`,
    bearerToken: params.bearerToken, // secret-scan-ok: the caller's value passed on, no literal
    gatewayDeviceId: gatewayIdentity.deviceId,
    signature,
    signedAtMs,
    bodyJson,
    timeoutMs: params.relayConfig.timeoutMs,
    fetchImpl: params.fetchImpl,
  });
}

/** The relay's own account of a send, with the HTTP status standing in for a field it left out. */
export function readRelaySendResult(response: PushRelayHttpResponse): { ok: boolean; status: number; reason?: string } {
  if (response.redirected) {
    return { ok: false, status: response.httpStatus, reason: "RelayRedirectNotAllowed" };
  }
  const { body, httpStatus } = response;
  const status = typeof body.status === "number" && Number.isFinite(body.status) ? Math.trunc(body.status) : httpStatus;
  const httpOk = httpStatus >= 200 && httpStatus < 300;
  return {
    ok: typeof body.ok === "boolean" ? body.ok : httpOk && status >= 200 && status < 300,
    status,
    // A relay's reason reaches a log line: a provider's word is short, and nothing longer is kept.
    reason: parseReason(body.reason)?.slice(0, 200),
  };
}

export type PushRelaySendResult = { ok: boolean; status: number; reason?: string; providerId?: string };

/** The path a send that carries the phone's own APNs token is posted to: the node relay send's. */
export const APNS_RELAY_SEND_PATH = "/v1/push/send";

/**
 * Send to an iPhone through the relay with the phone's own device token.
 *
 * The node relay send above names the phone by a handle the app registered
 * with the relay itself. The Sidekick phone apps register their token with
 * this instance instead (`push.register`), so the body names the token, its
 * topic and its environment where that send names `relayHandle`; everything
 * else, the path, the three signature headers and the answer, is the same.
 */
export async function sendApnsRelayTokenPush(params: {
  relayConfig: ApnsRelayConfig;
  bearerToken?: string;
  token: string;
  topic: string;
  environment: "sandbox" | "production";
  pushType: ApnsRelayPushType;
  priority: "10" | "5";
  payload: object;
  collapseId?: string;
  expiresAtSec?: number;
  gatewayIdentity?: Pick<DeviceIdentity, "deviceId" | "privateKeyPem">;
  fetchImpl?: typeof fetch;
}): Promise<PushRelaySendResult> {
  const response = await sendSignedRelayRequest({
    relayConfig: params.relayConfig,
    path: APNS_RELAY_SEND_PATH,
    bearerToken: params.bearerToken, // secret-scan-ok: the caller's value passed on, no literal
    body: {
      token: params.token, // secret-scan-ok: the caller's value passed on, no literal
      topic: params.topic,
      environment: params.environment,
      pushType: params.pushType,
      priority: Number(params.priority),
      ...(params.collapseId ? { collapseId: params.collapseId } : {}),
      ...(typeof params.expiresAtSec === "number" ? { expiresAtSec: params.expiresAtSec } : {}),
      payload: params.payload,
    },
    gatewayIdentity: params.gatewayIdentity,
    fetchImpl: params.fetchImpl,
  });
  return { ...readRelaySendResult(response), providerId: parseReason(response.body.apnsId) };
}

async function sendApnsRelayRequest(params: {
  relayConfig: ApnsRelayConfig;
  sendGrant: string;
  relayHandle: string;
  gatewayDeviceId: string;
  signature: string;
  signedAtMs: number;
  bodyJson: string;
  pushType: ApnsRelayPushType;
  priority: "10" | "5";
  payload: object;
}): Promise<ApnsRelayPushResponse> {
  const response = await postRelayJson({
    url: `${params.relayConfig.baseUrl}${APNS_RELAY_SEND_PATH}`,
    bearerToken: params.sendGrant, // secret-scan-ok: the caller's value passed on, no literal
    gatewayDeviceId: params.gatewayDeviceId,
    signature: params.signature,
    signedAtMs: params.signedAtMs,
    bodyJson: params.bodyJson,
    timeoutMs: params.relayConfig.timeoutMs,
  });
  return {
    ...readRelaySendResult(response),
    apnsId: parseReason(response.body.apnsId),
    environment: "production",
    tokenSuffix: parseReason(response.body.tokenSuffix),
  };
}

export async function sendApnsRelayPush(params: {
  relayConfig: ApnsRelayConfig;
  sendGrant: string;
  relayHandle: string;
  pushType: ApnsRelayPushType;
  priority: "10" | "5";
  payload: object;
  gatewayIdentity?: Pick<DeviceIdentity, "deviceId" | "privateKeyPem">;
  requestSender?: ApnsRelayRequestSender;
}): Promise<ApnsRelayPushResponse> {
  const sender = params.requestSender ?? sendApnsRelayRequest;
  const gatewayIdentity = params.gatewayIdentity ?? loadOrCreateDeviceIdentity();
  const signedAtMs = Date.now();
  const bodyJson = JSON.stringify({
    relayHandle: params.relayHandle,
    pushType: params.pushType,
    priority: Number(params.priority),
    payload: params.payload,
  });
  const signature = signDevicePayload(
    gatewayIdentity.privateKeyPem,
    buildRelayGatewaySignaturePayload({
      gatewayDeviceId: gatewayIdentity.deviceId,
      signedAtMs,
      bodyJson,
    }),
  );
  return await sender({
    relayConfig: params.relayConfig,
    sendGrant: params.sendGrant,
    relayHandle: params.relayHandle,
    gatewayDeviceId: gatewayIdentity.deviceId,
    signature,
    signedAtMs,
    bodyJson,
    pushType: params.pushType,
    priority: params.priority,
    payload: params.payload,
  });
}
