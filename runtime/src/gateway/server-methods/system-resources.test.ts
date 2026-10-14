import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { __testing as browserRuntimeTesting } from "../../browser/resource-diagnostics-runtime.js";
import { __testing as browserResourceTesting } from "../../browser/resource-diagnostics.js";
import { CONFIG_DIR } from "../../utils.js";
import { systemResourcesHandlers } from "./system-resources.js";

afterEach(() => {
  browserResourceTesting.setDepsForTest(null);
  browserRuntimeTesting.setProfileStatusReaderForTest(null);
});

describe("system.resources.status browser diagnostics", () => {
  it("returns the shared safe managed-process aggregate", async () => {
    const userDataDir = path.join(CONFIG_DIR, "browser", "rpc", "user-data");
    browserResourceTesting.setDepsForTest({
      listChromeMcpSessions: (() => []) as never,
      listRecentBrowserSessionReleases: (() => []) as never,
      loadConfig: (() => ({
        browser: {
          defaultProfile: "rpc",
          profiles: {
            rpc: { cdpPort: 18801, color: "#123456" },
          },
        },
      })) as never,
      readBrowserProcessSnapshot: (() => ({
        available: true,
        processes: [
          {
            pid: 301,
            cmdline: ["chromium", `--user-data-dir=${userDataDir}`],
            rssAnonBytes: 7 * 1024 ** 2,
          },
        ],
      })) as never,
    });
    browserRuntimeTesting.setProfileStatusReaderForTest(async () => [
      {
        name: "rpc",
        transport: "cdp",
        cdpPort: 18801,
        cdpUrl: "http://127.0.0.1:18801",
        color: "#123456",
        driver: "player-one",
        running: true,
        tabCount: 3,
        isDefault: true,
        isRemote: false,
      },
    ]);
    let payload: Record<string, unknown> | undefined;

    await systemResourcesHandlers["system.resources.status"]({
      params: {},
      context: { chatAbortControllers: new Map() },
      respond: (ok: boolean, result?: unknown) => {
        expect(ok).toBe(true);
        payload = result as Record<string, unknown>;
      },
    } as never);

    expect(payload?.browser).toMatchObject({
      sessions: [],
      recentReleases: [],
      profiles: [
        {
          profile: "rpc",
          transport: "cdp",
          processCount: 1,
          state: "running",
          connectionCount: 0,
          activeCalls: 0,
          idleMs: null,
          tabCount: 3,
        },
      ],
      processes: { available: true, count: 1, privateBytes: 7 * 1024 ** 2, measuredCount: 1 },
    });
    const wire = JSON.stringify(payload?.browser);
    expect(wire).not.toContain("userDataDir");
    expect(wire).not.toContain(userDataDir);
  });
});
