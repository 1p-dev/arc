import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  reconcileSandboxUsersOnStartup,
  resetSandboxUsersGateForTests,
  scheduleSandboxUsersReconcileAfterBoot,
  waitForBootWindowToClear,
} from "./users-reconcile.js";

/**
 * Issue #669, defects 2 and 3.
 *
 * The sweep runs one `sudo sandbox-agent agent create` per sandboxed agent and
 * awaits each on the runtime's own event loop. Fired from `register()` it
 * overlapped the boot window in both directions: it competed with boot, and its
 * own wall time was inflated by boot, which is what made the span read 7.0 ->
 * 8.5 -> 9.0s across builds at a CONSTANT two agents.
 *
 * These pin the scheduling contract rather than a duration, because a duration
 * pin on a shared build box measures the box.
 */

const silent = () => ({ info: vi.fn(), warn: vi.fn() });

// The gate is a process-global singleton by design (it has to close across the
// plugin loader's second graph). Reopen it per case, or every case after the
// first would pass by returning early -- for the wrong reason.
beforeEach(() => {
  resetSandboxUsersGateForTests();
});

describe("the boot-window wait (#669)", () => {
  it("does not clear while the gateway is not ready", async () => {
    let ready = false;
    let cleared = false;
    const wait = waitForBootWindowToClear({
      isReady: () => ready,
      readyPollMs: 5,
      readyCapMs: 5_000,
      lagProbeMs: 1,
      quietSamples: 1,
      idleCapMs: 500,
    }).then((result) => {
      cleared = true;
      return result;
    });

    // Long enough for many poll ticks. Nothing may proceed on them.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(cleared, "the wait cleared before the gateway reported ready").toBe(false);

    ready = true;
    const result = await wait;
    expect(cleared).toBe(true);
    expect(result.reason).toBe("ready");
  });

  it("clears anyway when the ready cap expires -- a jail must not wait for ever", async () => {
    // The cap is the safety property. After a pod roll every sandboxed agent's
    // jail is dead until this sweep runs, so a boot that never reaches ready
    // must NOT mean a boot that never provisions.
    const result = await waitForBootWindowToClear({
      isReady: () => false,
      readyPollMs: 1,
      readyCapMs: 20,
      lagProbeMs: 1,
      quietSamples: 1,
      idleCapMs: 50,
    });
    expect(result.reason).toBe("ready-cap");
    expect(result.waitedMs).toBeGreaterThanOrEqual(20);
  });

  it("reads readiness off the process-global flag when no probe is injected", async () => {
    // The flag gateway-warmup.ts sets. Read off globalThis on purpose: this
    // module is evaluated a second time in the plugin loader's graph, and the
    // readiness fact is process-global.
    const g = globalThis as Record<string, unknown>;
    const before = g.__gatewayReady;
    try {
      g.__gatewayReady = true;
      const result = await waitForBootWindowToClear({
        readyPollMs: 1,
        readyCapMs: 5_000,
        lagProbeMs: 1,
        quietSamples: 1,
        idleCapMs: 500,
      });
      expect(result.reason).toBe("ready");
      // The control: with the flag down, the same call would have to hit the cap.
      g.__gatewayReady = false;
      const capped = await waitForBootWindowToClear({
        readyPollMs: 1,
        readyCapMs: 15,
        lagProbeMs: 1,
        quietSamples: 1,
        idleCapMs: 50,
      });
      expect(capped.reason).toBe("ready-cap");
    } finally {
      if (before === undefined) {
        delete g.__gatewayReady;
      } else {
        g.__gatewayReady = before;
      }
    }
  });
});

describe("the scheduled sweep (#669)", () => {
  it("shells out to nothing until the boot window has cleared", async () => {
    let release = () => {};
    const gateOpen = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ensureAgent = vi.fn(async () => {});
    const logger = silent();

    const run = scheduleSandboxUsersReconcileAfterBoot(logger, {
      ensureAgent,
      waitForBootWindow: async () => {
        await gateOpen;
        return { waitedMs: 1, reason: "ready" };
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ensureAgent, "the sweep started inside the boot window").not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();

    release();
    await run;
    // Whatever this host's config says, the sweep is now PAST the gate: it has
    // either warned (no config / no CLI) or run. Before the release it had done
    // neither, and that is the pin.
    expect(
      ensureAgent.mock.calls.length + logger.info.mock.calls.length + logger.warn.mock.calls.length,
      "the sweep never reached its body after the window cleared",
    ).toBeGreaterThan(0);
  });

  it("is scheduled once per process, across both module graphs' gate", async () => {
    // The scheduler shares the singleton gate with the sweep, so a second call
    // -- from any of the ~6 register() contexts, in either graph -- must not
    // wait a second time and must not sweep a second time.
    const ensureAgent = vi.fn(async () => {});
    const logger = silent();
    const waitForBootWindow = vi.fn(async () => ({ waitedMs: 0, reason: "ready" }));

    await scheduleSandboxUsersReconcileAfterBoot(logger, { ensureAgent, waitForBootWindow });
    const waitsAfterFirst = waitForBootWindow.mock.calls.length;

    await scheduleSandboxUsersReconcileAfterBoot(logger, { ensureAgent, waitForBootWindow });
    expect(waitForBootWindow.mock.calls.length).toBe(waitsAfterFirst);

    // ...and the un-deferred entry point stays gated too.
    const second = silent();
    await reconcileSandboxUsersOnStartup(second, { ensureAgent });
    expect(second.info).not.toHaveBeenCalled();
    expect(second.warn).not.toHaveBeenCalled();
  });
});

describe("the sweep stays serial (#669 defect 1, decided against)", () => {
  it("never has two `agent create` calls in flight", async () => {
    // The evidence is in the comment at the loop: useradd takes the
    // shadow-utils lock on /etc/passwd, and `sshd -t` validates every drop-in
    // in the directory, so a create part-way through its non-atomic drop-in
    // write can make a concurrent one roll back a jail it just provisioned.
    // runtime-principal.sh's cmd_ensure -- the sibling provisioner doing the
    // same class of work -- holds an exclusive flock across its whole body.
    const source = readFileSync(fileURLToPath(new URL("./users-reconcile.ts", import.meta.url)), "utf8");
    expect(source, "the sweep must not have gained a Promise.all / pool").not.toMatch(
      /Promise\.(all|allSettled|race)\s*\(/,
    );
    expect(source).toContain("SERIAL, deliberately");
    // The loop is a plain `for ... of` with an await in the body: one at a time.
    expect(source).toMatch(/for \(const agentId of agentIds\) \{[\s\S]*?await ensureAgent\(agentId\)/);
  });
});

describe("the boot call site (#669)", () => {
  it("schedules the sweep rather than firing it inside register()", () => {
    // The wiring pin. The sweep's own pins all pass while the call site still
    // races it against boot, which is the shape that hid #652.
    const install = readFileSync(
      fileURLToPath(new URL("../../gateway/player-one-registrations/install.ts", import.meta.url)),
      "utf8",
    );
    expect(install).toContain("scheduleSandboxUsersReconcileAfterBoot");
    expect(install.includes("reconcileSandboxUsersOnStartup"), "register() must not call the un-deferred sweep").toBe(
      false,
    );
    // And it must not be wrapped in bootTime: that prints `[boot] start` at
    // call time and is a pass-through once boot winds down, so it would
    // announce a span that had not begun and then never record it.
    expect(install).not.toMatch(/bootTime\("sandbox:reconcile-users"/);
  });
});
