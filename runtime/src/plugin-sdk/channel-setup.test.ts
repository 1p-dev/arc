import { describe, expect, it } from "vitest";
import { runSetupWizardFinalize } from "../../test/helpers/extensions/setup-wizard.js";
import { DOCS_ROOT } from "../terminal/links.js";
import { createOptionalChannelSetupSurface } from "./channel-setup.js";

describe("createOptionalChannelSetupSurface", () => {
  it("returns a matched adapter and wizard for optional plugins", async () => {
    const setup = createOptionalChannelSetupSurface({
      channel: "example",
      label: "Example",
      npmSpec: "@1p-dev/example",
      docsPath: "/channels/example",
    });

    expect(setup.setupAdapter.resolveAccountId?.({ cfg: {} })).toBe("default");
    expect(
      setup.setupAdapter.validateInput?.({
        cfg: {},
        accountId: "default",
        input: {},
      }),
    ).toContain("@1p-dev/example");
    expect(setup.setupWizard.channel).toBe("example");
    // The docs have no per-channel pages, so a relative docs path links the docs home.
    expect(setup.setupWizard.status.unconfiguredHint).toContain(`Docs: ${DOCS_ROOT}`);
    await expect(
      runSetupWizardFinalize({
        finalize: setup.setupWizard.finalize,
        runtime: {
          log: () => {},
          error: () => {},
          exit: async () => {},
        },
      }),
    ).rejects.toThrow("@1p-dev/example");
  });
});
