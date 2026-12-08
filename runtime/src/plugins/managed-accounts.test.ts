/**
 * A provider whose manifest marks its accounts managed (`providerAccounts.<id>.managed`, Player One Trial's) is read
 * from the bundled manifests, enabled or not, in any spelling (T-1207, two Player One extensions). Nothing names a
 * provider id in the shared code: the answer comes from the manifest.
 */
import { describe, expect, it } from "vitest";
import { isManagedAccountsProvider } from "./providers.js";

describe("isManagedAccountsProvider", () => {
  it("is true for Player One Trial, by its manifest, in any case or spacing", () => {
    expect(isManagedAccountsProvider({ provider: "player-one-trial" })).toBe(true);
    expect(isManagedAccountsProvider({ provider: " Player-One-Trial " })).toBe(true);
  });

  it("is false for Player One Provider, whose key form stays, and for any other provider", () => {
    expect(isManagedAccountsProvider({ provider: "player-one-provider" })).toBe(false);
    expect(isManagedAccountsProvider({ provider: "cliproxy" })).toBe(false);
    expect(isManagedAccountsProvider({ provider: "" })).toBe(false);
    expect(isManagedAccountsProvider({ provider: undefined })).toBe(false);
  });

  it("stays true with the plugin switched off or denied in config, so switching it off never opens a hand-made route", () => {
    expect(
      isManagedAccountsProvider({
        provider: "player-one-trial",
        config: { plugins: { entries: { "player-one-trial": { enabled: false } } } },
      }),
    ).toBe(true);
    expect(
      isManagedAccountsProvider({
        provider: "player-one-trial",
        config: { plugins: { deny: ["player-one-trial"] } },
      }),
    ).toBe(true);
  });
});
