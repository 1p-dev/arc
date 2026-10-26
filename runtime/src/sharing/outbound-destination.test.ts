import { afterEach, describe, expect, it, vi } from "vitest";
import { a2aOutboundFetchPolicy, a2aOutboundRoute } from "../a2a/outbound-fetch.js";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../a2a/two-instance-test-mode.js";
import { shareOutboundDestination } from "./outbound-destination.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a share's addresses are person-approved, with the local network's reach (LOG.md 2026-10-26 22:50, F1)", () => {
  it("follows a roster or link name to the LAN and opens no loopback outside the two-instance test", () => {
    vi.stubEnv(A2A_TWO_INSTANCE_TEST_ENV, "");
    expect(shareOutboundDestination("https://1p.example")).toEqual({
      origin: "https://1p.example",
      personApprovedOrigin: true,
      personApprovedReach: "lan",
    });
    expect(a2aOutboundRoute(shareOutboundDestination("https://1p.example")).lookupFn).toBeTypeOf("function");
    expect(a2aOutboundFetchPolicy(shareOutboundDestination("https://127.0.0.1:8443")).allowedHostnames).toBeUndefined();
  });

  it("keeps the two-instance test's literal rule, which is how two instances on one box reach 127.0.0.1", () => {
    vi.stubEnv("PLAYER_ONE_TEST_HARNESS_PROVIDER", "1");
    vi.stubEnv(A2A_TWO_INSTANCE_TEST_ENV, "40000");
    expect(shareOutboundDestination("http://127.0.0.1:18789")).toEqual({
      origin: "http://127.0.0.1:18789",
      personApprovedOrigin: true,
    });
    expect(a2aOutboundFetchPolicy(shareOutboundDestination("http://127.0.0.1:18789")).allowedHostnames).toEqual([
      "127.0.0.1",
    ]);
  });
});
