import { describe, expect, it, vi } from "vitest";
import {
  getPwToolsCoreSessionMocks,
  installPwToolsCoreTestHooks,
  setPwToolsCoreCurrentPage,
} from "./pw-tools-core.test-harness.js";

installPwToolsCoreTestHooks();
const mod = await import("./pw-tools-core.snapshot.js");

describe("pw-tools-core AI snapshots", () => {
  it("uses Playwright's public AI snapshot API", async () => {
    const ariaSnapshot = vi.fn(async () => '- button "Continue" [ref=e7]');
    setPwToolsCoreCurrentPage({ ariaSnapshot });

    const result = await mod.snapshotAiViaPlaywright({
      cdpUrl: "http://127.0.0.1:18792",
      targetId: "tab-1",
      timeoutMs: 10,
    });

    expect(ariaSnapshot).toHaveBeenCalledWith({ mode: "ai", timeout: 500 });
    expect(result.snapshot).toBe('- button "Continue" [ref=e7]');
    expect(result.refs).toEqual({ e7: { role: "button", name: "Continue" } });
    expect(getPwToolsCoreSessionMocks().storeRoleRefsForTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        cdpUrl: "http://127.0.0.1:18792",
        targetId: "tab-1",
        refs: result.refs,
        mode: "aria",
      }),
    );
  });

  // 2026-09-20, from a live run in the Google Cloud console: refusing a
  // selector meant an agent could not ask for one part of a very heavy page,
  // and it fell back to reading the page with small evaluate calls instead.
  // Verified against a real Chromium before this was written: a locator's
  // snapshot carries the subtree alone, its refs keep the page's own numbering
  // (e7 stays e7), and `aria-ref=e7` taken from it clicks.
  it("scopes an aria snapshot to a selector, and refuses a frame selector with the reason", async () => {
    const pageSnapshot = vi.fn(async () => "- generic [ref=e1]");
    const scopedSnapshot = vi.fn(async () => '- button "Inside" [ref=e7]');
    setPwToolsCoreCurrentPage({
      ariaSnapshot: pageSnapshot,
      locator: vi.fn(() => ({ ariaSnapshot: scopedSnapshot })),
    });

    const result = await mod.snapshotRoleViaPlaywright({
      cdpUrl: "http://127.0.0.1:18792",
      targetId: "tab-1",
      refsMode: "aria",
      selector: "#panel",
    });

    expect(scopedSnapshot, "the subtree, not the page").toHaveBeenCalled();
    expect(pageSnapshot).not.toHaveBeenCalled();
    expect(result.refs).toEqual({ e7: { role: "button", name: "Inside" } });

    // A frame needs no selector: the whole-page snapshot already descends into
    // every frame and says which frame a ref came from.
    await expect(
      mod.snapshotRoleViaPlaywright({
        cdpUrl: "http://127.0.0.1:18792",
        targetId: "tab-1",
        refsMode: "aria",
        frameSelector: "iframe#x",
      }),
    ).rejects.toThrow(/carries its frame/);
  });

  it("uses the public AI snapshot API for refs=aria role snapshots", async () => {
    const ariaSnapshot = vi.fn(async () => '- textbox "Email" [ref=e4]');
    setPwToolsCoreCurrentPage({ ariaSnapshot });

    const result = await mod.snapshotRoleViaPlaywright({
      cdpUrl: "http://127.0.0.1:18792",
      refsMode: "aria",
    });

    expect(ariaSnapshot).toHaveBeenCalledWith({ mode: "ai", timeout: 5000 });
    expect(result.refs).toEqual({ e4: { role: "textbox", name: "Email" } });
    expect(result.stats.refs).toBe(1);
  });
});
