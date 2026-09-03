import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createSudoInstall,
  ensureSandboxCliCurrent,
} from "../../runtime/src/agents/sandbox/cli-install.js";

/**
 * CHUNK 13 PIN -- the boot-time sandbox CLI reconcile, which had no test.
 *
 * It runs on every boot and, when it decides the host copy is stale, shells out
 * to `sudo`. Two properties are worth holding down, and the module's own
 * docblock asserts both as guarantees rather than as tested behaviour:
 *
 *  - hash-equal is a no-op BEFORE any sudo is attempted. That is the case on
 *    every freshly built container, i.e. almost every boot. A regression here
 *    would put a sudo on the boot path of every pod in the fleet, and would
 *    look like nothing at all on a host where sudo happens to work.
 *  - a host without non-interactive sudo must not fail boot. The hardened
 *    container is the case that matters, and it must degrade to a warning.
 *
 * `deps` exists for exactly this: the target path and the install call are the
 * two absolute host facts that make the module untestable otherwise. Boot
 * passes neither, so the defaults are the shipped behaviour.
 */

let dir = "";
const log = { info: vi.fn(), warn: vi.fn() };

/** The real bundled script, resolved the way the module resolves it. */
const BUNDLED = path.join(process.cwd(), "..", "runtime", "scripts", "sandbox-agent.sh");

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-cli-"));
  log.info.mockReset();
  log.warn.mockReset();
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("the sandbox CLI reconcile", () => {
  it("attempts NO install when the installed copy already matches", async () => {
    // The common case. `install` throwing is the assertion: if the guard ever
    // stops returning early, this fails loudly instead of silently shelling out.
    const target = path.join(dir, "sandbox-agent");
    await fs.copyFile(BUNDLED, target);
    const install = vi.fn(async () => {
      throw new Error("install must not be called when the hashes match");
    });

    await expect(
      ensureSandboxCliCurrent(log, { targetPath: target, install }),
    ).resolves.toBe("current");
    expect(install).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("installs when the host copy is missing", async () => {
    const target = path.join(dir, "absent", "sandbox-agent");
    const install = vi.fn(async (from: string, to: string) => {
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.copyFile(from, to);
    });

    await expect(
      ensureSandboxCliCurrent(log, { targetPath: target, install }),
    ).resolves.toBe("installed");
    expect(install).toHaveBeenCalledWith(BUNDLED, target);
    expect(log.info.mock.calls[0]?.[0]).toContain("installed");
  });

  it("installs when the host copy is stale, and says updated rather than installed", async () => {
    const target = path.join(dir, "sandbox-agent");
    await fs.writeFile(target, "#!/bin/sh\n# an old version\n");
    const install = vi.fn(async (from: string, to: string) => {
      await fs.copyFile(from, to);
    });

    await expect(
      ensureSandboxCliCurrent(log, { targetPath: target, install }),
    ).resolves.toBe("installed");
    expect(log.info.mock.calls[0]?.[0]).toContain("updated");
  });

  it("degrades to a warning when the install fails, and never throws", async () => {
    // The hardened container: no non-interactive sudo. Boot must survive it.
    const target = path.join(dir, "sandbox-agent");
    await fs.writeFile(target, "stale");
    const install = vi.fn(async () => {
      throw new Error("sudo: a password is required");
    });

    await expect(
      ensureSandboxCliCurrent(log, { targetPath: target, install }),
    ).resolves.toBe("failed");
    expect(log.warn.mock.calls[0]?.[0]).toContain("stale");
    expect(log.warn.mock.calls[0]?.[0]).toContain("sudo");
  });

  it("says missing rather than stale when there was no host copy to update", async () => {
    // The two warnings read differently on purpose: a missing CLI means
    // provisioning hard-fails, a stale one means it silently uses the old one.
    const install = vi.fn(async () => {
      throw new Error("nope");
    });
    await ensureSandboxCliCurrent(log, {
      targetPath: path.join(dir, "never-existed"),
      install,
    });
    expect(log.warn.mock.calls[0]?.[0]).toContain("missing");
  });

  it("works without a logger at all", async () => {
    const target = path.join(dir, "sandbox-agent");
    await fs.copyFile(BUNDLED, target);
    await expect(ensureSandboxCliCurrent(undefined, { targetPath: target })).resolves.toBe(
      "current",
    );
  });
});

/**
 * #669 FOLLOW-UP -- every outcome says so, and the shipped copy is the one it
 * compares against.
 *
 * The reconcile is a boot step whose two commonest answers wrote nothing to the
 * log. "current" was silent by design; "unavailable" was silent by accident,
 * and that is the one that mattered: when the plugin bundle retired, the script
 * stopped travelling with the deploy, the resolver stopped finding it, and mai
 * kept an Aug-19 CLI under a 2026-09 runtime with no line anywhere saying the
 * reconcile had given up. A silent no-op and a working reconcile are
 * indistinguishable in a journal, so neither is now silent.
 *
 * `moduleDir` is the seam these need: it is where the search for the shipped
 * copy starts, which in a built runtime is the package's own `dist/`. Boot
 * passes nothing and gets this module's directory, so the default is still the
 * shipped behaviour.
 */
describe.skipIf(process.platform !== "linux")("what the reconcile says it did", () => {
  /** A package-shaped tree: the CLI beside the module, the way dist/ ships. */
  async function shipped(text: string): Promise<string> {
    const distDir = path.join(dir, "dist");
    await fs.mkdir(distDir, { recursive: true });
    await fs.writeFile(path.join(distDir, "sandbox-agent.sh"), text);
    return distDir;
  }

  it("updates from the SHIPPED copy when the host copy differs, and logs it", async () => {
    // The exact shape of the live defect, inverted: a package that carries the
    // CLI, next to a host copy from an older build.
    const moduleDir = await shipped("#!/usr/bin/env bash\n# the build's CLI\n");
    const target = path.join(dir, "sandbox-agent");
    await fs.writeFile(target, "#!/bin/sh\n# an old version\n");
    const install = vi.fn(async (from: string, to: string) => {
      await fs.copyFile(from, to);
    });

    await expect(
      ensureSandboxCliCurrent(log, { moduleDir, targetPath: target, install }),
    ).resolves.toBe("installed");
    expect(install).toHaveBeenCalledWith(path.join(moduleDir, "sandbox-agent.sh"), target);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0]?.[0]).toContain("updated");
    expect(log.info.mock.calls[0]?.[0]).toContain(target);
  });

  it("says current, once, when the host copy already matches the shipped one", async () => {
    const moduleDir = await shipped("#!/usr/bin/env bash\n# the build's CLI\n");
    const target = path.join(dir, "sandbox-agent");
    await fs.copyFile(path.join(moduleDir, "sandbox-agent.sh"), target);

    await expect(ensureSandboxCliCurrent(log, { moduleDir, targetPath: target })).resolves.toBe(
      "current",
    );
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0]?.[0]).toContain("current");
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("says unavailable AND why when the build ships no copy", async () => {
    // `dir` is a bare temp directory: nothing beside it, no checkout above it.
    // This is what every bare-metal boot has been doing in silence.
    await expect(
      ensureSandboxCliCurrent(log, { moduleDir: dir, targetPath: path.join(dir, "sandbox-agent") }),
    ).resolves.toBe("unavailable");
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toContain("unavailable");
    expect(log.warn.mock.calls[0]?.[0]).toContain("sandbox-agent.sh");
    expect(log.warn.mock.calls[0]?.[0]).toContain(dir);
  });

  it("says unavailable AND why on a host that has no sandbox model at all", async () => {
    const moduleDir = await shipped("#!/usr/bin/env bash\n# the build's CLI\n");
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    try {
      await expect(ensureSandboxCliCurrent(log, { moduleDir })).resolves.toBe("unavailable");
    } finally {
      if (platform) Object.defineProperty(process, "platform", platform);
    }
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0]?.[0]).toContain("darwin");
  });

  it("does not believe an install that wrote nothing", async () => {
    // An installer that resolves is not proof the file landed: `sudo -n` can
    // exit 0 having done nothing useful, and the next line in the journal would
    // have claimed an update that never happened.
    const moduleDir = await shipped("#!/usr/bin/env bash\n# the build's CLI\n");
    const target = path.join(dir, "sandbox-agent");
    await fs.writeFile(target, "#!/bin/sh\n# an old version\n");

    await expect(
      ensureSandboxCliCurrent(log, { moduleDir, targetPath: target, install: async () => {} }),
    ).resolves.toBe("failed");
    expect(log.warn.mock.calls[0]?.[0]).toContain("did not take");

    // The control: the same fixture, with an installer that really writes.
    // Without this the assertion above passes on a target nothing could write.
    log.warn.mockReset();
    await expect(
      ensureSandboxCliCurrent(log, {
        moduleDir,
        targetPath: target,
        install: async (from, to) => {
          await fs.copyFile(from, to);
        },
      }),
    ).resolves.toBe("installed");
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe("the privileged install", () => {
  it("stages beside the target and renames over it, so no reader sees half a CLI", async () => {
    // /usr/local/bin/sandbox-agent is executed by boot sweeps and by the main
    // agent's provisioning tools. `install` writes in place, which is a window
    // in which the file is truncated; staging and renaming closes it, and the
    // rename is atomic because both paths are in the same directory.
    const calls: Array<{ file: string; args: string[] }> = [];
    const install = createSudoInstall(async (file, args) => {
      calls.push({ file, args });
    });

    await install("/pkg/dist/sandbox-agent.sh", "/usr/local/bin/sandbox-agent");

    expect(calls.map((call) => call.file)).toEqual(["sudo", "sudo"]);
    expect(calls[0]?.args).toEqual([
      "-n",
      "install",
      "-m",
      "755",
      "-o",
      "root",
      "-g",
      "root",
      "/pkg/dist/sandbox-agent.sh",
      "/usr/local/bin/sandbox-agent.new",
    ]);
    expect(calls[1]?.args).toEqual([
      "-n",
      "mv",
      "-f",
      "/usr/local/bin/sandbox-agent.new",
      "/usr/local/bin/sandbox-agent",
    ]);
  });

  it("propagates the failure rather than swallowing it", async () => {
    const install = createSudoInstall(async () => {
      throw new Error("sudo: a password is required");
    });
    await expect(install("/from", "/to")).rejects.toThrow("a password is required");
  });
});
