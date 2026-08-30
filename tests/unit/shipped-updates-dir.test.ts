/**
 * Plugin-migration chunk 22 (ruling R2, 2026-08-30): the gateway's answer to
 * "where are the shipped release notes" must equal the plugin's own, which
 * finds them by adjacency to its bundle (`plugin/src/updates.ts`). In a source
 * checkout both name `<repo>/plugin/version-updates`; the image and bare-metal
 * layouts are pinned beside the gateway module. The equality is pinned rather
 * than assumed because the failure is silent: a directory that is not there is
 * "no pending updates" to the gate, and the operator would never see a release
 * note again.
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { resolveShippedUpdatesDir } from "../../plugin/src/updates.js";
import { easyShippedUpdatesDirCandidates } from "../../easyclaw/src/update-gate/shipped-updates-dir.js";
import { resolveOpenClawPackageRootSync } from "../../easyclaw/src/infra/openclaw-root.js";

describe("the shipped release-notes directory", () => {
  it("is the same directory whether the plugin or the gateway resolves it, in this source checkout", () => {
    const packageRoot = resolveOpenClawPackageRootSync({ cwd: path.resolve(process.cwd(), "..", "easyclaw") });
    expect(packageRoot, "the gateway package root resolves from the checkout").toBeTruthy();
    const [sourceCheckout] = easyShippedUpdatesDirCandidates(packageRoot);
    expect(sourceCheckout).toBe(path.resolve(resolveShippedUpdatesDir()));
    expect(sourceCheckout.endsWith(`${path.sep}plugin${path.sep}version-updates`)).toBe(true);
  });
});
