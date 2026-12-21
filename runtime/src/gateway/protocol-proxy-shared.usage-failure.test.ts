/**
 * A failed proxy call keeps why it failed in usage.db, not only in the log line: the upstream's status in
 * `upstream_status` and the classified reason in `error_reason`, which the failed-turn message reads back. The reason
 * is what a log sweep counts, never a body: no key, token or email reaches the row.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redactIdentifier } from "../logging/redact-identifier.js";
import { recordProxyCall } from "./protocol-proxy-shared.js";
import { closeUsageDb, getUsageDb, setUsageDbPathForTests } from "./usage-db/database.js";

const KEY = { id: "ak_fixture", name: "fixture" };
// Built from parts so no key-shaped literal sits in the source.
const ACCOUNT_KEY = ["fixture", "account", "key", "0123456789abcdef"].join("-");
const BEARER = ["tok", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
const EMAIL = ["someone", "example.com"].join("@");

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "usage-proxy-failure-"));
  setUsageDbPathForTests(join(directory, "usage.db"));
});

afterEach(() => {
  closeUsageDb();
  setUsageDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function resolved() {
  return {
    id: "kimi/k3.1-pro",
    model: { provider: "kimi", id: "k3.1-pro", baseUrl: "https://api.kimi.example" } as Model<never>,
    apiKey: ACCOUNT_KEY,
    profileId: "kimi:default",
    stream: vi.fn(),
  } as unknown as Parameters<typeof recordProxyCall>[0]["resolved"];
}

function rows(): { outcome: string; upstream_status: number | null; error_reason: string | null }[] {
  return getUsageDb().prepare("SELECT outcome, upstream_status, error_reason FROM usage_events ORDER BY id").all() as {
    outcome: string;
    upstream_status: number | null;
    error_reason: string | null;
  }[];
}

function fail(failure: Parameters<typeof recordProxyCall>[0]["failure"], outcome: "error" | "aborted" = "error") {
  recordProxyCall({ apiKey: KEY, resolved: resolved(), outcome, streaming: true, startedAt: Date.now(), failure });
}

describe("a failed proxy call in usage.db", () => {
  it("records the upstream status and the classified reason with its code", () => {
    fail({
      status: 429,
      body: JSON.stringify({ error: { type: "rate_limit_error", message: "slow down" } }),
      destination: "https://api.kimi.example",
    });
    expect(rows()).toEqual([{ outcome: "error", upstream_status: 429, error_reason: "rate_limit:rate_limit_error" }]);
  });

  it("records a status read off the error and an auth refusal", () => {
    const error = Object.assign(new Error("401 Unauthorized"), { status: 401 });
    fail({ error });
    expect(rows()).toEqual([{ outcome: "error", upstream_status: 401, error_reason: "auth" }]);
  });

  it("records a network fault with no status", () => {
    const error = new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    fail({ error });
    expect(rows()).toEqual([{ outcome: "error", upstream_status: null, error_reason: "network_error:ECONNRESET" }]);
  });

  it("never stores a key, token or email that rode in on the error or the body", () => {
    const error = Object.assign(new Error(`refused for ${EMAIL} with Bearer ${BEARER}`), {
      name: "ProviderError",
      code: ACCOUNT_KEY,
    });
    fail({ error });
    fail({ error: Object.assign(new Error("refused"), { name: "ProviderError", reason: EMAIL }) });
    fail({ error: Object.assign(new Error("refused"), { name: "ProviderError", code: BEARER }) });
    fail({ status: 403, body: JSON.stringify({ error: { code: ACCOUNT_KEY, message: `key of ${EMAIL}` } }) });
    const stored = rows();
    expect(stored).toHaveLength(4);
    for (const row of stored) {
      expect(row.error_reason).toBeTruthy();
      expect(row.error_reason).not.toContain(ACCOUNT_KEY);
      expect(row.error_reason).not.toContain(BEARER);
      expect(row.error_reason).not.toContain(EMAIL);
      expect(row.error_reason).not.toContain("@");
    }
    expect(stored[0]?.error_reason).toBe("ProviderError:[redacted]");
    expect(stored[1]?.error_reason).toBe("ProviderError:[redacted]");
    expect(stored[2]?.error_reason).toBe("ProviderError:[redacted]");
    expect(stored[3]).toMatchObject({ upstream_status: 403, error_reason: "auth:[redacted]" });
  });

  it("keeps a caller's hang-up reason and leaves a completed call's columns empty", () => {
    fail(undefined, "aborted");
    recordProxyCall({
      apiKey: KEY,
      resolved: resolved(),
      outcome: "ok",
      streaming: true,
      startedAt: Date.now(),
      failure: { status: 500 },
    });
    expect(rows()).toEqual([
      { outcome: "aborted", upstream_status: null, error_reason: "unknown" },
      { outcome: "ok", upstream_status: null, error_reason: null },
    ]);
  });
});

// Which account served a proxy call, as the hash the route log prints: never the raw profile id, which can carry an email.
describe("the account a proxy call went through, in usage.db", () => {
  function accountRefs(): { outcome: string; account_ref: string | null }[] {
    return getUsageDb().prepare("SELECT outcome, account_ref FROM usage_events ORDER BY id").all() as {
      outcome: string;
      account_ref: string | null;
    }[];
  }

  it("records the served account's hash on a completed call, the tried one's on a failure, and null with none", () => {
    const emailProfile = `kimi:${EMAIL}`;
    const base = { apiKey: KEY, streaming: false, startedAt: Date.now() };
    recordProxyCall({ ...base, resolved: resolved(), outcome: "ok" });
    recordProxyCall({ ...base, resolved: { ...resolved()!, profileId: emailProfile }, outcome: "ok" });
    recordProxyCall({
      ...base,
      resolved: resolved(),
      outcome: "error",
      failure: { status: 500, profileId: emailProfile },
    });
    recordProxyCall({ ...base, resolved: { ...resolved()!, profileId: undefined }, outcome: "ok" });
    expect(accountRefs()).toEqual([
      { outcome: "ok", account_ref: redactIdentifier("kimi:default") },
      { outcome: "ok", account_ref: redactIdentifier(emailProfile) },
      { outcome: "error", account_ref: redactIdentifier(emailProfile) },
      { outcome: "ok", account_ref: null },
    ]);
    expect(redactIdentifier("kimi:default")).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(JSON.stringify(getUsageDb().prepare("SELECT * FROM usage_events").all())).not.toContain(EMAIL);
  });
});
