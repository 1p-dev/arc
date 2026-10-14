import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isCorePackage } from "./shared.js";

/**
 * The self-updater recognises a checkout as the runtime by the package name.
 * Since R1 step 4 that name is `easy`; `openclaw` is still accepted for one
 * release, and any other name is not the runtime.
 */

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function checkoutNamed(name: string | null): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-core-package-"));
  tempDirs.push(dir);
  if (name !== null) {
    await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0" }));
  }
  return dir;
}

describe("isCorePackage", () => {
  it("accepts the package's own name and its pre-rename name", async () => {
    await expect(isCorePackage(await checkoutNamed("easy"))).resolves.toBe(true);
    await expect(isCorePackage(await checkoutNamed("openclaw"))).resolves.toBe(true);
  });

  it("rejects any other name, and a directory with no manifest", async () => {
    await expect(isCorePackage(await checkoutNamed("easyclaw"))).resolves.toBe(false);
    await expect(isCorePackage(await checkoutNamed("@player-one/voice-call"))).resolves.toBe(false);
    await expect(isCorePackage(await checkoutNamed(null))).resolves.toBe(false);
  });
});
