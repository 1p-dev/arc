import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.resetModules();
});

const trash = vi.hoisted(() => ({ movePathToTrash: vi.fn(async (from: string) => `${from}.trashed`) }));
const configFile = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

import "./server-context.chrome-test-harness.js";
import { browserStopKey, trackBrowserStop } from "./browser-stops.js";
import * as chromeModule from "./chrome.js";
import type { RunningChrome } from "./chrome.js";
import { createBrowserProfilesService } from "./profiles-service.js";
import { createBrowserRouteContext } from "./server-context.js";
import { makeState } from "./server-context.remote-tab-ops.harness.js";
import { registerVisualBrowserBackend, resetVisualBrowserBackendsForTest } from "./visual-browser-registry.js";

vi.mock("./trash.js", () => trash);
vi.mock("./pw-ai.js", () => ({ closePlaywrightBrowserConnection: vi.fn(async () => {}) }));
vi.mock("../config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/mutate.js")>()),
  mutateConfigFile: async (mutator: (config: Record<string, unknown>) => unknown) => await mutator(configFile.current),
}));

/** A call that needs the browser arrives while an operation has its profile to itself. */

function runningChrome(pid: number): RunningChrome {
  return {
    pid,
    exe: { kind: "chromium", path: "/usr/bin/chromium" },
    userDataDir: "/tmp/player-one-test",
    cdpPort: 18801,
    startedAt: Date.now(),
    proc: new EventEmitter() as unknown as ChildProcessWithoutNullStreams,
  };
}

async function launchedWorkProfile() {
  vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(false);
  const launch = vi.mocked(chromeModule.launchPlayerOneChrome);
  launch.mockReset().mockResolvedValueOnce(runningChrome(123)).mockResolvedValueOnce(runningChrome(456));
  const state = makeState("player-one");
  state.resolved.profiles.work = { cdpPort: 18801, color: "#0066CC" };
  const ctx = createBrowserRouteContext({ getState: () => state });
  await ctx.forProfile("work").ensureBrowserAvailable();
  expect(launch).toHaveBeenCalledTimes(1);
  return { state, ctx, launch };
}

function heldTrash() {
  let finish!: () => void;
  trash.movePathToTrash.mockImplementationOnce(
    (from) =>
      new Promise<string>((resolve) => {
        finish = () => resolve(`${from}.trashed`);
      }),
  );
  return { finish: () => finish() };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

afterEach(() => {
  resetVisualBrowserBackendsForTest();
  vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(true);
  vi.clearAllMocks();
});

describe("a call made while the profile is taken", () => {
  it("does not launch during a reset until the profile's folder has been moved", async () => {
    const { ctx, launch } = await launchedWorkProfile();
    const trashing = heldTrash();
    const resetting = ctx.forProfile("work").resetProfile();
    const ensuring = ctx.forProfile("work").ensureBrowserAvailable();
    await expect.poll(() => trash.movePathToTrash.mock.calls.length).toBe(1);
    await settle();
    expect(launch).toHaveBeenCalledTimes(1);

    trashing.finish();
    await expect(resetting).resolves.toMatchObject({ moved: true });
    await ensuring;
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("is refused, and so is one queued behind it, when the profile is deleted meanwhile", async () => {
    const { state, ctx, launch } = await launchedWorkProfile();
    configFile.current = { browser: { defaultProfile: "player-one", profiles: { work: { cdpPort: 18801 } } } };
    const trashing = heldTrash();
    // They have their profile already, as calls that arrived just before the delete do.
    const early = [ctx.forProfile("work"), ctx.forProfile("work")];
    const deleting = createBrowserProfilesService(ctx).deleteProfile("work");
    await expect.poll(() => trash.movePathToTrash.mock.calls.length).toBe(1);
    // One at a time per browser: the second starts only once the delete is over.
    const refused = Promise.all(
      early.map((work) => expect(work.ensureBrowserAvailable()).rejects.toThrow(/Profile "work" was removed/)),
    );
    await settle();
    expect(launch).toHaveBeenCalledTimes(1);

    trashing.finish();
    await expect(deleting).resolves.toMatchObject({ deleted: true });
    await refused;
    expect(launch).toHaveBeenCalledTimes(1);
    expect(state.profiles.has("work")).toBe(false);
  });

  it("uses the visible window that took the profile, and launches nothing", async () => {
    const { ctx, launch } = await launchedWorkProfile();
    const work = ctx.forProfile("work");
    let windowUp!: () => void;
    const opening = trackBrowserStop(browserStopKey(work.profile), async () => {
      await work.stopRunningBrowser();
      await new Promise<void>((resolve) => {
        windowUp = resolve;
      });
      vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(true);
      registerVisualBrowserBackend("work", {
        mode: "local",
        noVncPort: 1,
        cdpUrl: work.profile.cdpUrl,
        downloadDir: "/tmp/player-one-test",
        onAutomationAttached: async () => {},
        stop: async () => {},
      });
    });
    const ensuring = work.ensureBrowserAvailable();
    await settle();
    expect(launch).toHaveBeenCalledTimes(1);

    windowUp();
    await opening;
    await ensuring;
    expect(launch).toHaveBeenCalledTimes(1);
  });
});
