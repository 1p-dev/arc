import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { resolvePlayerOneConfigPath } from "../canon/paths.js";
import { isEventLoopMonitorRunning } from "../infra/event-loop-monitor.js";
import { DENIED_TOOLS } from "./player-one-registrations/tool-deny.js";
import { getFreePort, installGatewayTestHooks, startGatewayServer } from "./test-helpers.js";

/**
 * The gateway's close owns the background config writers its boot starts
 * (`gateway/boot-jobs.ts`). Until 2026-10-19 it did not: `tools-denied` from a
 * test's boot finished after that test had closed its gateway and created the
 * next test's config, which the harness had just wiped (v4.0.9 battery,
 * `server.reload.test.ts`).
 *
 * Driven through the real full boot and the real writer, held at its door: the
 * writer must get the gateway's signal, close must not return while it is held,
 * and once released it must stop without writing, before close returns.
 * `server-close.test.ts` pins the wait itself against stub subsystems.
 */

const gate = vi.hoisted(() => {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let enter: (signal: AbortSignal | undefined) => void = () => {};
  const entered = new Promise<AbortSignal | undefined>((resolve) => {
    enter = resolve;
  });
  return { release, released, enter, entered, events: [] as string[] };
});

vi.mock("./player-one-registrations/tool-deny.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./player-one-registrations/tool-deny.js")>();
  return {
    ...actual,
    ensureToolsDenied: async (log: Parameters<typeof actual.ensureToolsDenied>[0], signal?: AbortSignal) => {
      gate.enter(signal);
      await gate.released;
      try {
        await actual.ensureToolsDenied(log, signal);
        gate.events.push("writer-finished");
      } catch (error) {
        gate.events.push(signal?.aborted ? "writer-stopped" : "writer-failed");
        throw error;
      }
    },
  };
});

// Full boot: the Player One boot sequence and its registrations, which start
// the writers, are what the minimal boot skips.
installGatewayTestHooks({ minimalGateway: false });

/** What is at the config path: absent, or its exact bytes. */
function configState(): string | null {
  try {
    return fs.readFileSync(resolvePlayerOneConfigPath(), "utf-8");
  } catch {
    return null;
  }
}

describe("gateway close and its boot's background writers", () => {
  it("does not return while a boot writer is held, and the writer it stopped leaves the config untouched", async () => {
    const server = await startGatewayServer(await getFreePort());
    // tools-denied is registered once per process, by the first full boot,
    // which is this one.
    const signal = await gate.entered;
    expect(signal, "the writer was started without the gateway's close signal").toBeDefined();
    const before = configState();

    let returned = false;
    const closing = server.close().then(() => {
      returned = true;
      gate.events.push("close-returned");
    });
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    // Long enough for a close that did not wait to have finished its teardown.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(returned).toBe(false);

    gate.release();
    await closing;

    expect(gate.events).toEqual(["writer-stopped", "close-returned"]);
    expect(isEventLoopMonitorRunning()).toBe(false);
    const after = configState();
    expect(after).toBe(before);
    const denied = after === null ? [] : ((JSON.parse(after) as { tools?: { deny?: string[] } }).tools?.deny ?? []);
    for (const tool of DENIED_TOOLS) {
      expect(denied).not.toContain(tool);
    }
    // And nothing of that boot's lands later.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(configState()).toBe(after);
  });
});
