/**
 * Plugin-migration chunk 22 (ruling R2, 2026-08-30) pinned the runtime's
 * answer to "where are the shipped release notes" against the plugin's own.
 * The plugin resolver retired with `boot/init.ts` (chunk 23) and ruling R4
 * moved the notes themselves: they are a runtime asset now, so the answer in
 * this source checkout is `<repo>/runtime/assets/version-updates`. Pinned
 * rather than assumed because the failure is silent: a directory that is not
 * there is "no pending updates" to the gate, and the operator would never see
 * a release note again.
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { playerOneShippedUpdatesDirCandidates } from "../../runtime/src/update-gate/shipped-updates-dir.js";
import { resolvePlayerOnePackageRootSync } from "../../runtime/src/infra/player-one-root.js";

describe("the shipped release-notes directory", () => {
  it("names the repo's committed assets/version-updates in this source checkout", () => {
    const packageRoot = resolvePlayerOnePackageRootSync({ cwd: path.resolve(process.cwd(), "..", "runtime") });
    expect(packageRoot, "the gateway package root resolves from the checkout").toBeTruthy();
    const [sourceCheckout] = playerOneShippedUpdatesDirCandidates(packageRoot);
    expect(sourceCheckout).toBe(
      path.resolve(process.cwd(), "..", "runtime", "assets", "version-updates"),
    );
  });
});
