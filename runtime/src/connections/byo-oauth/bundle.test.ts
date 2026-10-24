import { describe, expect, it } from "vitest";
import {
  parseByoClientMaterial,
  parseByoOAuthBundle,
  serializeByoClientMaterial,
  serializeByoOAuthBundle,
} from "./bundle.js";
import { missingRequiredScopes } from "./token-request.js";

const BUNDLE = {
  provider: "onedrive",
  clientId: "client-1",
  clientSecret: "secret-1", // secret-scan-ok: fixture
  refreshToken: "refresh-1", // secret-scan-ok: fixture
  scopes: ["Files.ReadWrite.All", "offline_access"],
  accountEmail: "owner@example.com",
  options: { tenant: "common" },
};

describe("bring-your-own-client bundle", () => {
  it("round-trips and is bound to its provider", () => {
    const material = serializeByoOAuthBundle(BUNDLE);
    expect(parseByoOAuthBundle(material, "onedrive")).toEqual({ version: 1, ...BUNDLE });
    expect(() => parseByoOAuthBundle(material, "box")).toThrow("OAuth bundle is invalid");
  });

  it("refuses unknown keys, control characters and a malformed option", () => {
    const record = { version: 1, ...BUNDLE };
    for (const variant of [
      { ...record, extra: true },
      { ...record, refreshToken: "refresh\n1" },
      { ...record, options: { "../tenant": "x" } },
      { ...record, options: { tenant: "a\0b" } },
      { ...record, accountEmail: "not-an-email" },
    ]) {
      expect(() => parseByoOAuthBundle(Buffer.from(JSON.stringify(variant)), "onedrive")).toThrow();
    }
  });

  it("reads a pasted secret or a disconnected client, with setup options winning", () => {
    expect(
      parseByoClientMaterial({
        material: Buffer.from("  pasted-secret  "),
        options: { clientId: "client-1", clientOptions: { tenant: "contoso.com" } },
        label: "OneDrive",
      }),
    ).toEqual({ clientId: "client-1", clientSecret: "pasted-secret", options: { tenant: "contoso.com" } }); // secret-scan-ok: fixture
    const stored = serializeByoClientMaterial({
      clientId: "client-1",
      clientSecret: "secret-1", // secret-scan-ok: fixture
      options: { tenant: "common" },
    });
    expect(
      parseByoClientMaterial({ material: stored, options: { clientOptions: { tenant: "other" } }, label: "OneDrive" }),
    ).toEqual({ clientId: "client-1", clientSecret: "secret-1", options: { tenant: "other" } });
    expect(() =>
      parseByoClientMaterial({ material: Buffer.from("secret"), options: { clientOptions: {} }, label: "Box" }),
    ).toThrow(/clientId is required/u);
    expect(() =>
      parseByoClientMaterial({
        material: Buffer.from(JSON.stringify({ clientSecret: "x", refreshToken: "y" })),
        options: { clientId: "c", clientOptions: {} },
        label: "Box",
      }),
    ).toThrow(/client material is invalid/u);
  });

  it("checks required scopes by name, ignoring a resource prefix, and trusts silence", () => {
    expect(missingRequiredScopes(["https://graph.microsoft.com/Files.ReadWrite.All"], ["Files.ReadWrite.All"])).toEqual(
      [],
    );
    expect(missingRequiredScopes(["files.metadata.read"], ["files.metadata.read", "account_info.read"])).toEqual([
      "account_info.read",
    ]);
    expect(missingRequiredScopes(undefined, ["anything"])).toEqual([]);
  });
});
