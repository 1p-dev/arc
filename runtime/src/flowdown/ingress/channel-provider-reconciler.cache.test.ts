import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearOperatorChannelAdapters, registerOperatorChannelAdapter } from "../../channels/operator/registry.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { listFlowProvidersByManagedBy } from "../store/provider-registry.js";
import { reconcileChannelProvidersOnce } from "./channel-provider-reconciler.js";

let tmpDir: string;
let configPath: string;
let prevConfigPath: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "reconciler-cache-"));
  configPath = path.join(tmpDir, "1p.json");
  prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearOperatorChannelAdapters();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  if (prevConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("channel-provider-reconciler skips unchanged 60 s ticks", () => {
  it("skips 1p.json read and upserts when config and adapters are unchanged, and re-runs on change", () => {
    let adapterLive = true;
    registerOperatorChannelAdapter({
      id: "telegram",
      label: "Telegram",
      enabled: () => adapterLive,
      send: async () => undefined,
    } as never);
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        channels: {
          telegram: {
            accounts: {
              bot1: { enabled: true },
            },
          },
        },
      }),
      "utf-8",
    );

    reconcileChannelProvidersOnce();
    const initial = listFlowProvidersByManagedBy("channel-adapter");
    expect(initial).toHaveLength(1);
    expect(initial[0]?.state).toBe("active");

    const readSpy = vi.spyOn(fs, "readFileSync");
    reconcileChannelProvidersOnce();
    expect(readSpy).not.toHaveBeenCalled();

    // Flipping adapter enabled state triggers a fresh reconcile.
    adapterLive = false;
    reconcileChannelProvidersOnce();
    expect(readSpy).toHaveBeenCalledTimes(1);
    const afterFlip = listFlowProvidersByManagedBy("channel-adapter");
    expect(afterFlip[0]?.state).toBe("active");

    // Steady-state tick again skips read.
    readSpy.mockClear();
    reconcileChannelProvidersOnce();
    expect(readSpy).not.toHaveBeenCalled();

    // Editing 1p.json triggers a fresh reconcile.
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        channels: {
          telegram: {
            accounts: {
              bot1: { enabled: false },
            },
          },
        },
      }),
      "utf-8",
    );
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(configPath, future, future);
    reconcileChannelProvidersOnce();
    expect(readSpy).toHaveBeenCalledTimes(1);
    const afterEdit = listFlowProvidersByManagedBy("channel-adapter");
    expect(afterEdit[0]?.state).toBe("disabled");
  });
});
