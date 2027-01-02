import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterUpstream } from "../../agents/providers/router-provider.types.js";
import { closeUsageDb, setUsageDbPathForTests } from "../usage-db/database.js";
import { recordUsageEvent } from "../usage-db/store.js";
import { readRouterAccounts } from "./accounts.js";

// Router plan B-6 part 2: a router's accounts by service from core's cache, with the turns and tokens each served
// over the usage event window, joined on the auth index B-5c records.

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-01T00:00:00Z");

const UPSTREAMS: RouterUpstream[] = [
  {
    id: "claude-code",
    company: "anthropic",
    kind: "subscription",
    label: "Claude Code",
    accounts: [
      { ref: "8640a1b2c3d4e5f6", label: "one@example.test", status: "active" }, // pii-ok: fake address
      { ref: "5820a1b2c3d4e5f6", label: "two@example.test", status: "cooling", retryAt: NOW + 60_000 }, // pii-ok: fake address
    ],
    models: ["claude-opus-5-6", "claude-haiku-5-5"],
    source: "management",
  },
  {
    id: "anthropic",
    company: "anthropic",
    kind: "api",
    label: "Anthropic API",
    accounts: [{ ref: "0f0e0d0c0b0a0908", label: "Anthropic API key 1", status: "active" }],
    models: ["claude-opus-5-6"],
    source: "management",
  },
];

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "router-accounts-"));
  setUsageDbPathForTests(join(directory, "usage.db"));
});

afterEach(() => {
  closeUsageDb();
  setUsageDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function turn(
  ref: string | undefined,
  at: number,
  input: number,
  opts: { key: string; outcome?: "ok" | "error"; router?: string },
) {
  recordUsageEvent({
    source: "session-turn",
    subjectId: "main",
    model: "claude-opus-5-5",
    tokens: { input, output: 10, cacheRead: 5, cacheWrite: 1, costUsd: 0.5 },
    eventKey: `turn:${opts.key}`,
    ...(opts.outcome ? { outcome: opts.outcome } : {}),
    ...(ref
      ? { routerTrace: { authIndex: ref, requestId: `req-${opts.key}` }, routerProvider: opts.router ?? "cliproxy" }
      : {}),
    now: at,
  });
}

describe("readRouterAccounts", () => {
  it("lists each service's accounts with the turns and tokens they served in the last 30 days", () => {
    turn("8640a1b2c3d4e5f6", NOW - DAY_MS, 100, { key: "a" });
    turn("8640a1b2c3d4e5f6", NOW - 2 * DAY_MS, 200, { key: "b" });
    // Outside the window, failed, another router's account and a turn without a trace: none counts.
    turn("8640a1b2c3d4e5f6", NOW - 31 * DAY_MS, 1_000, { key: "old" });
    turn("8640a1b2c3d4e5f6", NOW - DAY_MS, 1_000, { key: "failed", outcome: "error" });
    turn("ffffffffffffffff", NOW - DAY_MS, 1_000, { key: "elsewhere" });
    // The same auth index behind another router laid out alike (full-integration S6): not this router's.
    turn("8640a1b2c3d4e5f6", NOW - DAY_MS, 1_000, { key: "other-router", router: "cliproxy-2" });
    turn(undefined, NOW - DAY_MS, 1_000, { key: "direct" });

    const view = readRouterAccounts("cliproxy", {
      getUpstreams: () => UPSTREAMS,
      getDerived: () => [],
      now: () => NOW,
    });

    expect(view?.usageDays).toBe(30);
    expect(view?.upstreams.map((u) => [u.id, u.label, u.kind, u.modelCount])).toEqual([
      ["claude-code", "Claude Code", "subscription", 2],
      ["anthropic", "Anthropic API", "api", 1],
    ]);
    const [first, second] = view?.upstreams[0]?.accounts ?? [];
    expect(first).toEqual({
      ref: "8640a1b2c3d4e5f6",
      label: "one@example.test", // pii-ok: fake address
      status: "active",
      usage: {
        turns: 2,
        inputTokens: 300,
        outputTokens: 20,
        cacheReadTokens: 10,
        cacheWriteTokens: 2,
        totalTokens: 332,
        costUsd: 1,
      },
    });
    expect(second).toEqual({
      ref: "5820a1b2c3d4e5f6",
      label: "two@example.test", // pii-ok: fake address
      status: "cooling",
      retryAt: NOW + 60_000,
    });
    expect(view?.upstreams[1]?.accounts).toEqual([
      { ref: "0f0e0d0c0b0a0908", label: "Anthropic API key 1", status: "active" },
    ]);
    // The router's model ids are not repeated here.
    expect(JSON.stringify(view)).not.toContain("claude-haiku-5-5");
  });

  // Full-integration S6: the router's window lists the accounts no Arc account is derived from as "not named yet".
  it("marks each account an Arc account is derived from, and leaves the rest not named", () => {
    const view = readRouterAccounts("cliproxy", {
      getUpstreams: () => UPSTREAMS,
      getDerived: () => [
        {
          profileId: "cliproxy:a1",
          ref: "8640a1b2c3d4e5f6",
          prefix: "a1",
          type: "claude",
          disabledInRouter: false,
          models: ["claude-opus-5-5"],
        },
      ],
      readUsage: () => new Map(),
    });
    const accounts = view?.upstreams.flatMap((u) => u.accounts) ?? [];
    expect(accounts.map((a) => [a.ref, a.profileId ?? null])).toEqual([
      ["8640a1b2c3d4e5f6", "cliproxy:a1"],
      ["5820a1b2c3d4e5f6", null],
      ["0f0e0d0c0b0a0908", null],
    ]);
  });

  it("says which accounts without an Arc account Arc can name (A-1201-12)", () => {
    const base = {
      type: "claude",
      signIn: true,
      disabled: false,
      unavailable: false,
      requiresSignIn: false,
      quotaBlocked: false,
      cooldowns: [],
    };
    const view = readRouterAccounts("cliproxy", {
      getUpstreams: () => UPSTREAMS,
      getDerived: () => [
        {
          profileId: "cliproxy:a1",
          ref: "8640a1b2c3d4e5f6",
          prefix: "a1",
          type: "claude",
          disabledInRouter: false,
          models: ["claude-opus-5-5"],
        },
      ],
      getView: () => ({
        observedAt: NOW,
        accounts: [
          { ...base, ref: "8640a1b2c3d4e5f6", prefix: "a1", models: [{ id: "m" }, { id: "a1/m" }] },
          { ...base, ref: "5820a1b2c3d4e5f6", models: [{ id: "claude-opus-5-5" }] },
          { ...base, ref: "0f0e0d0c0b0a0908", models: [] },
        ],
      }),
      readUsage: () => new Map(),
    });
    const accounts = view?.upstreams.flatMap((u) => u.accounts) ?? [];
    expect(accounts.map((a) => [a.ref, a.nameState ?? null])).toEqual([
      ["8640a1b2c3d4e5f6", null],
      ["5820a1b2c3d4e5f6", "unnamed"],
      ["0f0e0d0c0b0a0908", "unknown"],
    ]);
  });

  it("reads every account as not named when the derived list can't be read", () => {
    const view = readRouterAccounts("cliproxy", {
      getUpstreams: () => UPSTREAMS,
      getDerived: () => {
        throw new Error("no store");
      },
      readUsage: () => new Map(),
    });
    expect(view?.upstreams.flatMap((u) => u.accounts).some((a) => "profileId" in a)).toBe(false);
  });

  it("is undefined, reading no usage, when nothing is declared for the router", () => {
    const readUsage = vi.fn();
    expect(readRouterAccounts("cliproxy", { getUpstreams: () => undefined, readUsage })).toBeUndefined();
    expect(readRouterAccounts("cliproxy", { getUpstreams: () => [], readUsage })).toBeUndefined();
    expect(readUsage).not.toHaveBeenCalled();
  });

  it("counts only a service's catalogued models, leaving out retired and unknown upstream ids", () => {
    // CLIProxyAPI's built-in Claude list: Opus 4 to 5.5 and the old Sonnets beside the current rows, plus an id Arc's
    // catalogue has never listed. Opus 5.5 (rev 248) and Sonnet 5.5 (rev 250) are superseded, so only Opus 5.6 and
    // Sonnet 5.6 count.
    const claude: RouterUpstream = {
      id: "claude-code",
      company: "anthropic",
      kind: "subscription",
      label: "Claude Code",
      accounts: [{ ref: "8640a1b2c3d4e5f6", label: "one@example.test", status: "active" }], // pii-ok: fake address
      models: [
        "claude-opus-4",
        "claude-opus-4-1",
        "claude-opus-4-5",
        "claude-opus-4-6",
        "claude-opus-4-7",
        "claude-opus-4-8",
        "claude-opus-5-5",
        "claude-opus-5-6",
        "claude-sonnet-4-5",
        "claude-sonnet-4-6",
        "claude-sonnet-5-5",
        "claude-sonnet-5-6",
        "claude-router-only-preview",
      ],
      source: "management",
    };
    const view = readRouterAccounts("cliproxy", { getUpstreams: () => [claude], readUsage: () => new Map() });
    expect(view?.upstreams[0]?.modelCount).toBe(2);
  });

  it("still lists the accounts when usage can't be read", () => {
    const view = readRouterAccounts("cliproxy", {
      getUpstreams: () => UPSTREAMS,
      readUsage: () => {
        throw new Error("usage.db is locked");
      },
    });
    expect(view?.upstreams[0]?.accounts.map((account) => account.label)).toEqual([
      "one@example.test", // pii-ok: fake address
      "two@example.test", // pii-ok: fake address
    ]);
    expect(view?.upstreams[0]?.accounts.some((account) => "usage" in account)).toBe(false);
  });
});
