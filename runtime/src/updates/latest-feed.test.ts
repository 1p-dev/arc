import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../catalog/catalogue-format.js";
import { CATALOGUE_USER_AGENT } from "../catalog/catalogue-refresh.js";
import {
  ARC_VERSION_FILE,
  fetchFeedResource,
  LATEST_MANIFEST_FILE,
  readArcVersionManifest,
  readLatestManifest,
  readUpdatesState,
  readVerifiedCachedArcVersion,
  readVerifiedCachedLatest,
  resolveUpdatesLatestUrl,
  UPDATES_LATEST_URL,
  UPDATES_STATE_FILE,
  UPDATES_URL_ENV,
  validateFeedTargetUrl,
  verifyArcVersionBytes,
  verifyLatestManifestBytes,
  writeVerifiedCachedArcVersion,
  writeVerifiedCachedLatest,
} from "./latest-feed.js";
import { CHOICE_PROMPT_SNOOZE_MS } from "./update-policy.js";

const SAMPLE_SHA = "a".repeat(64);
const SAMPLE_MODELS_SHA = "b".repeat(64);

function sampleLatest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    revision: 12,
    publishedAt: "2026-12-24T11:32:40Z",
    arc: {
      version: "4.1.1",
      url: "https://updates.1p.dev/arc/4.1.1.aaaaaaaaaaaaaaaa.json",
      sha256: SAMPLE_SHA,
    },
    models: {
      revision: 248,
      publishedAt: "2026-12-24T11:32:40Z",
      url: "https://models.1p.dev/models/index.json",
      sha256: SAMPLE_MODELS_SHA,
      summary: "4 models added, 1 retired",
    },
    ...overrides,
  };
}

function sampleArcVersion(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    version: "4.1.1",
    releasedAt: "2026-12-24",
    summary: "A newer signed release of Arc is available.",
    releaseNotesUrl: "https://github.com/1p-dev/arc/releases/tag/v4.1.1",
    minDockerEngine: "26.0.0",
    minDockerCompose: "2.26.0",
    requiresManualUpgrade: false,
    manualReason: null,
    deploy: {
      foldVersion: "0.6.3",
      archiveUrl: "https://github.com/1p-dev/arc/archive/refs/tags/v4.1.1.tar.gz",
      archiveSha256: "c".repeat(64),
    },
    ...overrides,
  };
}

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "updates-latest-feed-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("URL allowlist and test override validation", () => {
  it("accepts allowlisted HTTPS hosts and rejects cross-host, HTTP, credentials, ports, queries, and fragments", () => {
    expect(validateFeedTargetUrl("https://updates.1p.dev/latest.json")).toEqual({
      ok: true,
      url: "https://updates.1p.dev/latest.json",
    });
    expect(validateFeedTargetUrl("https://models.1p.dev/models/index.json")).toEqual({
      ok: true,
      url: "https://models.1p.dev/models/index.json",
    });

    for (const bad of [
      "http://updates.1p.dev/latest.json",
      "https://evil.example/latest.json",
      "https://updates.1p.dev.evil.example/latest.json",
      "https://updates.1p.dev:8443/latest.json",
      "https://user:pass@updates.1p.dev/latest.json", // secret-scan-ok: test URL fixture
      "https://updates.1p.dev/latest.json?installId=123",
      "https://updates.1p.dev/latest.json#frag",
      "file:///etc/passwd",
    ]) {
      expect(validateFeedTargetUrl(bad).ok, bad).toBe(false);
    }
  });

  it("allows localhost HTTP only when matching the explicit PLAYER_ONE_UPDATES_URL override origin", () => {
    expect(resolveUpdatesLatestUrl({})).toEqual({ url: UPDATES_LATEST_URL });

    const override = resolveUpdatesLatestUrl({ [UPDATES_URL_ENV]: "http://127.0.0.1:4321/latest.json" });
    expect(override).toEqual({
      url: "http://127.0.0.1:4321/latest.json",
      testOverrideOrigin: "http://127.0.0.1:4321",
    });

    expect(
      validateFeedTargetUrl("http://127.0.0.1:4321/models/index.json", { allowOrigin: override.testOverrideOrigin }).ok,
    ).toBe(true);
    expect(
      validateFeedTargetUrl("http://127.0.0.1:9999/models/index.json", { allowOrigin: override.testOverrideOrigin }).ok,
    ).toBe(false);
    expect(
      validateFeedTargetUrl("https://evil.example/models/index.json", { allowOrigin: override.testOverrideOrigin }).ok,
    ).toBe(false);

    expect(() => resolveUpdatesLatestUrl({ [UPDATES_URL_ENV]: "http://evil.example/latest.json" })).toThrow();
    expect(() => resolveUpdatesLatestUrl({ [UPDATES_URL_ENV]: "https://updates.1p.dev/latest.json?a=1" })).toThrow();
  });
});

describe("strict vs lenient manifest parsing", () => {
  it("ignores unknown extra fields on lenient read, rejects them on strict publish check, and refuses unknown schemaVersion", () => {
    const withFutureField = sampleLatest({ futureNote: "added in newer publisher" });
    expect(readLatestManifest(withFutureField, { strict: false }).ok).toBe(true);
    expect(readLatestManifest(withFutureField, { strict: true }).ok).toBe(false);
    expect(readLatestManifest(sampleLatest({ schemaVersion: 2 }), { strict: false }).ok).toBe(false);
    expect(readLatestManifest(sampleLatest({ arc: { ...sampleLatest().arc, version: "latest" } })).ok).toBe(false);
    expect(
      readLatestManifest(sampleLatest({ arc: { ...sampleLatest().arc, url: "https://evil.example/a.json" } })).ok,
    ).toBe(false);

    const arcWithFutureField = sampleArcVersion({ futureField: true });
    expect(readArcVersionManifest(arcWithFutureField, { strict: false, expectedVersion: "4.1.1" }).ok).toBe(true);
    expect(readArcVersionManifest(arcWithFutureField, { strict: true, expectedVersion: "4.1.1" }).ok).toBe(false);
    expect(readArcVersionManifest(sampleArcVersion({ schemaVersion: 2 })).ok).toBe(false);
    expect(readArcVersionManifest(sampleArcVersion({ releaseNotesUrl: "https://evil.example/phish" })).ok).toBe(false);
  });
});

describe("Ed25519 signature, anti-rollback, SHA-256 verification, and disk cache", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const otherKeyPair = generateKeyPairSync("ed25519");

  function signBytes(bytes: string, key = privateKey): string {
    return `${sign(null, Buffer.from(bytes, "utf8"), key).toString("base64")}\n`;
  }

  it("verifies signed latest.json and rejects tampered bytes, truncated sig, wrong key, and revision rollbacks", () => {
    const bytes = JSON.stringify(sampleLatest({ revision: 12 }));
    const sig = signBytes(bytes);

    expect(verifyLatestManifestBytes({ rawBytes: bytes, signature: sig, publicKey, minRevision: 12 }).ok).toBe(true);

    // Tampered payload
    const tampered = bytes.replace("4.1.1", "4.1.2");
    expect(verifyLatestManifestBytes({ rawBytes: tampered, signature: sig, publicKey })).toMatchObject({
      ok: false,
      kind: "signature",
    });

    // Truncated signature
    expect(verifyLatestManifestBytes({ rawBytes: bytes, signature: sig.slice(0, 12), publicKey })).toMatchObject({
      ok: false,
      kind: "signature",
    });

    // Wrong signing key
    expect(
      verifyLatestManifestBytes({ rawBytes: bytes, signature: signBytes(bytes, otherKeyPair.privateKey), publicKey }),
    ).toMatchObject({
      ok: false,
      kind: "signature",
    });

    // Monotonic anti-rollback: older signed revision is refused
    const olderBytes = JSON.stringify(sampleLatest({ revision: 11 }));
    expect(
      verifyLatestManifestBytes({
        rawBytes: olderBytes,
        signature: signBytes(olderBytes),
        publicKey,
        minRevision: 12,
      }),
    ).toMatchObject({
      ok: false,
      kind: "signature",
    });
  });

  it("verifies arc-version.json against exact SHA-256 and version match", () => {
    const bytes = JSON.stringify(sampleArcVersion());
    const digest = sha256Hex(bytes);

    expect(verifyArcVersionBytes({ rawBytes: bytes, expectedSha256: digest, expectedVersion: "4.1.1" }).ok).toBe(true);
    expect(
      verifyArcVersionBytes({ rawBytes: bytes, expectedSha256: "0".repeat(64), expectedVersion: "4.1.1" }),
    ).toMatchObject({ ok: false, kind: "signature" });
    expect(verifyArcVersionBytes({ rawBytes: bytes, expectedSha256: digest, expectedVersion: "4.1.2" })).toMatchObject({
      ok: false,
      kind: "invalid",
    });
  });

  it("caches verified latest.json atomically and refuses tampered disk cache", () => {
    const bytes = JSON.stringify(sampleLatest());
    const sig = signBytes(bytes);

    writeVerifiedCachedLatest(tempDir, { rawBytes: bytes, signature: sig, etag: '"rev-12"' });
    const cached = readVerifiedCachedLatest(tempDir, publicKey);
    expect(cached).toMatchObject({ ok: true, etag: '"rev-12"' });
    if (cached.ok) {
      expect(cached.manifest.revision).toBe(12);
    }

    fs.writeFileSync(path.join(tempDir, LATEST_MANIFEST_FILE), bytes.replace("4.1.1", "4.1.9"), "utf8");
    const tamperedRead = readVerifiedCachedLatest(tempDir, publicKey);
    expect(tamperedRead.ok).toBe(false);
  });

  it("enforces minRevision on cached latest.json reads, re-verifies cached arc-version.json, and clamps state.json snooze", () => {
    const bytes = JSON.stringify(sampleLatest({ revision: 12 }));
    const sig = signBytes(bytes);
    writeVerifiedCachedLatest(tempDir, { rawBytes: bytes, signature: sig, etag: '"rev-12"' });

    expect(readVerifiedCachedLatest(tempDir, publicKey, { minRevision: 12 }).ok).toBe(true);
    expect(readVerifiedCachedLatest(tempDir, publicKey, { minRevision: 13 }).ok).toBe(false);

    const arcBytes = JSON.stringify(sampleArcVersion());
    const arcSha = sha256Hex(arcBytes);
    writeVerifiedCachedArcVersion(tempDir, arcBytes);
    expect(readVerifiedCachedArcVersion(tempDir, { expectedSha256: arcSha, expectedVersion: "4.1.1" }).ok).toBe(true);
    fs.writeFileSync(path.join(tempDir, ARC_VERSION_FILE), arcBytes.replace("4.1.1", "4.1.9"), "utf8");
    expect(readVerifiedCachedArcVersion(tempDir, { expectedSha256: arcSha, expectedVersion: "4.1.1" }).ok).toBe(false);

    // State read clamps far-future snooze timestamps and ignores any injected extra fields.
    const nowMs = Date.UTC(2026, 11, 25, 16, 0, 0);
    fs.writeFileSync(
      path.join(tempDir, UPDATES_STATE_FILE),
      JSON.stringify({
        version: 1,
        choicePromptDismissedCount: 1,
        choicePromptHiddenUntil: "2099-01-01T00:00:00.000Z",
        pendingArc: { version: "99.0.0", releaseNotesUrl: "javascript:alert(1)" },
      }),
      "utf8",
    );
    const clamped = readUpdatesState(tempDir, nowMs);
    expect(clamped.choicePromptDismissedCount).toBe(1);
    expect(clamped.choicePromptHiddenUntil).toBe(new Date(nowMs + CHOICE_PROMPT_SNOOZE_MS).toISOString());
    expect("pendingArc" in clamped).toBe(false);
  });
});

describe("fetchFeedResource privacy, redirect enforcement, and response size cap", () => {
  it("sends only User-Agent and optional If-None-Match, refuses redirects to non-allowlisted hosts, and enforces maxBytes", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headersObj: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headersObj[k] = v;
      });
      seenHeaders.push(headersObj);
      if (url === "https://updates.1p.dev/redirect-bad") {
        return new Response(null, { status: 302, headers: { location: "https://evil.example/payload.json" } });
      }
      if (url === "https://updates.1p.dev/too-large") {
        return new Response("x".repeat(2048), { status: 200 });
      }
      return new Response("ok", { status: 200, headers: { etag: '"e1"' } });
    });

    const okRes = await fetchFeedResource({
      fetch: mockFetch,
      url: "https://updates.1p.dev/latest.json",
      ifNoneMatch: '"e0"',
    });
    expect(okRes.ok).toBe(true);
    expect(seenHeaders[0]).toEqual({
      "user-agent": CATALOGUE_USER_AGENT,
      "if-none-match": '"e0"',
    });

    const badRedirect = await fetchFeedResource({
      fetch: mockFetch,
      url: "https://updates.1p.dev/redirect-bad",
    });
    expect(badRedirect).toMatchObject({ ok: false, kind: "invalid" });
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const oversized = await fetchFeedResource({
      fetch: mockFetch,
      url: "https://updates.1p.dev/too-large",
      maxBytes: 512,
    });
    expect(oversized).toMatchObject({ ok: false, kind: "invalid" });
  });
});
