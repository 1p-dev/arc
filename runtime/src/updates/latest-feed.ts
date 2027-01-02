/**
 * Signed `latest.json` and content-addressed `arc-version.json` feed reader,
 * validator, signature verifier, anti-rollback guard, and atomic disk cache.
 *
 * Security invariants:
 * - Ed25519 signature verification reuses the compiled-in public key from
 *   `catalog/catalogue-cache.ts` (`cataloguePublicKey` / `verifyCatalogueIndexSignature`).
 * - Monotonic `revision` on `latest.json`: any response whose revision is lower
 *   than the verified cached revision (or persisted high-water mark) is refused.
 * - Cross-host check: production feeds accept only HTTPS URLs on allowlisted 1p
 *   update hosts (`updates.1p.dev`, `models.1p.dev`) with no credentials, query
 *   strings, fragments, or non-default ports. Tests may point `PLAYER_ONE_UPDATES_URL`
 *   at a local HTTP loopback server, which allowlists ONLY that exact test origin.
 * - Strict on publish (`strict: true`), lenient on read (`strict: false`): unknown
 *   extra fields inside `schemaVersion: 1` are ignored on read; any unknown
 *   `schemaVersion` is refused whole.
 * - `arc-version.json` is verified against the exact `sha256` pinned inside the
 *   signed `latest.json`, and its `version` must match `latest.arc.version`.
 * - Outbound requests send ONLY `User-Agent: player-one/<VERSION> (+https://1p.dev)`
 *   and optional `If-None-Match` (no install IDs, cookies, or query strings), and
 *   refuse redirects to non-allowlisted hosts.
 */

import type { KeyObject } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePlayerOneStateDir } from "../canon/paths.js";
import { verifyCatalogueIndexSignature } from "../catalog/catalogue-cache.js";
import { sha256Hex } from "../catalog/catalogue-format.js";
import { CATALOGUE_USER_AGENT } from "../catalog/catalogue-refresh.js";
import { uniqueTempPath } from "../infra/atomic-write.js";
import { CHOICE_PROMPT_SNOOZE_MS } from "./update-policy.js";

/** Default signed feed URL. HTTPS only; verified by Ed25519 signature. */
export const UPDATES_LATEST_URL = "https://updates.1p.dev/latest.json";

/** Overrides `latest.json` URL in tests (matching `PLAYER_ONE_MODEL_CATALOGUE_URL`). */
export const UPDATES_URL_ENV = "PLAYER_ONE_UPDATES_URL";

/** Hosts the runtime trusts for signed update manifests and content-addressed targets. */
export const UPDATES_ALLOWLISTED_HOSTS: ReadonlySet<string> = new Set(["updates.1p.dev", "models.1p.dev"]);

/** Hosts allowed for release notes links inside `arc-version.json`. */
const RELEASE_NOTES_ALLOWLISTED_HOSTS: ReadonlySet<string> = new Set(["github.com", "1p.dev", "updates.1p.dev"]);

/** Hosts allowed for Phase 2 release archive URLs inside `arc-version.json`. */
const ARCHIVE_ALLOWLISTED_HOSTS: ReadonlySet<string> = new Set(["github.com", "updates.1p.dev"]);

export const UPDATES_DIR_NAME = "updates";
export const LATEST_MANIFEST_FILE = "latest.json";
export const LATEST_SIGNATURE_FILE = "latest.json.sig";
export const LATEST_ETAG_FILE = "latest.etag";
export const ARC_VERSION_FILE = "arc-version.json";
export const UPDATES_STATE_FILE = "state.json";

const FEED_FETCH_TIMEOUT_MS = 20_000;
export const MAX_LATEST_MANIFEST_BYTES = 256 * 1024;
export const MAX_SIGNATURE_BYTES = 4 * 1024;
export const MAX_ARC_VERSION_BYTES = 256 * 1024;
export const MAX_CATALOGUE_FILE_BYTES = 8 * 1024 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;

const LATEST_ROOT_KEYS = new Set(["schemaVersion", "revision", "publishedAt", "arc", "models", "notices"]);
const LATEST_ARC_KEYS = new Set(["version", "url", "sha256"]);
const LATEST_MODELS_KEYS = new Set(["revision", "publishedAt", "url", "sha256", "summary"]);
const LATEST_NOTICES_KEYS = new Set(["url", "sha256"]);
const ARC_VERSION_ROOT_KEYS = new Set([
  "schemaVersion",
  "version",
  "releasedAt",
  "summary",
  "releaseNotesUrl",
  "minDockerEngine",
  "minDockerCompose",
  "requiresManualUpgrade",
  "manualReason",
  "deploy",
]);
const ARC_VERSION_DEPLOY_KEYS = new Set(["foldVersion", "archiveUrl", "archiveSha256"]);

export interface LatestArcPointer {
  version: string;
  url: string;
  sha256: string;
}

export interface LatestModelsPointer {
  revision: number;
  publishedAt: string;
  url: string;
  sha256: string;
  summary: string | null;
}

export type LatestNoticesPointer = { url: string; sha256: string };

export interface LatestManifest {
  schemaVersion: 1;
  revision: number;
  publishedAt: string;
  arc: LatestArcPointer;
  models: LatestModelsPointer;
  notices?: LatestNoticesPointer;
}

export interface ArcVersionDeployInfo {
  foldVersion?: string;
  archiveUrl?: string;
  archiveSha256?: string;
}

export interface ArcVersionManifest {
  schemaVersion: 1;
  version: string;
  releasedAt: string;
  summary: string;
  releaseNotesUrl: string | null;
  minDockerEngine: string | null;
  minDockerCompose: string | null;
  requiresManualUpgrade: boolean;
  manualReason: string | null;
  deploy: ArcVersionDeployInfo | null;
}

export interface PendingArcInfo {
  version: string;
  releasedAt: string;
  summary: string;
  releaseNotesUrl: string | null;
  minDockerEngine: string | null;
  minDockerCompose: string | null;
  requiresManualUpgrade: boolean;
  manualReason: string | null;
  url: string;
  sha256: string;
}

export interface PendingModelsInfo {
  revision: number;
  publishedAt: string;
  url: string;
  sha256: string;
  summary: string | null;
}

export type UpdatesErrorKind = "network" | "signature" | "invalid";

export interface UpdatesPersistedState {
  version: 1;
  lastCheckedAt: string | null;
  lastError: string | null;
  lastErrorKind: UpdatesErrorKind | null;
  currentModelsPublishedAt: string | null;
  currentModelsRevision: number | null;
  choicePromptDismissedCount: number;
  choicePromptHiddenUntil: string | null;
  /** Feed revision explicitly checked by the owner via `updates.checkNow` when a mode is `"off"`. */
  manualNoticeFeedRevision: number | null;
  lastVerifiedFeedRevision: number | null;
}

export type FeedResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export function defaultUpdatesPersistedState(): UpdatesPersistedState {
  return {
    version: 1,
    lastCheckedAt: null,
    lastError: null,
    lastErrorKind: null,
    currentModelsPublishedAt: null,
    currentModelsRevision: null,
    choicePromptDismissedCount: 0,
    choicePromptHiddenUntil: null,
    manualNoticeFeedRevision: null,
    lastVerifiedFeedRevision: null,
  };
}

export function resolveUpdatesDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolvePlayerOneStateDir(env), UPDATES_DIR_NAME);
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidIsoDateString(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  if (!ISO_DATE_PREFIX_RE.test(trimmed)) {
    return false;
  }
  return Number.isFinite(Date.parse(trimmed));
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function validateUrlWithAllowlist(
  rawUrl: unknown,
  hosts: ReadonlySet<string>,
  options?: { allowOrigin?: string },
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return { ok: false, error: "URL must be a non-empty string" };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: `invalid URL: ${rawUrl}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "URL must not contain credentials" };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: "URL must not contain query strings or fragments" };
  }
  if (options?.allowOrigin && parsed.origin === options.allowOrigin) {
    if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
      return { ok: true, url: parsed.toString() };
    }
    return { ok: false, error: `disallowed test override protocol: ${parsed.protocol}` };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: `URL must use https: (got ${parsed.protocol})` };
  }
  if (parsed.port !== "") {
    return { ok: false, error: `URL must not specify a custom port (${parsed.port})` };
  }
  if (!hosts.has(parsed.hostname.toLowerCase())) {
    return { ok: false, error: `host "${parsed.hostname}" is not on the update allowlist` };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Validates that a manifest or download URL is HTTPS on an allowlisted 1p
 * update host (`updates.1p.dev`, `models.1p.dev`), or matches the explicit
 * `PLAYER_ONE_UPDATES_URL` test override origin.
 */
export function validateFeedTargetUrl(
  rawUrl: unknown,
  options?: { allowOrigin?: string },
): { ok: true; url: string } | { ok: false; error: string } {
  return validateUrlWithAllowlist(rawUrl, UPDATES_ALLOWLISTED_HOSTS, options);
}

/**
 * Resolves the `latest.json` URL and optional test override origin.
 * Throws if `PLAYER_ONE_UPDATES_URL` is set to an invalid or non-HTTPS non-loopback URL.
 */
export function resolveUpdatesLatestUrl(env: NodeJS.ProcessEnv = process.env): {
  url: string;
  testOverrideOrigin?: string;
} {
  const rawOverride = env[UPDATES_URL_ENV]?.trim();
  if (!rawOverride) {
    return { url: UPDATES_LATEST_URL };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawOverride);
  } catch {
    throw new Error(`${UPDATES_URL_ENV} is not a valid URL`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${UPDATES_URL_ENV} must not carry credentials, query strings, or fragments`);
  }
  const allowedProtocol =
    parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
  if (!allowedProtocol) {
    throw new Error(`${UPDATES_URL_ENV} must use https: (or http: on localhost for tests)`);
  }
  return {
    url: parsed.toString(),
    testOverrideOrigin: parsed.origin,
  };
}

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  strict: boolean,
  errors: string[],
): void {
  if (!strict) {
    return;
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${prefix}${key}: unknown field`);
    }
  }
}

export function readLatestManifest(
  raw: unknown,
  options: { strict?: boolean; allowOrigin?: string } = {},
): FeedResult<LatestManifest> {
  const strict = options.strict === true;
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ["latest.json root must be a JSON object"] };
  }
  checkUnknownKeys(raw, LATEST_ROOT_KEYS, "", strict, errors);
  if (raw.schemaVersion !== 1) {
    errors.push(`schemaVersion must be 1 (got ${String(raw.schemaVersion)})`);
  }
  if (!isPositiveInt(raw.revision)) {
    errors.push("revision must be a positive integer");
  }
  if (!isValidIsoDateString(raw.publishedAt)) {
    errors.push("publishedAt must be a valid ISO-8601 date/timestamp");
  }

  let arc: LatestArcPointer | undefined;
  if (!isPlainObject(raw.arc)) {
    errors.push("arc must be an object");
  } else {
    checkUnknownKeys(raw.arc, LATEST_ARC_KEYS, "arc.", strict, errors);
    const version = typeof raw.arc.version === "string" ? raw.arc.version.trim() : "";
    if (!EXACT_SEMVER_RE.test(version)) {
      errors.push("arc.version must be an exact semver string");
    }
    const arcUrl = validateFeedTargetUrl(raw.arc.url, { allowOrigin: options.allowOrigin });
    if (!arcUrl.ok) {
      errors.push(`arc.url: ${arcUrl.error}`);
    }
    const sha256 = typeof raw.arc.sha256 === "string" ? raw.arc.sha256.trim() : "";
    if (!SHA256_HEX_RE.test(sha256)) {
      errors.push("arc.sha256 must be 64 lowercase hex characters");
    }
    if (EXACT_SEMVER_RE.test(version) && arcUrl.ok && SHA256_HEX_RE.test(sha256)) {
      arc = { version, url: arcUrl.url, sha256 };
    }
  }

  let models: LatestModelsPointer | undefined;
  if (!isPlainObject(raw.models)) {
    errors.push("models must be an object");
  } else {
    checkUnknownKeys(raw.models, LATEST_MODELS_KEYS, "models.", strict, errors);
    if (!isPositiveInt(raw.models.revision)) {
      errors.push("models.revision must be a positive integer");
    }
    if (!isValidIsoDateString(raw.models.publishedAt)) {
      errors.push("models.publishedAt must be a valid ISO-8601 date/timestamp");
    }
    const modelsUrl = validateFeedTargetUrl(raw.models.url, { allowOrigin: options.allowOrigin });
    if (!modelsUrl.ok) {
      errors.push(`models.url: ${modelsUrl.error}`);
    }
    const sha256 = typeof raw.models.sha256 === "string" ? raw.models.sha256.trim() : "";
    if (!SHA256_HEX_RE.test(sha256)) {
      errors.push("models.sha256 must be 64 lowercase hex characters");
    }
    let summary: string | null = null;
    if (raw.models.summary !== undefined && raw.models.summary !== null) {
      if (typeof raw.models.summary !== "string") {
        errors.push("models.summary must be a string or null");
      } else {
        const trimmed = raw.models.summary.trim();
        summary = trimmed.length > 0 ? trimmed : null;
      }
    }
    if (
      isPositiveInt(raw.models.revision) &&
      isValidIsoDateString(raw.models.publishedAt) &&
      modelsUrl.ok &&
      SHA256_HEX_RE.test(sha256)
    ) {
      models = {
        revision: raw.models.revision,
        publishedAt: raw.models.publishedAt.trim(),
        url: modelsUrl.url,
        sha256,
        summary,
      };
    }
  }

  let notices: LatestNoticesPointer | undefined;
  if (raw.notices !== undefined) {
    if (isPlainObject(raw.notices)) {
      checkUnknownKeys(raw.notices, LATEST_NOTICES_KEYS, "notices.", strict, errors);
      const url = validateFeedTargetUrl(raw.notices.url, { allowOrigin: options.allowOrigin });
      const sha256 = typeof raw.notices.sha256 === "string" ? raw.notices.sha256.trim() : "";
      if (url.ok && SHA256_HEX_RE.test(sha256)) {
        if (strict && !/^\/notices\/[0-9a-f]{16}\.json$/.test(new URL(url.url).pathname)) {
          errors.push("notices.url pathname must match /notices/<16hex>.json");
        } else {
          notices = { url: url.url, sha256 };
        }
      } else if (strict) {
        errors.push(!url.ok ? `notices.url: ${url.error}` : "notices.sha256 must be 64 lowercase hex characters");
      }
    } else if (strict) {
      errors.push("notices must be an object");
    }
  }

  if (errors.length > 0 || !arc || !models) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      revision: raw.revision as number,
      publishedAt: (raw.publishedAt as string).trim(),
      arc,
      models,
      ...(notices ? { notices } : {}),
    },
  };
}

export function readArcVersionManifest(
  raw: unknown,
  options: { strict?: boolean; allowOrigin?: string; expectedVersion?: string } = {},
): FeedResult<ArcVersionManifest> {
  const strict = options.strict === true;
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ["arc-version.json root must be a JSON object"] };
  }
  checkUnknownKeys(raw, ARC_VERSION_ROOT_KEYS, "", strict, errors);
  if (raw.schemaVersion !== 1) {
    errors.push(`schemaVersion must be 1 (got ${String(raw.schemaVersion)})`);
  }
  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!EXACT_SEMVER_RE.test(version)) {
    errors.push("version must be an exact semver string");
  } else if (options.expectedVersion && version !== options.expectedVersion) {
    errors.push(`version "${version}" does not match signed latest.json version "${options.expectedVersion}"`);
  }
  if (!isValidIsoDateString(raw.releasedAt)) {
    errors.push("releasedAt must be a valid ISO-8601 date");
  }
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (summary.length === 0) {
    errors.push("summary must be a non-empty string");
  }

  let releaseNotesUrl: string | null = null;
  if (raw.releaseNotesUrl !== undefined && raw.releaseNotesUrl !== null) {
    const checked = validateUrlWithAllowlist(raw.releaseNotesUrl, RELEASE_NOTES_ALLOWLISTED_HOSTS, {
      allowOrigin: options.allowOrigin,
    });
    if (!checked.ok) {
      errors.push(`releaseNotesUrl: ${checked.error}`);
    } else {
      releaseNotesUrl = checked.url;
    }
  }

  const readOptionalNullableString = (field: string): string | null => {
    const value = raw[field];
    if (value === undefined || value === null) {
      return null;
    }
    if (typeof value !== "string") {
      errors.push(`${field} must be a string or null`);
      return null;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  };

  const minDockerEngine = readOptionalNullableString("minDockerEngine");
  const minDockerCompose = readOptionalNullableString("minDockerCompose");

  let requiresManualUpgrade = false;
  if (raw.requiresManualUpgrade !== undefined) {
    if (typeof raw.requiresManualUpgrade !== "boolean") {
      errors.push("requiresManualUpgrade must be a boolean");
    } else {
      requiresManualUpgrade = raw.requiresManualUpgrade;
    }
  } else if (strict) {
    errors.push("requiresManualUpgrade is required");
  }

  const manualReason = readOptionalNullableString("manualReason");

  let deploy: ArcVersionDeployInfo | null = null;
  if (raw.deploy !== undefined && raw.deploy !== null) {
    if (!isPlainObject(raw.deploy)) {
      errors.push("deploy must be an object or null");
    } else {
      checkUnknownKeys(raw.deploy, ARC_VERSION_DEPLOY_KEYS, "deploy.", strict, errors);
      const nextDeploy: ArcVersionDeployInfo = {};
      if (raw.deploy.foldVersion !== undefined) {
        if (typeof raw.deploy.foldVersion !== "string" || raw.deploy.foldVersion.trim().length === 0) {
          errors.push("deploy.foldVersion must be a non-empty string");
        } else {
          nextDeploy.foldVersion = raw.deploy.foldVersion.trim();
        }
      }
      if (raw.deploy.archiveUrl !== undefined) {
        const checked = validateUrlWithAllowlist(raw.deploy.archiveUrl, ARCHIVE_ALLOWLISTED_HOSTS, {
          allowOrigin: options.allowOrigin,
        });
        if (!checked.ok) {
          errors.push(`deploy.archiveUrl: ${checked.error}`);
        } else {
          nextDeploy.archiveUrl = checked.url;
        }
      }
      if (raw.deploy.archiveSha256 !== undefined) {
        if (typeof raw.deploy.archiveSha256 !== "string" || !SHA256_HEX_RE.test(raw.deploy.archiveSha256.trim())) {
          errors.push("deploy.archiveSha256 must be 64 lowercase hex characters");
        } else {
          nextDeploy.archiveSha256 = raw.deploy.archiveSha256.trim();
        }
      }
      deploy = nextDeploy;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      version,
      releasedAt: (raw.releasedAt as string).trim(),
      summary,
      releaseNotesUrl,
      minDockerEngine,
      minDockerCompose,
      requiresManualUpgrade,
      manualReason,
      deploy,
    },
  };
}

export type VerifyLatestBytesResult =
  | { ok: true; manifest: LatestManifest }
  | { ok: false; kind: "signature" | "invalid"; reason: string };

/**
 * Verifies raw `latest.json` bytes against `signature`, parses leniently,
 * checks URL host allowlist, and enforces monotonic `revision` against `minRevision`.
 */
export function verifyLatestManifestBytes(params: {
  rawBytes: string;
  signature: string;
  publicKey: KeyObject;
  minRevision?: number;
  allowOrigin?: string;
  strict?: boolean;
}): VerifyLatestBytesResult {
  if (!verifyCatalogueIndexSignature(params.rawBytes, params.signature, params.publicKey)) {
    return { ok: false, kind: "signature", reason: "Update file failed signature check and was ignored." };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(params.rawBytes);
  } catch {
    return { ok: false, kind: "invalid", reason: "Update file is not valid JSON." };
  }
  const parsed = readLatestManifest(raw, { strict: params.strict, allowOrigin: params.allowOrigin });
  if (!parsed.ok) {
    return { ok: false, kind: "invalid", reason: parsed.errors.join("; ") };
  }
  if (params.minRevision !== undefined && parsed.value.revision < params.minRevision) {
    return {
      ok: false,
      kind: "signature",
      reason: `Update file revision ${parsed.value.revision} is older than verified revision ${params.minRevision} and was rejected.`,
    };
  }
  return { ok: true, manifest: parsed.value };
}

export type VerifyArcVersionBytesResult =
  | { ok: true; manifest: ArcVersionManifest }
  | { ok: false; kind: "signature" | "invalid"; reason: string };

/** Verifies `arc-version.json` bytes against the signed `sha256` and expected version. */
export function verifyArcVersionBytes(params: {
  rawBytes: string;
  expectedSha256: string;
  expectedVersion: string;
  allowOrigin?: string;
  strict?: boolean;
}): VerifyArcVersionBytesResult {
  if (sha256Hex(params.rawBytes) !== params.expectedSha256) {
    return {
      ok: false,
      kind: "signature",
      reason: "Arc release metadata failed SHA-256 verification and was ignored.",
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(params.rawBytes);
  } catch {
    return { ok: false, kind: "invalid", reason: "Arc release metadata is not valid JSON." };
  }
  const parsed = readArcVersionManifest(raw, {
    strict: params.strict,
    allowOrigin: params.allowOrigin,
    expectedVersion: params.expectedVersion,
  });
  if (!parsed.ok) {
    return { ok: false, kind: "invalid", reason: parsed.errors.join("; ") };
  }
  return { ok: true, manifest: parsed.value };
}

export type FeedFetchResponse =
  | { ok: true; status: number; text: () => Promise<string>; etag?: string }
  | { ok: false; kind: UpdatesErrorKind; reason: string };

async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const parsedLength = Number.parseInt(declaredLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: `Response exceeds maximum allowed size of ${maxBytes} bytes.` };
    }
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      return { ok: false, reason: `Response exceeds maximum allowed size of ${maxBytes} bytes.` };
    }
    return { ok: true, text: new TextDecoder("utf-8").decode(buf) };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: `Response exceeds maximum allowed size of ${maxBytes} bytes.` };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder("utf-8").decode(merged) };
}

/**
 * Fetches one public feed resource with ONLY the standard User-Agent and
 * optional If-None-Match. Refuses redirects to any non-allowlisted host and
 * caps response body size to `maxBytes`.
 */
export async function fetchFeedResource(params: {
  fetch: typeof fetch;
  url: string;
  ifNoneMatch?: string;
  allowOrigin?: string;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<FeedFetchResponse> {
  const checked = validateFeedTargetUrl(params.url, { allowOrigin: params.allowOrigin });
  if (!checked.ok) {
    return { ok: false, kind: "invalid", reason: checked.error };
  }
  const headers: Record<string, string> = { "User-Agent": CATALOGUE_USER_AGENT };
  if (params.ifNoneMatch) {
    headers["if-none-match"] = params.ifNoneMatch;
  }
  const timeoutMs = params.timeoutMs ?? FEED_FETCH_TIMEOUT_MS;
  const maxBytes = params.maxBytes ?? MAX_LATEST_MANIFEST_BYTES;

  const finalize = async (res: Response): Promise<FeedFetchResponse> => {
    const etag = res.headers.get("etag") ?? undefined;
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: true,
        status: res.status,
        text: async () => "",
        etag,
      };
    }
    const read = await readResponseTextWithLimit(res, maxBytes);
    if (!read.ok) {
      return { ok: false, kind: "invalid", reason: read.reason };
    }
    return {
      ok: true,
      status: res.status,
      text: async () => read.text,
      etag,
    };
  };

  try {
    const response = await params.fetch(checked.url, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (!location) {
        return { ok: false, kind: "invalid", reason: `Refused HTTP ${response.status} redirect without a target.` };
      }
      let resolved: string;
      try {
        resolved = new URL(location, checked.url).toString();
      } catch {
        return { ok: false, kind: "invalid", reason: "Refused redirect to an invalid URL." };
      }
      const checkedRedirect = validateFeedTargetUrl(resolved, { allowOrigin: params.allowOrigin });
      if (!checkedRedirect.ok) {
        return { ok: false, kind: "invalid", reason: `Refused redirect: ${checkedRedirect.error}` };
      }
      const followed = await params.fetch(checkedRedirect.url, {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (followed.status >= 300 && followed.status < 400 && followed.status !== 304) {
        await followed.body?.cancel().catch(() => {});
        return { ok: false, kind: "invalid", reason: `Refused chained HTTP ${followed.status} redirect.` };
      }
      return await finalize(followed);
    }
    return await finalize(response);
  } catch (err) {
    return {
      ok: false,
      kind: "network",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

// ── Atomic disk cache under <state>/updates/ ────────────────────────────────

export function readTextIfPresent(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

export function writeFileAtomicSync(target: string, data: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = uniqueTempPath(target);
  try {
    fs.writeFileSync(tmp, data, "utf8");
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export type CachedLatestRead =
  | { ok: true; manifest: LatestManifest; rawBytes: string; signature: string; etag?: string }
  | { ok: false; missing: boolean; reason: string };

/** Reads and re-verifies the cached `latest.json` + `.sig` on disk (with optional monotonic floor). Never throws. */
export function readVerifiedCachedLatest(
  dir: string,
  publicKey: KeyObject,
  options?: { allowOrigin?: string; minRevision?: number },
): CachedLatestRead {
  try {
    const rawBytes = readTextIfPresent(path.join(dir, LATEST_MANIFEST_FILE));
    if (rawBytes === undefined) {
      return { ok: false, missing: true, reason: "no cached latest.json" };
    }
    const signature = readTextIfPresent(path.join(dir, LATEST_SIGNATURE_FILE));
    if (signature === undefined) {
      return { ok: false, missing: false, reason: "cached latest.json has no signature" };
    }
    const verified = verifyLatestManifestBytes({
      rawBytes,
      signature,
      publicKey,
      allowOrigin: options?.allowOrigin,
      minRevision: options?.minRevision,
    });
    if (!verified.ok) {
      return { ok: false, missing: false, reason: verified.reason };
    }
    const etag = readTextIfPresent(path.join(dir, LATEST_ETAG_FILE))?.trim() || undefined;
    return { ok: true, manifest: verified.manifest, rawBytes, signature, etag };
  } catch (err) {
    return { ok: false, missing: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export type CachedArcVersionRead =
  | { ok: true; manifest: ArcVersionManifest; rawBytes: string }
  | { ok: false; missing: boolean; reason: string };

/** Reads and re-verifies cached `arc-version.json` against the signed `sha256` and `version`. Never throws. */
export function readVerifiedCachedArcVersion(
  dir: string,
  params: { expectedSha256: string; expectedVersion: string; allowOrigin?: string },
): CachedArcVersionRead {
  try {
    const rawBytes = readTextIfPresent(path.join(dir, ARC_VERSION_FILE));
    if (rawBytes === undefined) {
      return { ok: false, missing: true, reason: "no cached arc-version.json" };
    }
    const verified = verifyArcVersionBytes({
      rawBytes,
      expectedSha256: params.expectedSha256,
      expectedVersion: params.expectedVersion,
      allowOrigin: params.allowOrigin,
    });
    if (!verified.ok) {
      return { ok: false, missing: false, reason: verified.reason };
    }
    return { ok: true, manifest: verified.manifest, rawBytes };
  } catch (err) {
    return { ok: false, missing: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Writes verified `latest.json.sig` first, then `latest.json`, then optional `latest.etag`. */
export function writeVerifiedCachedLatest(
  dir: string,
  params: { rawBytes: string; signature: string; etag?: string },
): void {
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomicSync(
    path.join(dir, LATEST_SIGNATURE_FILE),
    params.signature.endsWith("\n") ? params.signature : `${params.signature}\n`,
  );
  writeFileAtomicSync(path.join(dir, LATEST_MANIFEST_FILE), params.rawBytes);
  const etagFile = path.join(dir, LATEST_ETAG_FILE);
  if (params.etag !== undefined) {
    writeFileAtomicSync(etagFile, params.etag);
  } else {
    fs.rmSync(etagFile, { force: true });
  }
}

/** Writes verified `arc-version.json` atomically to `<state>/updates/arc-version.json`. */
export function writeVerifiedCachedArcVersion(dir: string, rawBytes: string): void {
  writeFileAtomicSync(path.join(dir, ARC_VERSION_FILE), rawBytes);
}

/** Reads `<state>/updates/state.json`, clamping snooze timestamps and never trusting unverified update metadata. */
export function readUpdatesState(dir: string, nowMs: number = Date.now()): UpdatesPersistedState {
  const defaults = defaultUpdatesPersistedState();
  try {
    const rawText = readTextIfPresent(path.join(dir, UPDATES_STATE_FILE));
    if (!rawText) {
      return defaults;
    }
    const raw = JSON.parse(rawText) as unknown;
    if (!isPlainObject(raw)) {
      return defaults;
    }
    const lastErrorKind =
      raw.lastErrorKind === "network" || raw.lastErrorKind === "signature" || raw.lastErrorKind === "invalid"
        ? raw.lastErrorKind
        : null;
    const rawDismissedCount =
      typeof raw.choicePromptDismissedCount === "number" &&
      Number.isInteger(raw.choicePromptDismissedCount) &&
      raw.choicePromptDismissedCount >= 0
        ? Math.min(2, raw.choicePromptDismissedCount)
        : 0;
    let choicePromptHiddenUntil: string | null = null;
    if (rawDismissedCount === 1 && typeof raw.choicePromptHiddenUntil === "string") {
      const parsedMs = Date.parse(raw.choicePromptHiddenUntil);
      if (Number.isFinite(parsedMs)) {
        const maxAllowedMs = nowMs + CHOICE_PROMPT_SNOOZE_MS;
        choicePromptHiddenUntil = new Date(Math.min(parsedMs, maxAllowedMs)).toISOString();
      }
    }
    return {
      version: 1,
      lastCheckedAt: typeof raw.lastCheckedAt === "string" ? raw.lastCheckedAt : null,
      lastError: typeof raw.lastError === "string" ? raw.lastError : null,
      lastErrorKind,
      currentModelsPublishedAt: typeof raw.currentModelsPublishedAt === "string" ? raw.currentModelsPublishedAt : null,
      currentModelsRevision:
        typeof raw.currentModelsRevision === "number" &&
        Number.isInteger(raw.currentModelsRevision) &&
        raw.currentModelsRevision >= 1
          ? raw.currentModelsRevision
          : null,
      choicePromptDismissedCount: rawDismissedCount,
      choicePromptHiddenUntil,
      manualNoticeFeedRevision:
        typeof raw.manualNoticeFeedRevision === "number" &&
        Number.isInteger(raw.manualNoticeFeedRevision) &&
        raw.manualNoticeFeedRevision >= 1
          ? raw.manualNoticeFeedRevision
          : null,
      lastVerifiedFeedRevision:
        typeof raw.lastVerifiedFeedRevision === "number" &&
        Number.isInteger(raw.lastVerifiedFeedRevision) &&
        raw.lastVerifiedFeedRevision >= 1
          ? raw.lastVerifiedFeedRevision
          : null,
    };
  } catch {
    return defaults;
  }
}

/** Writes `<state>/updates/state.json` atomically. */
export function writeUpdatesState(dir: string, state: UpdatesPersistedState): void {
  writeFileAtomicSync(path.join(dir, UPDATES_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
}
