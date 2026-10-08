import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPwToolsCoreSessionMocks,
  installPwToolsCoreTestHooks,
  setPwToolsCoreCurrentPage,
} from "./pw-tools-core.test-harness.js";

installPwToolsCoreTestHooks();
let mod: typeof import("./pw-tools-core.interactions.js");

const CDP_URL = "http://127.0.0.1:18792";

describe("pressKeyViaPlaywright: the key reaches Playwright in its spelling", () => {
  let press: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    mod = await import("./pw-tools-core.interactions.js");
    press = vi.fn(async () => {});
    setPwToolsCoreCurrentPage({ keyboard: { press } });
  });

  it.each([
    ["ESC", "Escape"],
    ["Return", "Enter"],
    ["PgDn", "PageDown"],
    ["ctrl+a", "Control+a"],
    ["Cmd+Option+i", "Meta+Alt+i"],
  ])("presses %s as %s", async (key, expected) => {
    await mod.pressKeyViaPlaywright({ cdpUrl: CDP_URL, targetId: "T1", key });

    expect(press).toHaveBeenCalledWith(expected, { delay: 0 });
  });

  it("refuses an unknown key naming the accepted spelling, without touching the page", async () => {
    await expect(mod.pressKeyViaPlaywright({ cdpUrl: CDP_URL, targetId: "T1", key: "ctrl+Escpe" })).rejects.toThrow(
      /^Unknown key "Escpe" in "ctrl\+Escpe"\. Did you mean "Escape"\?/,
    );

    expect(getPwToolsCoreSessionMocks().getPageForTargetId).not.toHaveBeenCalled();
    expect(press).not.toHaveBeenCalled();
  });

  it("normalises a press inside a batch the same way", async () => {
    const result = await mod.batchViaPlaywright({
      cdpUrl: CDP_URL,
      targetId: "T1",
      actions: [
        { kind: "press", key: "Esc" },
        { kind: "press", key: "shift+tab" },
      ],
    });

    expect(result).toEqual({ results: [{ ok: true }, { ok: true }] });
    expect(press.mock.calls.map((call) => call[0])).toEqual(["Escape", "Shift+Tab"]);
  });
});
