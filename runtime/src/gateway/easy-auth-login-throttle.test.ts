import { afterEach, describe, expect, it } from "vitest";
import { createLoginThrottle, type LoginThrottle } from "./easy-auth-login-throttle.js";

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

describe("sign-in throttle: hashing slots", () => {
  let throttle: LoginThrottle;

  afterEach(() => {
    throttle.dispose();
  });

  function admit(clientIp: string, username = "admin") {
    const decision = throttle.admit({ clientIp, username });
    if (decision.kind !== "allowed") {
      throw new Error(`expected an admitted attempt, got ${decision.kind}`);
    }
    return decision.attempt;
  }

  it("starts a lone sign-in's check at once", async () => {
    throttle = createLoginThrottle();
    let started = false;
    const result = admit("198.51.100.20").verify(async () => {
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
      admit(`203.0.113.${index + 1}`).verify(async () => {
        started.push(index);
        await gate.promise;
      }),
    );
    await settle();
    expect(started).toEqual([0, 1]);

    expect(throttle.admit({ clientIp: "203.0.113.9", username: "admin" })).toEqual({ kind: "busy" });

    gates[0].resolve();
    await settle();
    expect(started).toEqual([0, 1, 2]);

    gates[1].resolve();
    gates[2].resolve();
    await Promise.all(runs);
    expect(throttle.admit({ clientIp: "203.0.113.9", username: "admin" }).kind).toBe("allowed");
  });

  it("frees the slot when the check throws", async () => {
    throttle = createLoginThrottle({ maxConcurrent: 1, maxQueued: 0 });
    await expect(
      admit("203.0.113.1").verify(async () => {
        throw new Error("store unavailable");
      }),
    ).rejects.toThrow("store unavailable");
    await expect(admit("203.0.113.2").verify(async () => "ok")).resolves.toBe("ok");
  });

  it("keys an account by its username case-insensitively, as the auth service does", () => {
    throttle = createLoginThrottle({ maxFailures: 2 });
    admit("203.0.113.1", "Admin");
    admit("203.0.113.1", "ADMIN");
    expect(throttle.admit({ clientIp: "203.0.113.1", username: "admin" }).kind).toBe("throttled");
    expect(throttle.admit({ clientIp: "203.0.113.1", username: "someone-else" }).kind).toBe("allowed");
  });

  it("does not exempt loopback, which a same-host tunnel makes every visitor look like", () => {
    throttle = createLoginThrottle({ maxFailures: 1 });
    admit("127.0.0.1");
    expect(throttle.admit({ clientIp: "127.0.0.1", username: "admin" }).kind).toBe("throttled");
  });
});
