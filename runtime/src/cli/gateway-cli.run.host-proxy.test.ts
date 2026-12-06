/**
 * The gateway installs the host's proxy dispatcher once, at boot, before the
 * config is read (#14 security review). Without it a proactive OAuth refresh
 * on a host behind a mandatory proxy went direct until the first run or login
 * installed the dispatcher. Only the host's environment decides it: a proxy
 * named in the config's env block never reaches the dispatcher.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { type Dispatcher, EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, clearConfigSnapshotCache } from "../config/io.js";
import { innerDispatcherOf } from "../infra/net/bound-credential-guard.js";
import { resetGlobalUndiciStreamTimeoutsForTests } from "../infra/net/undici-global-dispatcher.js";
import { withEnvAsync } from "../test-utils/env.js";

const boot = vi.hoisted(() => ({
  atFirstConfigRead: undefined as unknown,
  atServerStart: undefined as unknown,
  httpsProxyAtServerStart: undefined as string | undefined,
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...original,
    readGatewayBootConfigSnapshot: async () => {
      boot.atFirstConfigRead = getGlobalDispatcher();
      return await original.readGatewayBootConfigSnapshot();
    },
  };
});

vi.mock("../gateway/server.js", () => ({
  startGatewayServer: async () => {
    boot.atServerStart = getGlobalDispatcher();
    boot.httpsProxyAtServerStart = process.env.HTTPS_PROXY;
    throw new Error("stop after the boot dispatcher fixture");
  },
}));

vi.mock("./gateway-cli/run-loop.js", () => ({
  runGatewayLoop: async (params: { start: () => Promise<unknown> }) => {
    await params.start();
  },
}));

vi.mock("../runtime.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../runtime.js")>();
  return {
    ...original,
    defaultRuntime: {
      ...original.defaultRuntime,
      error: () => undefined,
      exit: (code: number): never => {
        throw new Error(`__exit__:${code}`);
      },
    },
  };
});

import { addGatewayRunCommand } from "./gateway-cli/run.js";

/** Every proxy name undici or the dispatcher reads, cleared so the developer's shell decides nothing. */
const NO_HOST_PROXY = {
  HTTPS_PROXY: undefined,
  https_proxy: undefined,
  HTTP_PROXY: undefined,
  http_proxy: undefined,
  ALL_PROXY: undefined,
  all_proxy: undefined,
  NO_PROXY: undefined,
  no_proxy: undefined,
};

describe("gateway boot proxy dispatcher", () => {
  let original: Dispatcher;
  let root = "";

  beforeEach(async () => {
    original = getGlobalDispatcher();
    resetGlobalUndiciStreamTimeoutsForTests();
    boot.atFirstConfigRead = undefined;
    boot.atServerStart = undefined;
    boot.httpsProxyAtServerStart = undefined;
    clearConfigCache();
    clearConfigSnapshotCache();
    root = await fs.mkdtemp(path.join(os.tmpdir(), "gateway-boot-proxy-"));
  });

  afterEach(async () => {
    setGlobalDispatcher(original);
    resetGlobalUndiciStreamTimeoutsForTests();
    clearConfigCache();
    clearConfigSnapshotCache();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function bootGateway(hostEnv: Record<string, string | undefined>): Promise<void> {
    const configPath = path.join(root, "1p.json");
    const config = {
      gateway: { auth: { mode: "none" }, bind: "loopback", mode: "local", port: 18993 },
      // Refused by the config env block: never the dispatcher's to read.
      env: { vars: { HTTPS_PROXY: "http://127.0.0.1:8" } },
    };
    await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
    await withEnvAsync(
      {
        ...NO_HOST_PROXY,
        ...hostEnv,
        PLAYER_ONE_CONFIG_PATH: configPath,
        PLAYER_ONE_CONFIG_RECOVERY: undefined,
        PLAYER_ONE_STATE_DIR: root,
        PLAYER_ONE_TEST_FAST: "1",
        VITEST: "true",
      },
      async () => {
        const command = new Command("gateway");
        command.exitOverride();
        addGatewayRunCommand(command);
        await expect(command.parseAsync([], { from: "user" })).rejects.toThrow("__exit__:1");
      },
    );
  }

  it("installs the host's proxy before the first config read, so the server starts behind it", async () => {
    await bootGateway({ HTTPS_PROXY: "http://127.0.0.1:9" });

    expect(innerDispatcherOf(boot.atFirstConfigRead)).toBeInstanceOf(EnvHttpProxyAgent);
    expect(innerDispatcherOf(boot.atServerStart)).toBeInstanceOf(EnvHttpProxyAgent);
    // The bound-credential guard sits in front of it (T-1206).
    expect(boot.atServerStart).not.toBe(innerDispatcherOf(boot.atServerStart));
  });

  it("leaves the dispatcher alone when only the config's env block names a proxy", async () => {
    await bootGateway({});

    expect(boot.httpsProxyAtServerStart).toBeUndefined();
    // The dispatcher is the one the process had, with only the bound-credential guard in front of it (T-1206).
    expect(innerDispatcherOf(boot.atServerStart)).toBe(original);
  });
});
