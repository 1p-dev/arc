import { describe, expect, it } from "vitest";
import { readRouterPanelMeta, withRouterPanelMeta } from "./config.js";

// A-1201-12: the account counter on `meta.routerPanel` only goes up, and survives the key being linked, relinked or
// cleared, so a name Arc gave is never given again.

describe("meta.routerPanel.nextAccountNumber", () => {
  it("survives a relink and a cleared key", () => {
    const named = withRouterPanelMeta(undefined, { managementKeyVaultItemId: "mgmt-1", nextAccountNumber: 4 });
    const relinked = withRouterPanelMeta(named, { managementKeyVaultItemId: "mgmt-2" });
    expect(readRouterPanelMeta(relinked)).toEqual({ managementKeyVaultItemId: "mgmt-2", nextAccountNumber: 4 });
    const cleared = withRouterPanelMeta(relinked, undefined);
    expect(readRouterPanelMeta(cleared)).toEqual({ nextAccountNumber: 4 });
    const linkedAgain = withRouterPanelMeta(cleared, { managementKeyVaultItemId: "mgmt-3" });
    expect(readRouterPanelMeta(linkedAgain)?.nextAccountNumber).toBe(4);
  });

  it("never goes down", () => {
    const at7 = withRouterPanelMeta(undefined, { nextAccountNumber: 7 });
    expect(readRouterPanelMeta(withRouterPanelMeta(at7, { nextAccountNumber: 3 }))?.nextAccountNumber).toBe(7);
    expect(readRouterPanelMeta(withRouterPanelMeta(at7, { nextAccountNumber: 9 }))?.nextAccountNumber).toBe(9);
  });

  it("ignores a value that is not a whole number from 1", () => {
    for (const bad of [0, -1, 1.5, "4", Number.NaN]) {
      expect(readRouterPanelMeta({ routerPanel: { nextAccountNumber: bad } })).toBeUndefined();
    }
  });
});
