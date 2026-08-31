/**
 * Plugin-migration chunk 22 (ruling R2, 2026-08-30) pinned the gateway's
 * answer to "where are the shipped release notes" against the plugin's own.
 * The plugin resolver retired with `boot/init.ts` (chunk 23), so what remains
 * pinned is the answer itself: in a source checkout the first candidate is
 * `<repo>/plugin/version-updates`, where the notes actually sit until the R4
 * content move. The image and bare-metal layouts are pinned beside the
 * gateway module. Pinned rather than assumed because the failure is silent: a
 * directory that is not there is "no pending updates" to the gate, and the
 * operator would never see a release note again.
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { easyShippedUpdatesDirCandidates } from "../../easyclaw/src/update-gate/shipped-updates-dir.js";
import { resolveOpenClawPackageRootSync } from "../../easyclaw/src/infra/openclaw-root.js";

describe("the shipped release-notes directory", () => {
  it("names the repo's plugin/version-updates in this source checkout", () => {
    const packageRoot = resolveOpenClawPackageRootSync({ cwd: path.resolve(process.cwd(), "..", "easyclaw") });
    expect(packageRoot, "the gateway package root resolves from the checkout").toBeTruthy();
    const [sourceCheckout] = easyShippedUpdatesDirCandidates(packageRoot);
    expect(sourceCheckout).toBe(path.resolve(process.cwd(), "..", "plugin", "version-updates"));
    expect(sourceCheckout.endsWith(`${path.sep}plugin${path.sep}version-updates`)).toBe(true);
  });
});
