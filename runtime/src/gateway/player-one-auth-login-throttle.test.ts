import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  LOGIN_MAX_QUEUED_VERIFICATIONS,
  createLoginThrottle,
  parseLoginThrottleMode,
  resolveLoginClient,
  type LoginClient,
  type LoginThrottle,
} from "./player-one-auth-login-throttle.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
}

const direct = (address: string): LoginClient => ({ address, via: "direct" });

describe("sign-in throttle: hashing slots", () => {
  let throttle: LoginThrottle;

  afterEach(() => {
    throttle.dispose();
  });

  function admit(client: LoginClient, username = "admin") {
    const decision = throttle.admit({ client, username });
    if (decision.kind !== "allowed") {
      throw new Error(`expected an admitted attempt, got ${decision.kind}`);
    }
    return decision.attempt;
  }

  it("starts a lone sign-in's check at once", async () => {
    throttle = createLoginThrottle();
    let started = false;
    const result = admit(direct("198.51.100.20")).verify(async () => {
      started = true;
      return "checked";
    });
    await settle();
    expect(started).toBe(true);
    await expect(result).resolves.toBe("checked");
  });

  it("hashes at most two at once, starts the next as one finishes, and turns new ones away past the queue", async () => {
    throttle = createLoginThrottle({ maxConcurrent: 2, maxQueued: 1 });
    const gates = [deferred(), deferred(), deferred()];
    const started: number[] = [];
    const runs = gates.map((gate, index) =>
      admit(direct(`203.0.113.${index + 1}`)).verify(async () => {
        started.push(index);
        await gate.promise;
      }),
    );
    await settle();
    expect(started).toEqual([0, 1]);

    expect(throttle.admit({ client: direct("203.0.113.9"), username: "admin" })).toEqual({ kind: "busy" });

    gates[0].resolve();
    await settle();
    expect(started).toEqual([0, 1, 2]);

    gates[1].resolve();
    gates[2].resolve();
    await Promise.all(runs);
    expect(throttle.admit({ client: direct("203.0.113.9"), username: "admin" }).kind).toBe("allowed");
  });

  it("queues a burst of genuine sign-ins rather than turning any away", () => {
    throttle = createLoginThrottle();
    const decisions = Array.from({ length: 200 }, (_, i) =>
      throttle.admit({ client: direct(`198.51.100.${i % 250}`), username: `person-${i}` }),
    );
    for (const decision of decisions) {
      expect(decision.kind).toBe("allowed");
      if (decision.kind === "allowed") {
        void decision.attempt.verify(() => new Promise(() => {}));
      }
    }
    expect(LOGIN_MAX_QUEUED_VERIFICATIONS).toBe(256);
  });

  it("frees the slot when the check throws", async () => {
    throttle = createLoginThrottle({ maxConcurrent: 1, maxQueued: 0 });
    await expect(
      admit(direct("203.0.113.1")).verify(async () => {
        throw new Error("store unavailable");
      }),
    ).rejects.toThrow("store unavailable");
    await expect(admit(direct("203.0.113.2")).verify(async () => "ok")).resolves.toBe("ok");
  });

  it("keys an account by its username case-insensitively, as the auth service does", () => {
    throttle = createLoginThrottle({ mode: "enforce", maxFailures: 2, log: () => {} });
    admit(direct("203.0.113.1"), "Admin").failed();
    admit(direct("203.0.113.1"), "ADMIN").failed();
    expect(throttle.admit({ client: direct("203.0.113.1"), username: "admin" }).kind).toBe("throttled");
    expect(throttle.admit({ client: direct("203.0.113.1"), username: "someone-else" }).kind).toBe("allowed");
  });

  it("enforces only on addresses seen directly or named by a trusted proxy", () => {
    throttle = createLoginThrottle({ mode: "enforce", maxFailures: 1, log: () => {} });
    const clients: LoginClient[] = [
      { address: "127.0.0.1", via: "loopback" },
      { address: "10.0.0.5", via: "untrusted-proxy" },
      { address: undefined, via: "untrusted-proxy" },
      { address: "203.0.113.1", via: "trusted-proxy" },
      direct("203.0.113.2"),
    ];
    for (const client of clients) {
      admit(client).failed();
    }
    const kinds = clients.map((client) => throttle.admit({ client, username: "admin" }).kind);
    expect(kinds).toEqual(["allowed", "allowed", "allowed", "throttled", "throttled"]);
  });

  it("logs a limit once, until it lapses, whatever the attempts after it", () => {
    const lines: string[] = [];
    throttle = createLoginThrottle({ mode: "warn", maxFailures: 3, log: (line) => lines.push(line) });
    for (let i = 0; i < 20; i += 1) {
      admit({ address: "127.0.0.1", via: "loopback" }).failed();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("via loopback");
    expect(lines[0]).not.toContain("127.0.0.1");
  });
});

describe("resolveLoginClient", () => {
  function request(remoteAddress: string | undefined, headers: Record<string, string> = {}): IncomingMessage {
    return { socket: { remoteAddress }, headers } as unknown as IncomingMessage;
  }
  const trusted = { trustedProxies: ["10.0.0.0/8"] };

  it("says how the address was learned", () => {
    expect(resolveLoginClient(request("203.0.113.7"), trusted)).toEqual({ address: "203.0.113.7", via: "direct" });
    expect(resolveLoginClient(request("127.0.0.1"), trusted)).toEqual({ address: "127.0.0.1", via: "loopback" });
    expect(resolveLoginClient(request("10.0.0.5", { "x-forwarded-for": "203.0.113.7" }), trusted)).toEqual({
      address: "203.0.113.7",
      via: "trusted-proxy",
    });
    // A trusted proxy that did not say who the visitor is.
    expect(resolveLoginClient(request("10.0.0.5"), trusted)).toEqual({ address: "10.0.0.5", via: "untrusted-proxy" });
    // A proxy the gateway does not trust: its forwarding header is not believed.
    expect(resolveLoginClient(request("192.0.2.50", { "x-forwarded-for": "203.0.113.7" }), trusted)).toEqual({
      address: "192.0.2.50",
      via: "untrusted-proxy",
    });
    // A same-host tunnel forwarding for a visitor is still loopback.
    expect(resolveLoginClient(request("127.0.0.1", { "x-forwarded-for": "203.0.113.7" }), trusted).via).toBe(
      "loopback",
    );
    expect(resolveLoginClient(request(undefined), trusted)).toEqual({ address: undefined, via: "untrusted-proxy" });
  });

  it("trusts no proxy unless told to", () => {
    expect(resolveLoginClient(request("10.0.0.5", { "x-forwarded-for": "203.0.113.7" })).via).toBe("untrusted-proxy");
  });
});

describe("parseLoginThrottleMode", () => {
  it("reads off, warn and enforce, and anything else as warn", () => {
    expect(parseLoginThrottleMode("off")).toBe("off");
    expect(parseLoginThrottleMode(" Enforce ")).toBe("enforce");
    expect(parseLoginThrottleMode("warn")).toBe("warn");
    expect(parseLoginThrottleMode(undefined)).toBe("warn");
    expect(parseLoginThrottleMode("on")).toBe("warn");
  });
});
