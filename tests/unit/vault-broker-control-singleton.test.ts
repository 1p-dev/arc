/**
 * Characterisation pins for the vault broker control client's PROCESS-WIDE
 * IDENTITY -- `getVaultBrokerControl`, which no test named.
 *
 * Chunk 17, lane 17B. Written green against `plugin/src/vault-broker-control.ts`,
 * then repointed with it at `easyclaw/src/vault/broker-control.ts`.
 *
 * Why identity, and why now. This module holds ONE connection to the vault
 * broker's unix control socket, and it holds it in a module-scoped `let`. Boot
 * (`plugin/src/boot/init.ts`) calls `startVaultBrokerControl` with the real
 * logger and material projector; five other modules -- the artifact runner, the
 * provider vault runtime, `vault-exec-use` and the two vault tools -- later call
 * `getVaultBrokerControl()` with no options at all and expect the client boot
 * started. Two things follow, and both are pinned below because both are silent:
 *
 *  - the FIRST call constructs and every later call's options are ignored, so
 *    the order of those six callers decides whether the logger and the
 *    projector exist at all;
 *  - if the module is ever evaluated twice, boot starts one client and the
 *    tools get a second that nothing ever started -- no socket, every vault use
 *    failing closed. That is the 2026-08-23 incident's shape ("if the vault is
 *    not enabled, it's just as bad"), and it is why the move puts the slot on a
 *    global symbol with a two-graph proof beside the seam.
 *
 * `platform: "darwin"` keeps `start()` a no-op so no case touches a socket, and
 * an injected `service` keeps `getVaultService()` out of it.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getVaultBrokerControl,
  resetVaultBrokerControlForTests,
  startVaultBrokerControl,
  VaultBrokerControlClient,
} from "../../easyclaw/src/vault/broker-control.js";

const service = {} as never;

afterEach(() => {
  resetVaultBrokerControlForTests();
});

describe("getVaultBrokerControl: one client per process", () => {
  it("answers the same client every time", () => {
    const first = getVaultBrokerControl({ platform: "darwin", service });
    const second = getVaultBrokerControl();
    expect(second).toBe(first);
    expect(first).toBeInstanceOf(VaultBrokerControlClient);
  });

  /**
   * OBSERVED, and it is the sharp edge the six callers share: construction is
   * first-call-wins. A caller that passes a logger after someone else has
   * already constructed the client is silently ignored -- no warning, no error,
   * and the client it gets back is a working one, so nothing looks wrong.
   */
  it("ignores the options of every call after the first", () => {
    const firstLogger = { warn: vi.fn(), error: vi.fn() };
    const secondLogger = { warn: vi.fn(), error: vi.fn() };
    const first = getVaultBrokerControl({
      platform: "darwin",
      service,
      logger: firstLogger,
    });
    const second = getVaultBrokerControl({
      platform: "linux",
      service,
      logger: secondLogger,
      socketPath: "/tmp/never-used.sock",
    });
    expect(second).toBe(first);
    // The control: the second call's options would have changed behaviour had
    // they been honoured -- `platform: "linux"` alone would make start() try
    // the socket. It stays a darwin no-op.
    expect(startVaultBrokerControl({ platform: "linux", service })).toBeUndefined();
    expect(secondLogger.error).not.toHaveBeenCalled();
    expect(secondLogger.warn).not.toHaveBeenCalled();
  });

  it("starts the very client the later callers receive", () => {
    const started = getVaultBrokerControl({ platform: "darwin", service });
    const start = vi.spyOn(started, "start");
    startVaultBrokerControl();
    expect(start).toHaveBeenCalledTimes(1);
    expect(getVaultBrokerControl()).toBe(started);
  });

  it("constructs on the first startVaultBrokerControl when nothing has asked yet", () => {
    startVaultBrokerControl({ platform: "darwin", service });
    const client = getVaultBrokerControl();
    expect(client).toBeInstanceOf(VaultBrokerControlClient);
    // Same object again: start did not leave a second one behind.
    expect(getVaultBrokerControl()).toBe(client);
  });
});

describe("resetVaultBrokerControlForTests", () => {
  it("stops the client it clears", () => {
    const client = getVaultBrokerControl({ platform: "darwin", service });
    const stop = vi.spyOn(client, "stop");
    resetVaultBrokerControlForTests();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("hands out a fresh client afterwards", () => {
    const before = getVaultBrokerControl({ platform: "darwin", service });
    resetVaultBrokerControlForTests();
    const after = getVaultBrokerControl({ platform: "darwin", service });
    expect(after).not.toBe(before);
  });

  it("is safe when nothing was ever constructed", () => {
    resetVaultBrokerControlForTests();
    expect(() => resetVaultBrokerControlForTests()).not.toThrow();
  });
});
