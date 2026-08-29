import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureSandboxCliCurrent } from "../../easyclaw/src/agents/sandbox/cli-install.js";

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
const BUNDLED = path.join(process.cwd(), "..", "plugin", "scripts", "sandbox-agent.sh");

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
