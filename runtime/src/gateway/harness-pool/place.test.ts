import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPlacementDeps } from "../../agents/auth-profiles/place-session-account.js";
import { RecentPlacements } from "../../agents/auth-profiles/placement-recent.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { UsageWindow } from "../../infra/provider-usage.types.js";

const logged = vi.hoisted(() => ({ info: [] as string[], warn: [] as string[] }));

vi.mock("../../logging/subsystem.js", () => {
  const logger = {
    debug: () => {},
    info: (line: string) => logged.info.push(line),
    warn: (line: string) => logged.warn.push(line),
    error: () => {},
    child: () => logger,
  };
  return { createSubsystemLogger: () => logger };
});

const { placeHarnessAccount } = await import("./place.js");

// The harness placement log (`evt=harness-pool-placed`) carries the placer's reason and the candidates' readings, so a
// placement can be explained from the log alone, and writing it never costs the placement.

const NOW = Date.UTC(2026, 11, 18, 11, 13, 0);
const HOUR = 60 * 60 * 1000;
const D1 = "anthropic:via:cliproxy:a4";
const D3 = "anthropic:via:cliproxy:a5";
const MAX20 = { weight: 1, windows: ["5h", "Week"] } as const;

let tempDir = "";

beforeEach(() => {
  logged.info.length = 0;
  logged.warn.length = 0;
  tempDir = mkdtempSync(join(tmpdir(), "harness-place-log-"));
  setRoutingDbPathForTests(join(tempDir, "routing.db"));
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  rmSync(tempDir, { recursive: true, force: true });
});

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [D1]: { type: "api_key", provider: "anthropic", key: "via-a4" },
      [D3]: { type: "api_key", provider: "anthropic", key: "via-a5" },
    },
  };
}

function deps(readings: Record<string, UsageWindow[]>): Partial<SessionPlacementDeps> {
  return {
    usageOf: (id) => (readings[id] ? { windows: readings[id], fresh: true } : undefined),
    profileOf: () => MAX20,
    recent: new RecentPlacements(),
    requestRead: () => {},
  };
}

function place(readings: Record<string, UsageWindow[]>): string | undefined {
  return placeHarnessAccount({
    store: store(),
    provider: "anthropic",
    listed: [D1, D3],
    now: NOW,
    sessionKey: "agent:coder:acp:log",
    deps: deps(readings),
  });
}

describe("the harness placement log", () => {
  it("names the reason and each candidate's score, windows and week reset", () => {
    const placed = place({
      [D1]: [
        { label: "5h", usedPercent: 5, accountWide: true },
        { label: "Week", usedPercent: 93, resetAt: Date.UTC(2026, 11, 21, 7, 0, 0), accountWide: true },
      ],
      [D3]: [
        { label: "5h", usedPercent: 30, accountWide: true },
        { label: "Week", usedPercent: 2, resetAt: Date.UTC(2026, 11, 25, 3, 0, 0), accountWide: true },
      ],
    });
    expect(placed).toBe(D3);
    expect(logged.info).toEqual([
      `evt=harness-pool-placed session=agent:coder:acp:log provider=anthropic profile=${D3} reason=most-room ` +
        `candidates=${D3}(score=30,5h=30%,Week=2%@2026-12-25T03:00Z);${D1}(score=93,5h=5%,Week=93%@2026-12-21T07:00Z)`,
    ]);
  });

  it("still places, and logs, when a reading carries a reset time that is not a date", () => {
    const odd: UsageWindow[] = [
      { label: "5h", usedPercent: 10, resetAt: Number.NaN, accountWide: true },
      { label: "Week", usedPercent: 20, resetAt: Number.POSITIVE_INFINITY, accountWide: true },
    ];
    const placed = place({
      [D1]: odd,
      [D3]: [{ label: "5h", usedPercent: 50, resetAt: NOW + HOUR, accountWide: true }],
    });
    expect(placed).toBe(D1);
    expect(logged.warn).toEqual([]);
    expect(logged.info).toHaveLength(1);
    expect(logged.info[0]).toContain(`profile=${D1} reason=most-room candidates=${D1}(score=20,5h=10%,Week=20%);`);
  });
});
