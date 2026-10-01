import { describe, expect, it } from "vitest";
import {
  GMAIL_SETTINGS,
  describeGoogleWorkspaceGrant,
  getGoogleWorkspaceConnectionRequirements,
  googleWorkspaceIntentOptions,
  googleWorkspaceScopes,
  grantedGoogleWorkspaceAccess,
  normalizeGoogleWorkspaceOptions,
  parseGoogleWorkspaceIntentOptions,
} from "./google-workspace-config.js";

const CALLBACK_URL = "https://tenant.example.test/oauth/google-workspace/callback";
const GMAIL_SETTINGS_BASIC = "https://www.googleapis.com/auth/gmail.settings.basic";
const GMAIL_SETTINGS_SHARING = "https://www.googleapis.com/auth/gmail.settings.sharing";
const GMAIL_MODIFY = "https://www.googleapis.com/auth/gmail.modify";
const GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly";

describe("Google Workspace scope derivation", () => {
  it("keeps the readonly and readwrite table unchanged when Gmail settings is off", () => {
    // Pinned literally: a connection that does not opt in must request exactly
    // what it requested before the option existed.
    expect(
      getGoogleWorkspaceConnectionRequirements(
        { services: ["calendar", "gmail"], access: "readwrite" },
        { callbackUrl: CALLBACK_URL },
      ).scopes,
    ).toEqual([
      "openid",
      "https://www.googleapis.com/auth/calendar",
      GMAIL_MODIFY,
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
    ]);
    expect(googleWorkspaceScopes(normalizeGoogleWorkspaceOptions({ services: ["gmail"], access: "readonly" }))).toEqual(
      [
        "openid",
        GMAIL_READONLY,
        "https://www.googleapis.com/auth/userinfo.email",
        "https://www.googleapis.com/auth/userinfo.profile",
      ],
    );
  });

  it("adds gmail.settings.basic and nothing else when Gmail settings is on", () => {
    const off = getGoogleWorkspaceConnectionRequirements(
      { services: ["calendar", "gmail"], access: "readwrite", gmailSettings: false },
      { callbackUrl: CALLBACK_URL },
    );
    const on = getGoogleWorkspaceConnectionRequirements(
      { services: ["calendar", "gmail"], access: "readwrite", gmailSettings: true },
      { callbackUrl: CALLBACK_URL },
    );

    expect(GMAIL_SETTINGS.scope).toBe(GMAIL_SETTINGS_BASIC);
    expect(on.gmailSettings).toBe(true);
    expect(off.gmailSettings).toBe(false);
    expect(on.scopes.filter((scope) => !off.scopes.includes(scope))).toEqual([GMAIL_SETTINGS_BASIC]);
    expect(off.scopes.every((scope) => on.scopes.includes(scope))).toBe(true);
    expect(on.apis).toEqual(off.apis);
    expect(on.scopes[0]).toBe("openid");
  });

  it("never requests the sharing scope that covers forwarding and delegation", () => {
    const scopes = googleWorkspaceScopes(
      normalizeGoogleWorkspaceOptions({
        services: ["calendar", "docs", "drive", "gmail", "sheets", "slides", "tasks"],
        access: "readwrite",
        gmailSettings: true,
      }),
    );
    expect(scopes).toContain(GMAIL_SETTINGS_BASIC);
    expect(scopes).not.toContain(GMAIL_SETTINGS_SHARING);
    expect(scopes.some((scope) => scope.includes("settings.sharing"))).toBe(false);
    expect(scopes).not.toContain("https://mail.google.com/");
  });

  it("requires Gmail with read/write access before Gmail settings can be turned on", () => {
    expect(() =>
      normalizeGoogleWorkspaceOptions({ services: ["calendar"], access: "readwrite", gmailSettings: true }),
    ).toThrow("Gmail settings needs Gmail selected with read and write access");
    expect(() =>
      normalizeGoogleWorkspaceOptions({ services: ["gmail"], access: "readonly", gmailSettings: true }),
    ).toThrow("Gmail settings needs Gmail selected with read and write access");
    // Access defaults to readwrite, so Gmail alone is enough.
    expect(normalizeGoogleWorkspaceOptions({ services: ["gmail"], gmailSettings: true })).toEqual({
      services: ["gmail"],
      access: "readwrite",
      gmailSettings: true,
    });
  });

  it("treats an unanswered form field as off and refuses anything that is not a boolean", () => {
    expect(normalizeGoogleWorkspaceOptions({ services: ["gmail"], gmailSettings: null }).gmailSettings).toBe(false);
    expect(normalizeGoogleWorkspaceOptions({ services: ["gmail"] }).gmailSettings).toBe(false);
    for (const value of ["true", "on", 1, {}, []]) {
      expect(() => normalizeGoogleWorkspaceOptions({ services: ["gmail"], gmailSettings: value })).toThrow(
        "gmailSettings must be true or false",
      );
    }
  });

  it("refuses a prototype key as a service name", () => {
    for (const service of ["constructor", "toString", "__proto__"]) {
      expect(() => normalizeGoogleWorkspaceOptions({ services: [service] })).toThrow("services must use");
    }
  });

  it("stores the option on an intent only when it is on, and reads old intents as off", () => {
    expect(
      googleWorkspaceIntentOptions(normalizeGoogleWorkspaceOptions({ services: ["gmail"], access: "readwrite" })),
    ).toEqual({ services: ["gmail"], access: "readwrite" });
    expect(
      googleWorkspaceIntentOptions(
        normalizeGoogleWorkspaceOptions({ services: ["gmail"], access: "readwrite", gmailSettings: true }),
      ),
    ).toEqual({ services: ["gmail"], access: "readwrite", gmailSettings: true });
    expect(parseGoogleWorkspaceIntentOptions({ services: ["drive"], access: "readonly" })).toEqual({
      services: ["drive"],
      access: "readonly",
      gmailSettings: false,
    });
  });
});

describe("Google Workspace granted capabilities", () => {
  it("covers Gmail settings only with both Gmail read/write and the settings scope", () => {
    expect(grantedGoogleWorkspaceAccess([GMAIL_MODIFY, GMAIL_SETTINGS_BASIC], "gmail-settings")).toBe("readwrite");
    expect(grantedGoogleWorkspaceAccess([GMAIL_MODIFY], "gmail-settings")).toBe("none");
    expect(grantedGoogleWorkspaceAccess([GMAIL_READONLY, GMAIL_SETTINGS_BASIC], "gmail-settings")).toBe("none");
    expect(grantedGoogleWorkspaceAccess([GMAIL_SETTINGS_BASIC], "gmail-settings")).toBe("none");
    // The settings scope adds nothing to Gmail itself.
    expect(grantedGoogleWorkspaceAccess([GMAIL_SETTINGS_BASIC], "gmail")).toBe("none");
  });

  it("reports every capability as granted read/write, read-only or not at all", () => {
    expect(
      describeGoogleWorkspaceGrant([
        "openid",
        "https://www.googleapis.com/auth/calendar",
        "https://www.googleapis.com/auth/drive.readonly",
        GMAIL_MODIFY,
      ]),
    ).toEqual([
      { capability: "calendar", access: "readwrite" },
      { capability: "docs", access: "none" },
      { capability: "drive", access: "readonly" },
      { capability: "gmail", access: "readwrite" },
      { capability: "sheets", access: "none" },
      { capability: "slides", access: "none" },
      { capability: "tasks", access: "none" },
      { capability: "gmail-settings", access: "none" },
    ]);
  });
});
