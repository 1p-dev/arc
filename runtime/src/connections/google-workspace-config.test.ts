import { describe, expect, it } from "vitest";
import { isThrownPlatformRefusal } from "../agents/tools/tool-refusal.js";
import {
  GMAIL_SETTINGS,
  GOOGLE_WORKSPACE_SERVICES,
  GoogleOAuthRedirectUriError,
  describeGoogleWorkspaceGrant,
  getGoogleWorkspaceConnectionRequirements,
  googleWorkspaceIntentOptions,
  googleWorkspaceScopes,
  grantedGoogleWorkspaceAccess,
  isGoogleWorkspaceCapability,
  isReadOnlyGoogleWorkspaceService,
  normalizeGoogleWorkspaceOptions,
  parseGoogleOAuthWebClient,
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
      { capability: "admin", access: "none" },
      { capability: "calendar", access: "readwrite" },
      { capability: "docs", access: "none" },
      { capability: "drive", access: "readonly" },
      { capability: "gmail", access: "readwrite" },
      { capability: "sheets", access: "none" },
      { capability: "slides", access: "none" },
      { capability: "tasks", access: "none" },
      { capability: "youtube", access: "none" },
      { capability: "gmail-settings", access: "none" },
      { capability: "admin-reports", access: "none" },
      { capability: "admin-datatransfer", access: "none" },
    ]);
  });
});

describe("Workspace admin (operator ruling, 2026-10-21)", () => {
  const DIRECTORY = "https://www.googleapis.com/auth/admin.directory";
  // gws 0.22 cannot call the Groups Settings API, so the connection never asks for it.
  const GROUPS_SETTINGS_SCOPE = "https://www.googleapis.com/auth/apps.groups.settings";
  const requirements = (access: "readonly" | "readwrite") =>
    getGoogleWorkspaceConnectionRequirements({ services: ["admin"], access }, { callbackUrl: CALLBACK_URL });

  it("requests the whole Directory API read/write, and not Groups settings", () => {
    const { scopes, apis } = requirements("readwrite");
    for (const scope of [
      `${DIRECTORY}.user`,
      `${DIRECTORY}.user.security`,
      `${DIRECTORY}.group`,
      `${DIRECTORY}.orgunit`,
      `${DIRECTORY}.device.chromeos`,
      `${DIRECTORY}.device.mobile`,
      `${DIRECTORY}.domain`,
      `${DIRECTORY}.customer`,
      `${DIRECTORY}.resource.calendar`,
      `${DIRECTORY}.rolemanagement`,
      `${DIRECTORY}.userschema`,
      "https://www.googleapis.com/auth/admin.chrome.printers",
      "https://www.googleapis.com/auth/admin.reports.audit.readonly",
      "https://www.googleapis.com/auth/admin.reports.usage.readonly",
      "https://www.googleapis.com/auth/admin.datatransfer",
    ]) {
      expect(scopes, scope).toContain(scope);
    }
    // Reports has only read-only scopes; everything else is the read/write scope.
    expect(scopes.filter((scope) => scope.endsWith(".readonly") && !scope.includes("admin.reports."))).toEqual([]);
    expect(scopes).not.toContain(GROUPS_SETTINGS_SCOPE);
    expect(apis).toEqual(["Admin SDK API"]);
  });

  it("requests only read-only scopes for a read-only connection", () => {
    const { scopes, apis } = requirements("readonly");
    const adminScopes = scopes.filter((scope) => scope.includes("/auth/admin."));
    expect(adminScopes.length).toBeGreaterThan(0);
    expect(adminScopes.every((scope) => scope.endsWith(".readonly"))).toBe(true);
    // user.security has no read-only twin, so read-only leaves it out.
    expect(scopes).not.toContain(`${DIRECTORY}.user.security`);
    expect(apis).toEqual(["Admin SDK API"]);
  });

  it("is never requested unless admin is selected", () => {
    const scopes = googleWorkspaceScopes(
      normalizeGoogleWorkspaceOptions({
        services: ["calendar", "docs", "drive", "gmail", "sheets", "slides", "tasks"],
        access: "readwrite",
        gmailSettings: true,
      }),
    );
    expect(scopes.some((scope) => scope.includes("/auth/admin."))).toBe(false);
  });

  it("accepts every service at once and nothing beyond the catalogue", () => {
    const all = ["admin", "calendar", "docs", "drive", "gmail", "sheets", "slides", "tasks", "youtube"];
    expect(normalizeGoogleWorkspaceOptions({ services: all }).services).toEqual(all);
    expect(() => normalizeGoogleWorkspaceOptions({ services: [...all, "groupssettings"] })).toThrow(
      "select between one and 9",
    );
    expect(() => normalizeGoogleWorkspaceOptions({ services: ["groupssettings"] })).toThrow("services must use");
  });

  it("grants admin only with every scope of its level", () => {
    const readwrite = requirements("readwrite").scopes;
    const readonly = requirements("readonly").scopes;
    expect(grantedGoogleWorkspaceAccess(readwrite, "admin")).toBe("readwrite");
    expect(grantedGoogleWorkspaceAccess(readonly, "admin")).toBe("readonly");
    // A grant missing one scope (unticked on Google's consent screen) is not the access level.
    expect(
      grantedGoogleWorkspaceAccess(
        readwrite.filter((scope) => scope !== `${DIRECTORY}.group`),
        "admin",
      ),
    ).toBe("none");
    expect(grantedGoogleWorkspaceAccess([`${DIRECTORY}.group`], "admin")).toBe("none");
    expect(grantedGoogleWorkspaceAccess([GROUPS_SETTINGS_SCOPE], "admin")).toBe("none");
    expect(grantedGoogleWorkspaceAccess(readwrite, "admin-reports")).toBe("readwrite");
    expect(grantedGoogleWorkspaceAccess(readwrite, "admin-datatransfer")).toBe("readwrite");
    expect(grantedGoogleWorkspaceAccess(readonly, "admin-reports")).toBe("readonly");
    expect(grantedGoogleWorkspaceAccess(readonly, "admin-datatransfer")).toBe("readonly");
    expect(isGoogleWorkspaceCapability("groupssettings")).toBe(false);
  });
});

describe("Workspace admin extras: Reports and Data Transfer", () => {
  const ADMIN = "https://www.googleapis.com/auth/admin";
  // The Directory scopes a read/write admin connection held before the extras existed.
  const directoryOnly = googleWorkspaceScopes(
    normalizeGoogleWorkspaceOptions({ services: ["admin"], access: "readwrite" }),
  ).filter((scope) => !scope.includes("admin.reports.") && !scope.includes("admin.datatransfer"));

  it("keeps Directory access for a connection approved before the extras, and reports the extras as missing", () => {
    expect(grantedGoogleWorkspaceAccess(directoryOnly, "admin")).toBe("readwrite");
    expect(grantedGoogleWorkspaceAccess(directoryOnly, "admin-reports")).toBe("none");
    expect(grantedGoogleWorkspaceAccess(directoryOnly, "admin-datatransfer")).toBe("none");
  });

  it("never gives an extra more access than the Directory grant", () => {
    const reports = [`${ADMIN}.reports.audit.readonly`, `${ADMIN}.reports.usage.readonly`];
    expect(grantedGoogleWorkspaceAccess(reports, "admin-reports")).toBe("none");
    expect(grantedGoogleWorkspaceAccess([`${ADMIN}.datatransfer`], "admin-datatransfer")).toBe("none");
    const readonlyDirectory = googleWorkspaceScopes(
      normalizeGoogleWorkspaceOptions({ services: ["admin"], access: "readonly" }),
    );
    expect(grantedGoogleWorkspaceAccess([...readonlyDirectory, `${ADMIN}.datatransfer`], "admin-datatransfer")).toBe(
      "readonly",
    );
  });

  it("is never requested without Workspace admin", () => {
    const scopes = googleWorkspaceScopes(normalizeGoogleWorkspaceOptions({ services: ["drive"], access: "readwrite" }));
    expect(scopes.some((scope) => scope.startsWith(`${ADMIN}.`))).toBe(false);
    expect(normalizeGoogleWorkspaceOptions({ services: ["admin"] }).services).toEqual(["admin"]);
    expect(() => normalizeGoogleWorkspaceOptions({ services: ["admin-reports"] })).toThrow("services must use");
  });
});

describe("YouTube (read-only)", () => {
  const YOUTUBE_READONLY = "https://www.googleapis.com/auth/youtube.readonly";

  it("requests only youtube.readonly and YouTube Data API v3, even when access is readwrite", () => {
    const readonly = getGoogleWorkspaceConnectionRequirements(
      { services: ["youtube"], access: "readonly" },
      { callbackUrl: CALLBACK_URL },
    );
    expect(readonly.apis).toEqual(["YouTube Data API v3"]);
    expect(readonly.scopes).toEqual([
      "openid",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
      YOUTUBE_READONLY,
    ]);

    const readwrite = getGoogleWorkspaceConnectionRequirements(
      { services: ["youtube"], access: "readwrite" },
      { callbackUrl: CALLBACK_URL },
    );
    expect(readwrite.apis).toEqual(["YouTube Data API v3"]);
    expect(readwrite.scopes).toEqual(readonly.scopes);

    // Combined with a read/write service: calendar gets read/write, YouTube stays read-only.
    const mixed = getGoogleWorkspaceConnectionRequirements(
      { services: ["calendar", "youtube"], access: "readwrite" },
      { callbackUrl: CALLBACK_URL },
    );
    expect(mixed.apis).toEqual(["Google Calendar API", "YouTube Data API v3"]);
    expect(mixed.scopes).toEqual([
      "openid",
      "https://www.googleapis.com/auth/calendar",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
      YOUTUBE_READONLY,
    ]);
    expect(mixed.scopes).not.toContain("https://www.googleapis.com/auth/youtube");
    expect(mixed.scopes).not.toContain("https://www.googleapis.com/auth/youtube.force-ssl");
  });

  it("reports YouTube only as readonly or none, never readwrite", () => {
    expect(grantedGoogleWorkspaceAccess([YOUTUBE_READONLY], "youtube")).toBe("readonly");
    expect(grantedGoogleWorkspaceAccess(["https://www.googleapis.com/auth/youtube"], "youtube")).toBe("none");
    expect(grantedGoogleWorkspaceAccess([], "youtube")).toBe("none");
    expect(isReadOnlyGoogleWorkspaceService("youtube")).toBe(true);
    for (const service of GOOGLE_WORKSPACE_SERVICES.filter((entry) => entry !== "youtube")) {
      expect(isReadOnlyGoogleWorkspaceService(service), service).toBe(false);
    }
  });

  it("is never requested unless youtube is selected, leaving existing services unchanged", () => {
    const existing = ["admin", "calendar", "docs", "drive", "gmail", "sheets", "slides", "tasks"] as const;
    for (const access of ["readonly", "readwrite"] as const) {
      const scopes = googleWorkspaceScopes(normalizeGoogleWorkspaceOptions({ services: [...existing], access }));
      expect(scopes.some((scope) => scope.includes("youtube"))).toBe(false);
    }
  });
});

describe("Google OAuth client redirect URI refusal", () => {
  const CLIENT_SECRET = "GOCSPX-refusal-fixture-value"; // secret-scan-ok: test fixture, not a credential
  const ADD_CALLBACK = `add ${CALLBACK_URL} as an authorised redirect URI in the Google OAuth client.`;
  const DOWNLOAD_AGAIN =
    "If you added the URI after downloading the client JSON, download the JSON again and save the new file.";

  function clientMaterial(web: Record<string, unknown>): Buffer {
    return Buffer.from(
      JSON.stringify({
        web: {
          client_id: "refusal-client.apps.googleusercontent.com",
          client_secret: CLIENT_SECRET, // secret-scan-ok: test fixture
          auth_uri: "https://accounts.google.com/o/oauth2/auth",
          token_uri: "https://oauth2.googleapis.com/token",
          ...web,
        },
      }),
      "utf8",
    );
  }

  /** The refusal for a client, checked for the parts every refusal must keep. */
  function refusal(web: Record<string, unknown>): string {
    let thrown: unknown;
    try {
      parseGoogleOAuthWebClient(clientMaterial(web), CALLBACK_URL);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(GoogleOAuthRedirectUriError);
    expect(isThrownPlatformRefusal(thrown)).toBe(true);
    const message = (thrown as Error).message;
    expect(message.startsWith(ADD_CALLBACK)).toBe(true);
    expect(message.endsWith(DOWNLOAD_AGAIN)).toBe(true);
    expect(message).not.toContain(CLIENT_SECRET);
    expect(message).not.toContain("GOCSPX");
    // Whatever the client lists, the refusal is one line of printable ASCII:
    // anything else in an entry is shown as its code point.
    expect(message).toMatch(/^[\x20-\x7E]*$/u);
    return message;
  }

  it("still accepts the exact callback, so only the refusal changed", () => {
    expect(parseGoogleOAuthWebClient(clientMaterial({ redirect_uris: [CALLBACK_URL] }), CALLBACK_URL)).toEqual({
      clientId: "refusal-client.apps.googleusercontent.com",
      clientSecret: CLIENT_SECRET, // secret-scan-ok: test fixture
    });
  });

  it("says the client lists none when it has no redirect URIs", () => {
    expect(refusal({})).toBe(`${ADD_CALLBACK} The client's authorised redirect URIs: none. ${DOWNLOAD_AGAIN}`);
    expect(refusal({ redirect_uris: [] })).toContain("The client's authorised redirect URIs: none.");
    expect(refusal({ redirect_uris: "not-a-list" })).toContain("The client's authorised redirect URIs: none.");
  });

  it("names the origin listed only under JavaScript origins", () => {
    const message = refusal({ javascript_origins: ["https://tenant.example.test"] });
    expect(message).toContain("The client's authorised redirect URIs: none.");
    expect(message).toContain(
      "https://tenant.example.test is listed under Authorised JavaScript origins, which Google does not use for redirects; add the full callback under Authorised redirect URIs.",
    );
    // Another instance's origin there is not this mistake.
    expect(refusal({ javascript_origins: ["https://other.example.test"] })).not.toContain("JavaScript origins");
  });

  it("points at a trailing slash", () => {
    expect(refusal({ redirect_uris: [`${CALLBACK_URL}/`] })).toBe(
      `${ADD_CALLBACK} The client's authorised redirect URIs: "${CALLBACK_URL}/". The closest, "${CALLBACK_URL}/", differs in trailing slash (the entry ends with /, the callback does not). ${DOWNLOAD_AGAIN}`,
    );
  });

  it("points at http instead of https", () => {
    const message = refusal({ redirect_uris: ["http://tenant.example.test/oauth/google-workspace/callback"] });
    expect(message).toContain(
      'The closest, "http://tenant.example.test/oauth/google-workspace/callback", differs in scheme (http instead of https).',
    );
  });

  it("points at a different host on the same path", () => {
    const message = refusal({ redirect_uris: ["https://other.example.test/oauth/google-workspace/callback"] });
    expect(message).toContain("differs in host (other.example.test instead of tenant.example.test).");
  });

  it("points at a different path on the same host", () => {
    const message = refusal({ redirect_uris: ["https://tenant.example.test/oauth/callback"] });
    expect(message).toContain(
      'The closest, "https://tenant.example.test/oauth/callback", differs in path (/oauth/callback instead of /oauth/google-workspace/callback).',
    );
  });

  it("picks the nearest of several entries and names every difference it has", () => {
    const message = refusal({
      redirect_uris: [
        "not a url",
        "https://other.example.test/elsewhere",
        "http://tenant.example.test:8080/oauth/google-workspace/callback/",
        `${CALLBACK_URL}/`,
      ],
    });
    expect(message).toContain(`The closest, "${CALLBACK_URL}/", differs in trailing slash`);
    // A slip of scheme, port and path on the right host beats another host.
    expect(
      refusal({
        redirect_uris: [
          "https://other.example.test/elsewhere/deeper",
          "http://tenant.example.test:8080/oauth/google-workspace/callback",
        ],
      }),
    ).toContain(
      'The closest, "http://tenant.example.test:8080/oauth/google-workspace/callback", differs in scheme (http instead of https), port (8080 instead of the default).',
    );
    expect(refusal({ redirect_uris: ["http://tenant.example.test:8080/x?y=1"] })).toContain(
      'The closest, "http://tenant.example.test:8080/x?y=1", differs in scheme (http instead of https), port (8080 instead of the default), path (/x instead of /oauth/google-workspace/callback), a query string or fragment, which the callback does not have.',
    );
    // An entry that is not a URL ranks below every one that is.
    expect(
      refusal({
        redirect_uris: [
          "https://tenant.example.test:99999/oauth/google-workspace/callback",
          "https://other.example.test/elsewhere",
        ],
      }),
    ).toContain('The closest, "https://other.example.test/elsewhere", differs in host');
  });

  it("says why an entry is not a URL when none of them is", () => {
    expect(refusal({ redirect_uris: ["tenant.example.test/oauth/google-workspace/callback", "also-not"] })).toContain(
      'None of them is a valid URL: the first, "tenant.example.test/oauth/google-workspace/callback", does not start with a scheme such as https://.',
    );
    expect(refusal({ redirect_uris: ["https://tenant.example.test:99999/oauth/google-workspace/callback"] })).toContain(
      'None of them is a valid URL: the first, "https://tenant.example.test:99999/oauth/google-workspace/callback", has a missing or invalid host or port.',
    );
    expect(refusal({ redirect_uris: ["not a url", "also not"] })).toContain(
      'None of them is a valid URL: the first, "not<U+0020>a<U+0020>url", does not start with a scheme such as https:// and has a character the callback does not have (U+0020).',
    );
  });

  describe("an entry that differs from the callback only in characters that do not show", () => {
    // A leading mark or byte order mark, quotes around the entry, a quote in
    // the host and a trailing zero-width space, mark or no-break space: each
    // looks like the callback, and is the entry an operator sure they added
    // it is looking at (#65).
    const lookalikes = [
      { where: "a leading mark", name: "U+200E", entry: `\u200E${CALLBACK_URL}`, shown: `<U+200E>${CALLBACK_URL}` },
      { where: "a byte order mark", name: "U+FEFF", entry: `\uFEFF${CALLBACK_URL}`, shown: `<U+FEFF>${CALLBACK_URL}` },
      {
        where: "quotes around the entry",
        name: "U+0022",
        entry: `"${CALLBACK_URL}"`,
        shown: `<U+0022>${CALLBACK_URL}<U+0022>`,
      },
      {
        where: "a quote in the host",
        name: "U+0022",
        entry: 'https://ten"ant.example.test/oauth/google-workspace/callback',
        shown: "https://ten<U+0022>ant.example.test/oauth/google-workspace/callback",
      },
      {
        where: "a trailing zero-width space",
        name: "U+200B",
        entry: `${CALLBACK_URL}\u200B`,
        shown: `${CALLBACK_URL}<U+200B>`,
      },
      { where: "a trailing mark", name: "U+200E", entry: `${CALLBACK_URL}\u200E`, shown: `${CALLBACK_URL}<U+200E>` },
      {
        where: "a trailing no-break space",
        name: "U+00A0",
        entry: `${CALLBACK_URL}\u00A0`,
        shown: `${CALLBACK_URL}<U+00A0>`,
      },
    ];

    it.each(lookalikes)("shows $where where it is and names it as the only difference", ({ name, entry, shown }) => {
      const message = refusal({ redirect_uris: [entry] });
      expect(message).toBe(
        `${ADD_CALLBACK} The client's authorised redirect URIs: "${shown}". The closest, "${shown}", differs in a character the callback does not have (${name}). ${DOWNLOAD_AGAIN}`,
      );
      expect(message).not.toContain(`"${CALLBACK_URL}"`);
    });

    it.each(lookalikes)("still picks the entry with $where over another address", ({ name, entry, shown }) => {
      const message = refusal({ redirect_uris: ["https://other.example.test/x", entry] });
      expect(message).toContain(
        `The closest, "${shown}", differs in a character the callback does not have (${name}).`,
      );
      expect(message).not.toContain("tenant.example.test instead of tenant.example.test");
    });

    it("shows a lookalike letter by code point, beside the host the parser makes of it", () => {
      const message = refusal({ redirect_uris: ["https://ten\u0430nt.example.test/oauth/google-workspace/callback"] });
      expect(message).toContain(
        'The closest, "https://ten<U+0430>nt.example.test/oauth/google-workspace/callback", differs in host (xn--tennt-6ve.example.test instead of tenant.example.test), a character the callback does not have (U+0430).',
      );
    });

    it("cannot be forged by an entry that spells out an escape", () => {
      expect(refusal({ redirect_uris: ["https://tenant.example.test/<U+200E>"] })).toContain(
        '"https://tenant.example.test/<U+003C>U+200E>"',
      );
    });

    it("caps the escapes it shows and the characters it names", () => {
      const flood = refusal({ redirect_uris: [`${CALLBACK_URL}${"\u200B".repeat(5_000)}`] });
      expect(flood).toContain("differs in a character the callback does not have (U+200B).");
      expect(flood.length).toBeLessThan(1_000);
      const spaces = Array.from({ length: 50 }, (_, index) => String.fromCodePoint(0x2000 + index)).join("");
      expect(refusal({ redirect_uris: [`${CALLBACK_URL}${spaces}`] })).toContain(
        "characters the callback does not have (U+2000, U+2001, U+2002, U+2003, U+2004 and 45 more).",
      );
    });
  });

  it("names the first five entries and counts the rest", () => {
    const uris = Array.from({ length: 12 }, (_, index) => `https://host-${index}.example.test/callback`);
    const message = refusal({ redirect_uris: uris });
    expect(message).toContain(
      `The client's authorised redirect URIs: ${uris
        .slice(0, 5)
        .map((uri) => `"${uri}"`)
        .join(", ")} and 7 more.`,
    );
    for (const uri of uris.slice(5)) {
      expect(message).not.toContain(uri);
    }
    // A single enormous entry is cut short rather than echoed whole.
    const long = `https://tenant.example.test/${"a".repeat(5_000)}`;
    const capped = refusal({ redirect_uris: [long] });
    expect(capped).not.toContain("a".repeat(200));
    expect(capped.length).toBeLessThan(1_000);
  });

  it("shows newlines, control characters and quotes as code points so an entry cannot forge the message", () => {
    // NEL, line separator, right-to-left override and zero-width space.
    const invisible = String.fromCodePoint(0x85, 0x2028, 0x202e, 0x200b);
    const hostile = `https://tenant.example.test/oauth/forged\r\nError: connected\u0000\u0007\u001b[31m${invisible}" done`;
    const message = refusal({ redirect_uris: [hostile] });
    expect(message).toContain(
      '"https://tenant.example.test/oauth/forged<U+000D><U+000A>Error:<U+0020>connected<U+0000><U+0007><U+001B>[31m<U+0085><U+2028><U+202E><U+200B><U+0022><U+0020>done"',
    );
    expect(message).toContain(
      "characters the callback does not have (U+000D, U+000A, U+0020, U+0000, U+0007 and 6 more).",
    );
    expect(message.split('"').length % 2).toBe(1);
  });

  it("never echoes the client secret, even from a redirect URI that carries it", () => {
    const message = refusal({
      redirect_uris: [`https://tenant.example.test/${CLIENT_SECRET}`, `https://${CLIENT_SECRET}.example.test/x`],
      javascript_origins: [`https://${CLIENT_SECRET}.example.test`],
    });
    expect(message).toContain('"[redacted]"');
    // The parser lowercases a host, so a closest entry whose host is the
    // secret must not leak it in lower case either.
    const inHost = refusal({
      redirect_uris: [`https://${CLIENT_SECRET}.example.test/oauth/google-workspace/callback`],
    });
    expect(inHost).toContain("differs in host ([redacted] instead of tenant.example.test).");
    expect(inHost.toLowerCase()).not.toContain(CLIENT_SECRET.toLowerCase());
    // Split by an escaped character, it is still recognised.
    const split = `${CLIENT_SECRET.slice(0, 6)}\u0000${CLIENT_SECRET.slice(6)}`;
    const splitMessage = refusal({ redirect_uris: [`https://tenant.example.test/${split}`] });
    // The parser percent-encodes the escaped character, so the parsed path is
    // redacted with the entry rather than echoed, and so are the characters.
    expect(splitMessage).toContain(
      'The closest, "[redacted]", differs in path ([redacted] instead of /oauth/google-workspace/callback), characters the callback does not have ([redacted]).',
    );
    // Percent-encoded by the file itself, it is still recognised.
    const encoded = `%47${CLIENT_SECRET.slice(1)}`;
    const encodedMessage = refusal({ redirect_uris: [`https://tenant.example.test/${encoded}`] });
    expect(encodedMessage).not.toContain(encoded);
    expect(encodedMessage).toContain('"[redacted]"');
    // A malformed escape elsewhere in the entry does not stop the encoded
    // secret being recognised, and neither does encoding it twice.
    const afterMalformed = refusal({ redirect_uris: [`https://tenant.example.test/%ZZ/${encoded}`] });
    expect(afterMalformed).not.toContain(encoded);
    expect(afterMalformed).toContain('"[redacted]"');
    const doubled = `%2547${CLIENT_SECRET.slice(1)}`;
    const doubledMessage = refusal({ redirect_uris: [`https://tenant.example.test/${doubled}`] });
    expect(doubledMessage).not.toContain(doubled);
    expect(doubledMessage).toContain('"[redacted]"');
  });

  it("names a bare ? or # after the callback as the difference", () => {
    for (const suffix of ["?", "#"]) {
      const message = refusal({ redirect_uris: [`${CALLBACK_URL}${suffix}`] });
      expect(message).toContain("a query string or fragment, which the callback does not have");
    }
  });

  it("names the Vault item and when it was saved, without a secret", () => {
    const error = new GoogleOAuthRedirectUriError(ADD_CALLBACK);
    const withItem = error.withVaultItem({ id: "vault-item-1", updatedAt: Date.UTC(2026, 9, 13, 9, 30) });
    expect(withItem).toBeInstanceOf(GoogleOAuthRedirectUriError);
    expect(withItem.message).toBe(
      `${ADD_CALLBACK} Player One read this client from Vault item vault-item-1, last saved 2026-10-13T09:30:00.000Z.`,
    );
    expect(error.withVaultItem({ id: "vault-item-1", updatedAt: Number.NaN }).message).toContain(
      "Vault item vault-item-1, with no recorded save time.",
    );
    expect(error.withVaultItem({ id: "vault-item-1", updatedAt: 1e20 }).message).toContain(
      "with no recorded save time.",
    );
  });
});
