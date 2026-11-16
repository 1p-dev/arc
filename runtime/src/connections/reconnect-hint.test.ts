import { describe, expect, it } from "vitest";
import { buildAuthorisationUrl } from "./byo-oauth/start.js";
import { DROPBOX_DESCRIPTOR } from "./cloud-drive/dropbox.js";
import { ONEDRIVE_DESCRIPTOR } from "./cloud-drive/onedrive.js";
import { buildGoogleAuthorisationUrl } from "./google-workspace-config.js";
import { buildMicrosoft365AuthorisationUrl } from "./microsoft-365.js";
import { reconnectAccountHint } from "./reconnect-hint.js";

const ME = "me@example.com";
const params = (url: string) => new URL(url).searchParams;

describe("a reconnect opens the provider's sign-in on the account already connected", () => {
  it("takes the account a connection recorded, and none from a client secret on a first connect", () => {
    const connected = { metadata: { provenance: { sourceType: "oauth", accountHint: ME } } } as never;
    expect(reconnectAccountHint(connected, "connected-bundle")).toBe(ME);
    expect(reconnectAccountHint(connected, "captured-client")).toBeUndefined();
    expect(
      reconnectAccountHint(
        { metadata: { provenance: { accountHint: "not an address" } } } as never,
        "connected-bundle",
      ),
    ).toBeUndefined();
    expect(reconnectAccountHint({ metadata: {} } as never, "connected-bundle")).toBeUndefined();
  });

  it("OneDrive: names the account and no longer asks to pick one; a first connect still asks", () => {
    const client = { clientId: "client", clientSecret: "secret", options: {} }; // secret-scan-ok: a test fixture
    const base = {
      descriptor: ONEDRIVE_DESCRIPTOR,
      client,
      callbackUrl: "https://me.test/oauth/onedrive/callback",
      state: "s",
    };
    const again = params(buildAuthorisationUrl({ ...base, accountHint: ME }));
    expect(again.get("login_hint")).toBe(ME);
    expect(again.get("prompt")).toBeNull();
    const first = params(buildAuthorisationUrl(base));
    expect(first.get("login_hint")).toBeNull();
    expect(first.get("prompt")).toBe("select_account");
  });

  it("a provider that takes no hint is sent none", () => {
    const client = { clientId: "client", clientSecret: "secret", options: {} }; // secret-scan-ok: a test fixture
    const url = params(
      buildAuthorisationUrl({
        descriptor: DROPBOX_DESCRIPTOR,
        client,
        callbackUrl: "https://me.test/oauth/dropbox/callback",
        state: "s",
        accountHint: ME,
      }),
    );
    expect([...url.values()]).not.toContain(ME);
  });

  it("Google: names the account and still asks for consent, which is what returns a refresh token", () => {
    const base = {
      clientId: "c",
      callbackUrl: "https://me.test/oauth/google-workspace/callback",
      scopes: ["openid"],
      state: "s",
    };
    const again = params(buildGoogleAuthorisationUrl({ ...base, accountHint: ME }));
    expect(again.get("login_hint")).toBe(ME);
    expect(again.get("prompt")).toBe("consent");
    expect(params(buildGoogleAuthorisationUrl(base)).get("login_hint")).toBeNull();
  });

  it("Microsoft 365: names the mailbox and no longer asks to pick one; a first connect still asks", () => {
    const base = {
      tenant: "common",
      clientId: "c",
      callbackUrl: "https://me.test/oauth/microsoft-365/callback",
      scopes: ["openid"],
      state: "s",
    };
    const again = params(buildMicrosoft365AuthorisationUrl({ ...base, accountHint: ME }));
    expect(again.get("login_hint")).toBe(ME);
    expect(again.get("prompt")).toBeNull();
    expect(params(buildMicrosoft365AuthorisationUrl(base)).get("prompt")).toBe("select_account");
  });
});
