/**
 * A refusal for a turn (an account off for other people's use, unattended use, or only when picked) is one info line
 * in the file log, so support can prove it without the turn's transcript. A loop asking again is rate-limited, and no
 * line ever carries the account's key.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock("../../logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../logging/subsystem.js")>()),
  createSubsystemLogger: () => logger,
}));

const { productionProviderAccessDeps, providerAccessStatus } = await import("./provider-access.js");
const { resetRefusalLogForTests } = await import("./refusal-log.js");

const OFF_KEY = "fixture-off-key-0123456789abcdef"; // secret-scan-ok: inert fixture
const OFF = { allowed: false, by: "operator", at: "2026-12-07T10:00:00.000Z" };
const OUTSIDER = { outside: true, unattended: false };

const held = {
  version: 1,
  profiles: { "brave:off": { type: "api_key", provider: "brave", key: OFF_KEY } },
  order: { brave: ["brave:off"] },
  othersUse: { "brave:off": OFF },
} as AuthProfileStore;

let clock = 1_000_000;
const deps = {
  ...productionProviderAccessDeps,
  authStore: () => held,
  providerRow: () => undefined,
  now: () => clock,
};

const refusedLines = () =>
  logger.info.mock.calls.map((call) => String(call[0])).filter((l) => l.includes("provider_access_refused_for_turn"));

describe("provider_access_refused_for_turn log", () => {
  beforeEach(() => {
    logger.debug.mockReset();
    logger.info.mockReset();
    resetRefusalLogForTests();
    clock = 1_000_000;
  });

  it("logs one info line naming the account, refusal, reason code, kind and turn, never the key", () => {
    expect(providerAccessStatus({ provider: "brave", kind: "web-search", turnContext: OUTSIDER }, deps)).toMatchObject({
      ok: false,
      reason: "not-for-others",
    });
    const lines = refusedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("provider=brave");
    expect(lines[0]).toContain("profile=brave:off");
    expect(lines[0]).toContain("refusal=not_for_others");
    expect(lines[0]).toContain("reason=not-for-others");
    expect(lines[0]).toContain("outside=true");
    expect(lines[0]).not.toContain(OFF_KEY);
    expect(logger.debug.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("refused_for_turn"))).toEqual([]);
  });

  it("rate-limits a loop to one line per window and reports the repeats on the next", () => {
    for (let i = 0; i < 50; i += 1) {
      providerAccessStatus({ provider: "brave", turnContext: OUTSIDER }, deps);
    }
    expect(refusedLines()).toHaveLength(1);
    clock += 10 * 60_000 + 1;
    providerAccessStatus({ provider: "brave", turnContext: OUTSIDER }, deps);
    const lines = refusedLines();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("repeats_since_last=49");
  });

  it("logs a different turn kind for the same account on its own line", () => {
    providerAccessStatus({ provider: "brave", turnContext: OUTSIDER }, deps);
    const unattended = { ...held, othersUse: undefined, unattendedUse: { "brave:off": OFF } } as AuthProfileStore;
    providerAccessStatus(
      { provider: "brave", turnContext: { outside: false, unattended: true } },
      { ...deps, authStore: () => unattended },
    );
    expect(refusedLines()).toHaveLength(2);
  });
});
