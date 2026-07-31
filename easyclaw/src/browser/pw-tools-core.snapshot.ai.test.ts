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
