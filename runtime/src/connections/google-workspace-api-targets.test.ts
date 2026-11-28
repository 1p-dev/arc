import { describe, expect, it } from "vitest";
import {
  GOOGLE_WORKSPACE_API_TARGETS,
  GOOGLE_WORKSPACE_DISCOVERY_TARGETS,
  type GoogleWorkspaceApiCapability,
} from "./google-workspace-api-targets.js";

/**
 * The vault broker admits a request only when its path starts with one of the
 * policy's prefixes, compared byte-wise from position 0
 * (`services/vault/internal/httpbroker/validate.go`, `strings.HasPrefix`).
 * These tests mirror that rule so a table edit that silently stops admitting a
 * required Google API path fails here rather than in a customer's 403.
 *
 * Granting `/drive/v3/` alone did exactly that: every Drive upload goes to
 * `/upload/drive/v3/files`, where the granted prefix sits mid-string and so
 * never matches. See Zendesk 2307 / issue #360.
 */
function admits(prefixes: readonly string[], requestPath: string): boolean {
  return prefixes.some((prefix) => requestPath.startsWith(prefix));
}

/** Real request paths each capability must be able to reach. */
const MUST_ADMIT: Record<GoogleWorkspaceApiCapability, string[]> = {
  admin: [
    "/admin/directory/v1/users?customer=my_customer",
    "/admin/directory/v1/groups/team%40example.com/members",
    "/admin/directory/v1/customer/my_customer/orgunits",
    "/admin/directory/v1/customers/my_customer/chrome/printers",
  ],
  "admin-reports": ["/admin/reports/v1/activity/users/all/applications/login"],
  "admin-datatransfer": ["/admin/datatransfer/v1/transfers"],
  calendar: ["/calendar/v3/calendars/primary/events"],
  docs: ["/v1/documents/1a2b3c"],
  drive: [
    "/drive/v3/files",
    "/drive/v3/files/1a2b3c?alt=media",
    // Media transfer lives on its own path, not under /drive/v3/.
    "/upload/drive/v3/files?uploadType=resumable",
    "/upload/drive/v3/files/1a2b3c?uploadType=media",
  ],
  gmail: [
    "/gmail/v1/users/me/messages/send",
    // Attachments over ~5MB go to the upload path, as with Drive.
    "/upload/gmail/v1/users/me/messages/send?uploadType=resumable",
  ],
  sheets: ["/v4/spreadsheets/1a2b3c/values/A1"],
  slides: ["/v1/presentations/1a2b3c"],
  tasks: ["/tasks/v1/lists/@default/tasks"],
  youtube: [
    "/youtube/v3/channels?part=snippet&mine=true",
    "/youtube/v3/subscriptions?part=snippet&mine=true",
    "/youtube/v3/playlists?part=snippet,contentDetails&mine=true",
    "/youtube/v3/playlistItems?part=snippet&playlistId=PL123",
  ],
};

/** Paths a capability must never reach, even though they look adjacent. */
const MUST_DENY: Partial<Record<GoogleWorkspaceApiCapability, string[]>> = {
  drive: ["/oauth2/v4/token", "/drive/v2/files", "/upload/drive/v2/files", "/driveactivity/v2/activity:query"],
  gmail: ["/gmail/v2/users/me/messages", "/upload/gmail/v2/users/me/messages", "/oauth2/v4/token"],
  calendar: ["/calendar/v2/calendars"],
  // The Admin SDK APIs share the host and the /admin/ root; each admits only its own.
  admin: [
    "/admin/reports/v1/activity/users/all/applications/login",
    "/admin/datatransfer/v1/transfers",
    "/admin/directory/v2/users",
  ],
  "admin-reports": ["/admin/directory/v1/users", "/admin/datatransfer/v1/transfers", "/admin/reports/v2/x"],
  "admin-datatransfer": ["/admin/directory/v1/users", "/admin/reports/v1/activity/users/all/applications/login"],
  youtube: ["/youtube/v2/channels", "/upload/youtube/v3/videos", "/oauth2/v4/token"],
};

describe("google workspace api targets", () => {
  const capabilities = Object.keys(GOOGLE_WORKSPACE_API_TARGETS) as GoogleWorkspaceApiCapability[];

  it.each(capabilities)("admits every path %s must call", (capability) => {
    const { pathPrefixes } = GOOGLE_WORKSPACE_API_TARGETS[capability];
    for (const requestPath of MUST_ADMIT[capability]) {
      expect(admits(pathPrefixes, requestPath), `${capability} must admit ${requestPath}`).toBe(true);
    }
  });

  it.each(capabilities)("denies adjacent paths for %s", (capability) => {
    const { pathPrefixes } = GOOGLE_WORKSPACE_API_TARGETS[capability];
    for (const requestPath of MUST_DENY[capability] ?? []) {
      expect(admits(pathPrefixes, requestPath), `${capability} must deny ${requestPath}`).toBe(false);
    }
  });

  it.each([
    ["drive", "/drive/v3/", "/upload/drive/v3/"],
    ["gmail", "/gmail/v1/", "/upload/gmail/v1/"],
  ] as const)("gives %s both an API and a media prefix", (capability, api, upload) => {
    // Neither prefix covers the other, so dropping either silently disables
    // that half of the capability.
    expect(GOOGLE_WORKSPACE_API_TARGETS[capability].pathPrefixes).toEqual([api, upload]);
    expect(`${upload}files`.startsWith(api)).toBe(false);
    expect(`${api}files`.startsWith(upload)).toBe(false);
  });

  it("keeps Drive's metadata and media prefixes distinct", () => {
    // Neither prefix covers the other, so dropping either one silently
    // disables that half of Drive.
    expect(GOOGLE_WORKSPACE_API_TARGETS.drive.pathPrefixes).toEqual(["/drive/v3/", "/upload/drive/v3/"]);
    expect("/upload/drive/v3/files".startsWith("/drive/v3/")).toBe(false);
    expect("/drive/v3/files".startsWith("/upload/drive/v3/")).toBe(false);
  });

  it("declares prefixes the broker can match on a segment boundary", () => {
    for (const capability of capabilities) {
      const { pathPrefixes } = GOOGLE_WORKSPACE_API_TARGETS[capability];
      expect(pathPrefixes.length, `${capability} needs a prefix`).toBeGreaterThan(0);
      for (const prefix of pathPrefixes) {
        // Leading slash: the broker compares against an absolute path.
        expect(prefix.startsWith("/"), `${prefix} must be absolute`).toBe(true);
        // Trailing slash: without it "/v1" would also admit "/v10/".
        expect(prefix.endsWith("/"), `${prefix} must end at a segment`).toBe(true);
        expect(prefix, "a bare / would grant the whole host").not.toBe("/");
      }
      expect(new Set(pathPrefixes).size).toBe(pathPrefixes.length);
    }
  });

  it("keeps the discovery lane read-only and credential-free", () => {
    for (const target of GOOGLE_WORKSPACE_DISCOVERY_TARGETS) {
      expect(target.methods.every((method) => method === "GET" || method === "HEAD")).toBe(true);
      expect(target.pathPrefixes.every((prefix) => prefix.startsWith("/discovery/"))).toBe(true);
    }
  });
});
