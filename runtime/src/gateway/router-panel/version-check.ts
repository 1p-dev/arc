/**
 * CLIProxyAPI version-compatibility checks for Open Management (Unified Routing
 * Phase 1, §5).
 *
 * Replaces mandatory hard-pinning of Management Center `v1.27.2` by SHA-256
 * digest so CLIProxyAPI upgrades within `>=8.0.0 <9.0.0` (verified on `8.0.52`
 * and `8.1.14`) work cleanly while keeping IP-ban guards intact.
 */

import { isSameOriginUrl } from "../../agents/providers/router-origin-guard.js";
import { CLIPROXY_VERSION_PROBE_PATH, SUPPORTED_CLIPROXY_VERSION_RANGE } from "./config.js";
import { guardRouterManagementFetch } from "./management-hold.js";

const DEFAULT_VERSION_PROBE_TIMEOUT_MS = 10_000;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

export interface ParsedCliProxyVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
  normalized: string;
}

export type CliProxyVersionCheckResult =
  | { ok: true; version: string; parsed: ParsedCliProxyVersion }
  | {
      ok: false;
      reason: "missing_version" | "invalid_version" | "unsupported_version";
      observed?: string;
    };

export type RouterVersionProbeResult =
  | { ok: true; version: string }
  | {
      ok: false;
      code:
        | "invalid_upstream"
        | "upstream_error"
        | "upstream_redirect"
        | "auth_rejected"
        | "missing_version"
        | "unsupported_version";
      message: string;
      observedVersion?: string;
    };

/** Parses a CLIProxyAPI build version string (e.g. `"8.0.52"`, `"v8.1.14"`, `"8.1.14-rc.1"`). */
export function parseCliProxyVersion(raw: string | null | undefined): ParsedCliProxyVersion | null {
  if (typeof raw !== "string") {
    return null;
  }
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] || undefined;
  return {
    major,
    minor,
    patch,
    ...(prerelease ? { prerelease } : {}),
    normalized: `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ""}`,
  };
}

/** Validates an observed CLIProxyAPI version against the supported `>=8.0.0 <9.0.0` range. */
export function isSupportedCliProxyVersion(raw: string | null | undefined): CliProxyVersionCheckResult {
  const observed = typeof raw === "string" ? raw.trim() : "";
  if (!observed) {
    return { ok: false, reason: "missing_version" };
  }
  const parsed = parseCliProxyVersion(observed);
  if (!parsed) {
    return { ok: false, reason: "invalid_version", observed };
  }
  // Semver range >=8.0.0 <9.0.0: major must be 8, and 8.0.0 pre-releases sort below 8.0.0.
  const inRange = parsed.major === 8 && !(parsed.minor === 0 && parsed.patch === 0 && Boolean(parsed.prerelease));
  if (!inRange) {
    return { ok: false, reason: "unsupported_version", observed: parsed.normalized };
  }
  return { ok: true, version: parsed.normalized, parsed };
}

/** Reads `X-CPA-VERSION` (falling back to `X-Server-Version`) from upstream management response headers. */
export function extractCliProxyVersionHeader(
  headers: Headers | Readonly<Record<string, string | undefined>>,
): string | undefined {
  const read = (name: string): string | undefined => {
    if (headers instanceof Headers) {
      return headers.get(name)?.trim() || undefined;
    }
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === name && typeof value === "string" && value.trim()) {
        return value.trim();
      }
    }
    return undefined;
  };
  return read("x-cpa-version") ?? read("x-server-version");
}

/**
 * Probes the upstream CLIProxyAPI router's running version via its read-only
 * `GET /v0/management/debug` route (verified on `8.0.52` and `8.1.14`, which
 * returns `X-CPA-VERSION` via management middleware with zero disk/network
 * side effects and zero secret payload).
 *
 * Uses `guardRouterManagementFetch` so a 401/403 is never retried (avoiding
 * CLIProxyAPI's 5-wrong-key 30-minute IP ban).
 */
export async function probeRouterVersion(params: {
  instanceId: string;
  upstreamRoot: string;
  managementKey: string;
  fetchFn: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}): Promise<RouterVersionProbeResult> {
  const probeUrl = `${params.upstreamRoot}${CLIPROXY_VERSION_PROBE_PATH}`;
  if (!isSameOriginUrl(params.upstreamRoot, probeUrl)) {
    return {
      ok: false,
      code: "invalid_upstream",
      message: "Invalid upstream router URL for version compatibility check.",
    };
  }
  const guarded = guardRouterManagementFetch({
    provider: params.instanceId,
    managementKey: params.managementKey,
    fetchFn: params.fetchFn,
    now: params.now,
  });

  let res: Response;
  try {
    res = await guarded.fetchFn(probeUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${params.managementKey}`,
        Accept: "application/json",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(params.timeoutMs ?? DEFAULT_VERSION_PROBE_TIMEOUT_MS),
    });
  } catch {
    return {
      ok: false,
      code: "upstream_error",
      message: "Could not reach the router to verify CLIProxyAPI version compatibility.",
    };
  }

  if (res.status >= 300 && res.status < 400) {
    return {
      ok: false,
      code: "upstream_redirect",
      message: "Upstream router returned an unexpected redirect during version verification.",
    };
  }

  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      code: "auth_rejected",
      message: "Router rejected the management key while checking CLIProxyAPI version compatibility.",
    };
  }

  const headerVersion = extractCliProxyVersionHeader(res.headers);
  const verdict = isSupportedCliProxyVersion(headerVersion);
  if (!verdict.ok) {
    if (verdict.reason === "missing_version") {
      return {
        ok: false,
        code: "missing_version",
        message: `Router did not advertise a CLIProxyAPI version header (supported: ${SUPPORTED_CLIPROXY_VERSION_RANGE}).`,
      };
    }
    return {
      ok: false,
      code: "unsupported_version",
      observedVersion: verdict.observed,
      message: `Unsupported CLIProxyAPI version "${verdict.observed ?? ""}" for Open Management (supported: ${SUPPORTED_CLIPROXY_VERSION_RANGE}).`,
    };
  }

  if (res.status < 200 || res.status >= 300) {
    return {
      ok: false,
      code: "upstream_error",
      message: `Upstream router returned HTTP ${res.status} during version verification.`,
    };
  }

  return { ok: true, version: verdict.version };
}
