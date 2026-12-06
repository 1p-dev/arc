import { beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../logging/subsystem.js", () => {
  const record = (...args: unknown[]) => {
    logged.lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  };
  const logger = { info: record, warn: record, error: record, debug: record, trace: record, child: () => logger };
  return { createSubsystemLogger: () => logger };
});

import type { ProviderAuth } from "./provider-usage.auth.js";
import {
  PAUSED_IN_ROUTER_USAGE_ERROR,
  ProviderUsageOrchestrator,
  USAGE_READ_SKIPPED_EVENT,
} from "./provider-usage.orchestrator.js";
import type { ProviderUsageSnapshot } from "./provider-usage.types.js";

const minute = 60_000;
const start = Date.UTC(2026, 11, 6, 15, 39, 0);
const MANAGEMENT_KEY = "test-router-management-key"; // secret-scan-ok: inert fixture

function routerAccount(profileId: string, provider: string, paused: boolean): ProviderAuth {
  return {
    provider,
    profileId,
    token: MANAGEMENT_KEY,
    viaLabel: "CLIProxyAPI",
    virtualAccount: {
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a2",
        ref: "ref-a2",
        label: "CLIProxyAPI",
      },
      connectionProviderId: "cliproxy",
      baseUrl: "https://router.example.test",
      routerRoot: "https://router.example.test",
      upstreamProvider: provider,
      accountKind: "subscription",
      ...(paused ? { pausedInRouter: true as const } : {}),
    },
  };
}

function meter(auth: ProviderAuth, usedPercent: number): ProviderUsageSnapshot {
  return {
    provider: auth.provider,
    displayName: auth.provider,
    profileId: auth.profileId,
    windows: [{ label: "Week", usedPercent }],
  };
}

const skipLines = () => logged.lines.filter((line) => line.includes(`evt=${USAGE_READ_SKIPPED_EVENT}`));

describe("ProviderUsageOrchestrator: accounts the router has switched off", () => {
  beforeEach(() => {
    logged.lines.length = 0;
  });

  it("makes no read for a router-paused account of any type, and shows it paused, not stale or failed", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const antigravity = routerAccount("google-antigravity:via:cliproxy:a2", "google-antigravity", true);
    const claude = routerAccount("anthropic:via:cliproxy:a1", "anthropic", true);
    const read = vi.fn(async (auth: ProviderAuth) => meter(auth, 40));

    const summary = await orchestrator.load({ auths: [antigravity, claude], now: start, read });

    expect(read).not.toHaveBeenCalled();
    for (const profileId of [antigravity.profileId, claude.profileId]) {
      const snap = summary.providers.find((p) => p.profileId === profileId);
      expect(snap).toMatchObject({
        status: "disabled",
        error: PAUSED_IN_ROUTER_USAGE_ERROR,
        windows: [],
        stale: false,
      });
      expect(snap?.refreshIssue).toBeUndefined();
    }
    expect(skipLines()).toEqual([
      `evt=${USAGE_READ_SKIPPED_EVENT} profile=google-antigravity:via:cliproxy:a2 reason=paused_in_router`,
      `evt=${USAGE_READ_SKIPPED_EVENT} profile=anthropic:via:cliproxy:a1 reason=paused_in_router`,
    ]);
    expect(logged.lines.join("\n")).not.toContain(MANAGEMENT_KEY);
  });

  it("drops the figures it held before the pause instead of showing them as current", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const active = routerAccount("google-antigravity:via:cliproxy:a2", "google-antigravity", false);
    const read = vi.fn(async (auth: ProviderAuth) => meter(auth, 3));
    await orchestrator.load({ auths: [active], now: start, read });
    expect(read).toHaveBeenCalledTimes(1);

    const paused = routerAccount("google-antigravity:via:cliproxy:a2", "google-antigravity", true);
    const summary = await orchestrator.load({ auths: [paused], now: start + 11 * minute, read });

    expect(read).toHaveBeenCalledTimes(1);
    expect(summary.providers[0]).toMatchObject({ status: "disabled", windows: [], stale: false });
    expect(orchestrator.peekSnapshots(start + 12 * minute)[0]).toMatchObject({ status: "disabled", windows: [] });
  });

  it("logs one line per skipped read, not one per poll, and a manual refresh is skipped too", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const paused = routerAccount("google-antigravity:via:cliproxy:a2", "google-antigravity", true);
    const read = vi.fn(async (auth: ProviderAuth) => meter(auth, 3));

    for (let at = 0; at < 10; at += 1) {
      await orchestrator.load({ auths: [paused], now: start + at * minute, read });
    }
    expect(skipLines()).toHaveLength(1);

    await orchestrator.load({ auths: [paused], now: start + 10 * minute, read });
    expect(skipLines()).toHaveLength(2);

    await orchestrator.load({ auths: [paused], now: start + 11 * minute, read, force: true });
    expect(skipLines()).toHaveLength(3);
    expect(read).not.toHaveBeenCalled();
  });

  it("reads again on the next load once the router reports the account on, with no restart", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const paused = routerAccount("google-antigravity:via:cliproxy:a2", "google-antigravity", true);
    const read = vi.fn(async (auth: ProviderAuth) => meter(auth, 7));
    await orchestrator.load({ auths: [paused], now: start, read });
    expect(read).not.toHaveBeenCalled();

    const active = routerAccount("google-antigravity:via:cliproxy:a2", "google-antigravity", false);
    const summary = await orchestrator.load({ auths: [active], now: start + minute, read });

    expect(read).toHaveBeenCalledTimes(1);
    expect(summary.providers[0]).toMatchObject({ windows: [{ label: "Week", usedPercent: 7 }] });
    expect(summary.providers[0]?.status).toBeUndefined();
    expect(summary.providers[0]?.error).toBeUndefined();
    expect(skipLines()).toHaveLength(1);
  });
});
