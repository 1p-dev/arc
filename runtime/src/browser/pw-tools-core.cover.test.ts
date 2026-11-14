import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPwToolsCoreSessionMocks,
  installPwToolsCoreTestHooks,
  setPwToolsCoreCurrentPage,
} from "./pw-tools-core.test-harness.js";

installPwToolsCoreTestHooks();
let mod: typeof import("./pw-tools-core.cover.js");

const OPTS = { cdpUrl: "http://127.0.0.1:1", targetId: "T1", ref: "e4" };

function setup(over: { evaluate?: () => unknown; scroll?: () => Promise<void>; snapshot?: string; tag?: string }) {
  const removed: unknown[] = [];
  const cover = {
    first: () => cover,
    elementHandle: async () => ({
      evaluate: async () => over.tag ?? "DIV",
      contentFrame: async () => ({ locator: () => ({ ariaSnapshot: async () => "FRAME-BODY" }) }),
    }),
    ariaSnapshot: async () => over.snapshot ?? '- button "Accept" [ref=e9]',
  };
  setPwToolsCoreCurrentPage({
    locator: () => cover,
    evaluate: async (...args: unknown[]) => {
      removed.push(args);
    },
  });
  getPwToolsCoreSessionMocks().refLocator.mockImplementation((() => ({
    scrollIntoViewIfNeeded: over.scroll ?? (async () => {}),
    elementHandle: async () => ({ ownerFrame: async () => null }),
    evaluate: async () => over.evaluate?.(),
  })) as never);
  return { removed };
}

describe("coverViaPlaywright", () => {
  beforeEach(async () => {
    vi.resetModules();
    mod = await import("./pw-tools-core.cover.js");
  });

  it("says nothing covers a control the probe finds reachable, or that cannot be scrolled to", async () => {
    setup({ evaluate: () => false });
    expect(await mod.coverViaPlaywright(OPTS)).toEqual({ covered: false });
    setup({
      scroll: async () => {
        throw new Error("detached");
      },
    });
    expect(await mod.coverViaPlaywright(OPTS)).toEqual({ covered: false });
  });

  it("returns the covering element's own snapshot, and whether it is a dialog, and clears its tag", async () => {
    const { removed } = setup({ evaluate: () => ({ dialog: true }) });
    expect(await mod.coverViaPlaywright(OPTS)).toEqual({
      covered: true,
      dialog: true,
      snapshot: '- button "Accept" [ref=e9]',
    });
    expect(removed).toHaveLength(1);
  });

  it("reads a covering frame from its body", async () => {
    setup({ evaluate: () => ({ dialog: false }), tag: "IFRAME" });
    expect(await mod.coverViaPlaywright(OPTS)).toMatchObject({ covered: true, snapshot: "FRAME-BODY" });
  });
});
