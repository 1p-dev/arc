/**
 * Every proxy call that did not complete leaves one line (T-1206): only completed calls were logged, so a refused one
 * left a usage.db row with no reason and nothing to tell a router's key reaching the wrong host from a local refusal.
 */
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoundCredentialDestinationError } from "../infra/net/bound-credential-guard.js";

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ ...logger, child: () => logger }),
}));
vi.mock("./usage-db/store.js", () => ({ recordUsageEvent: vi.fn(() => true) }));
vi.mock("./client-usage-store.js", () => ({ recordClientUsage: vi.fn() }));
vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => ({
    version: 1,
    profiles: { "anthropic:plan": { type: "oauth", provider: "anthropic", expires: 0 } },
  }),
}));

const { recordProxyCall } = await import("./protocol-proxy-shared.js");

const KEY = { id: "ak_fixture", name: "fixture" };
const SECRET = "router-client-key-fixture-0001"; // secret-scan-ok: test fixture, not a credential

function resolved(profileId?: string) {
  return {
    id: "anthropic/claude-opus-5-5",
    model: { provider: "anthropic", id: "claude-opus-5-5", baseUrl: "https://api.anthropic.com" } as Model<never>,
    apiKey: SECRET,
    ...(profileId ? { profileId } : {}),
    stream: vi.fn(),
  } as unknown as Parameters<typeof recordProxyCall>[0]["resolved"];
}

function lines(): string[] {
  return [...logger.warn.mock.calls, ...logger.info.mock.calls].map((call) => String(call[0]));
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("a failed proxy call", () => {
  it("logs the status, where it went and the account, never the key", () => {
    recordProxyCall({
      apiKey: KEY,
      resolved: resolved("anthropic:via:cliproxy:a5"),
      outcome: "error",
      streaming: true,
      startedAt: Date.now(),
      failure: { status: 401, destination: "https://api.anthropic.com", profileId: "anthropic:via:cliproxy:a5" },
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const [line] = lines();
    expect(line).toContain("raw proxy call failed");
    expect(line).toContain("outcome=error");
    expect(line).toContain("profile=anthropic:via:cliproxy:a5");
    expect(line).toContain("destination=https://api.anthropic.com");
    expect(line).toContain("upstreamStatus=401");
    expect(line).toContain("reason=auth");
    expect(line).not.toContain(SECRET);
  });

  it("says a refusal Arc made itself was refused locally", () => {
    const error = new TypeError("fetch failed", {
      cause: new BoundCredentialDestinationError("anthropic:via:cliproxy:a5", "https://api.anthropic.com"),
    });
    recordProxyCall({
      apiKey: KEY,
      resolved: resolved("anthropic:via:cliproxy:a5"),
      outcome: "error",
      streaming: false,
      startedAt: Date.now(),
      failure: { error },
    });
    const [line] = lines();
    expect(line).toContain("destination=refused locally");
    expect(line).toContain("reason=TypeError");
    expect(line).not.toContain(SECRET);
  });

  it("adds the code of Anthropic's refusal of a Claude sign-in to the line, and keeps the rest of it", () => {
    recordProxyCall({
      apiKey: KEY,
      resolved: resolved("anthropic:plan"),
      outcome: "error",
      streaming: true,
      startedAt: Date.now(),
      failure: { status: 400, body: "Third-party apps now draw from your extra usage, not your plan limits." },
    });
    const [line] = lines();
    expect(line).toContain("upstreamStatus=400");
    expect(line).toContain("reason=bad_request");
    expect(line).not.toContain("Third-party apps");
    expect(line.endsWith(" refusal=claude_sign_in_extra_usage")).toBe(true);
  });

  it("logs a caller's hang-up at info, and a completed call as before", () => {
    recordProxyCall({ apiKey: KEY, resolved: resolved(), outcome: "aborted", streaming: true, startedAt: Date.now() });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(String(logger.info.mock.calls[0]?.[0])).toContain("outcome=aborted");
    logger.info.mockClear();
    recordProxyCall({
      apiKey: KEY,
      resolved: resolved(),
      outcome: "ok",
      streaming: true,
      startedAt: Date.now(),
      usage: {
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 3,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    expect(lines().some((entry) => entry.startsWith("raw proxy call model="))).toBe(true);
    expect(lines().some((entry) => entry.includes("raw proxy call failed"))).toBe(false);
  });
});
