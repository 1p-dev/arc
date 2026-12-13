import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LOGIN_THROTTLE_MODE,
  LOGIN_MAX_QUEUED_VERIFICATIONS,
  createDeviceExchangeThrottle,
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
  it("reads off, warn and enforce, and defaults unset or unrecognised values to enforce", () => {
    expect(DEFAULT_LOGIN_THROTTLE_MODE).toBe("enforce");
    expect(parseLoginThrottleMode("off")).toBe("off");
    expect(parseLoginThrottleMode(" Enforce ")).toBe("enforce");
    expect(parseLoginThrottleMode("warn")).toBe("warn");
    expect(parseLoginThrottleMode(undefined)).toBe("enforce");
    expect(parseLoginThrottleMode("on")).toBe("enforce");
  });
});

describe("login throttle keyed account hash", () => {
  it("uses a keyed hash rather than plain SHA-256 and varies across secrets", () => {
    const plainSha256 = createHash("sha256").update("admin").digest("hex").slice(0, 16);
    const first = createLoginThrottle({ accountHashSecret: "install-secret-a" }); // secret-scan-ok: test fixture
    const firstRepeat = createLoginThrottle({ accountHashSecret: "install-secret-a" }); // secret-scan-ok: test fixture
    const second = createLoginThrottle({ accountHashSecret: "install-secret-b" }); // secret-scan-ok: test fixture
    const randomA = createLoginThrottle();
    const randomB = createLoginThrottle();
    try {
      expect(first.hashAccount("admin")).toMatch(/^[0-9a-f]{16}$/);
      expect(first.hashAccount("admin")).not.toBe(plainSha256);
      expect(first.hashAccount("Admin")).toBe(firstRepeat.hashAccount("ADMIN"));
      expect(first.hashAccount("admin")).not.toBe(second.hashAccount("admin"));
      expect(randomA.hashAccount("admin")).not.toBe(plainSha256);
      expect(randomA.hashAccount("admin")).not.toBe(randomB.hashAccount("admin"));
    } finally {
      first.dispose();
      firstRepeat.dispose();
      second.dispose();
      randomA.dispose();
      randomB.dispose();
    }
  });
});

describe("device-exchange throttle", () => {
  it("locks out after repeated failures on direct and trusted-proxy addresses without penalising pending polls", () => {
    const lines: string[] = [];
    const exchange = createDeviceExchangeThrottle({
      maxFailures: 3,
      maxRequests: 20,
      log: (line) => lines.push(line),
    });
    try {
      const attacker: LoginClient = { address: "203.0.113.9", via: "direct" };
      const phone: LoginClient = { address: "198.51.100.4", via: "trusted-proxy" };

      // Legitimate phone QR polling (202 pending) never trips the failure lockout.
      for (let i = 0; i < 6; i += 1) {
        const d = exchange.admit({ client: phone });
        expect(d.kind).toBe("allowed");
        if (d.kind === "allowed") {
          d.attempt.pending();
        }
      }

      // Three failures lock out the offending IP only.
      for (let i = 0; i < 3; i += 1) {
        const d = exchange.admit({ client: attacker });
        expect(d.kind).toBe("allowed");
        if (d.kind === "allowed") {
          d.attempt.failed();
        }
      }
      expect(exchange.admit({ client: attacker })).toMatchObject({ kind: "throttled", reason: "failures" });
      expect(exchange.admit({ client: phone }).kind).toBe("allowed");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("device-exchange rate limited");
      expect(lines[0]).not.toContain("203.0.113.9");
    } finally {
      exchange.dispose();
    }
  });

  it("caps non-pending request rate per IP, skips pending polls for two concurrent pollers over two minutes, and spares loopback and untrusted-proxy", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const lines: string[] = [];
    const exchange = createDeviceExchangeThrottle({
      maxRequests: 3,
      maxFailures: 10,
      log: (line) => lines.push(line),
    });
    const defaultExchange = createDeviceExchangeThrottle();
    try {
      // Two concurrent phones polling every 2s from one address over 2 minutes (~120 polls)
      // never trip the default 60/min request bucket or the failure bucket.
      const sharedOffice: LoginClient = { address: "198.51.100.42", via: "direct" };
      const start = Date.now();
      for (let tick = 0; tick < 60; tick += 1) {
        vi.setSystemTime(start + tick * 2_000);
        for (let phone = 0; phone < 2; phone += 1) {
          const decision = defaultExchange.admit({ client: sharedOffice });
          expect(decision.kind).toBe("allowed");
          if (decision.kind === "allowed") {
            decision.attempt.pending();
          }
        }
      }

      // Non-pending outcomes (e.g. repeated completed/failed exchanges) still trip maxRequests.
      const attacker: LoginClient = { address: "203.0.113.10", via: "direct" };
      for (let i = 0; i < 3; i += 1) {
        const d = exchange.admit({ client: attacker });
        expect(d.kind).toBe("allowed");
        if (d.kind === "allowed") {
          d.attempt.succeeded();
        }
      }
      expect(exchange.admit({ client: attacker })).toMatchObject({ kind: "throttled", reason: "rate" });

      // Loopback and untrusted-proxy never lock out shared tunnels/proxies.
      const loopback: LoginClient = { address: "127.0.0.1", via: "loopback" };
      const untrusted: LoginClient = { address: "10.0.0.5", via: "untrusted-proxy" };
      for (let i = 0; i < 5; i += 1) {
        const lb = exchange.admit({ client: loopback });
        expect(lb.kind).toBe("allowed");
        if (lb.kind === "allowed") {
          lb.attempt.failed();
        }
        const up = exchange.admit({ client: untrusted });
        expect(up.kind).toBe("allowed");
        if (up.kind === "allowed") {
          up.attempt.failed();
        }
      }
    } finally {
      defaultExchange.dispose();
      exchange.dispose();
      vi.useRealTimers();
    }
  });
});
