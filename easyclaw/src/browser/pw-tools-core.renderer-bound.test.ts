import { describe, expect, it, vi } from "vitest";
import {
  getPwToolsCoreSessionMocks,
  installPwToolsCoreTestHooks,
  setPwToolsCoreCurrentPage,
} from "./pw-tools-core.test-harness.js";

installPwToolsCoreTestHooks();
const snapshotMod = await import("./pw-tools-core.snapshot.js");
const interactionsMod = await import("./pw-tools-core.interactions.js");

describe("renderer-bound Playwright steps go through the diagnosis (#625)", () => {
  it("wraps the AI snapshot with its timeout and step", async () => {
    const ariaSnapshot = vi.fn(async () => '- button "Go" [ref=e1]');
    setPwToolsCoreCurrentPage({ ariaSnapshot, url: () => "https://example.test/editor" });

    await snapshotMod.snapshotAiViaPlaywright({
      cdpUrl: "http://127.0.0.1:18792",
      targetId: "tab-1",
      timeoutMs: 7000,
    });

    expect(getPwToolsCoreSessionMocks().withRendererDiagnosis).toHaveBeenCalledWith(
      expect.objectContaining({ step: "ariaSnapshot", waitedMs: 7000 }),
    );
    expect(ariaSnapshot).toHaveBeenCalledWith({ mode: "ai", timeout: 7000 });
  });

  it("wraps the page screenshot with an explicit bound below the transport ceiling", async () => {
    const screenshot = vi.fn(async () => Buffer.from("png"));
    setPwToolsCoreCurrentPage({ screenshot, url: () => "https://example.test/editor" });

    await interactionsMod.takeScreenshotViaPlaywright({
      cdpUrl: "http://127.0.0.1:18792",
      targetId: "tab-1",
    });

    expect(interactionsMod.PLAYWRIGHT_SCREENSHOT_TIMEOUT_MS).toBeLessThan(65_000);
    expect(getPwToolsCoreSessionMocks().withRendererDiagnosis).toHaveBeenCalledWith(
      expect.objectContaining({
        step: "screenshot",
        waitedMs: interactionsMod.PLAYWRIGHT_SCREENSHOT_TIMEOUT_MS,
      }),
    );
    expect(screenshot).toHaveBeenCalledWith(
      expect.objectContaining({ timeout: interactionsMod.PLAYWRIGHT_SCREENSHOT_TIMEOUT_MS }),
    );
  });
});
