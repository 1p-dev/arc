import { optionalEmail } from "../google-workspace-config.js";
import { cloudDriveManifest, noClientOptions } from "./manifest.js";
import { providerCall, refusedProbe } from "./provider-http.js";
import type { CloudDriveDescriptor } from "./types.js";

const ACCOUNT_URL = "https://api.dropboxapi.com/2/users/get_current_account";

/**
 * The Dropbox app permissions folder sync needs. `account_info.read` is the one
 * people miss: without it Dropbox will not say which namespace the account
 * uses, and a Business member's team folders cannot be listed (#296).
 */
export const DROPBOX_REQUIRED_SCOPES = [
  "account_info.read",
  "files.metadata.read",
  "files.metadata.write",
  "files.content.read",
  "files.content.write",
] as const;

/**
 * The rclone option a Dropbox account needs, from its `root_info`. Dropbox's
 * own test for "this member is on a team space" is that the root and home
 * namespaces differ, so that is the only case that pins one; a personal account
 * keeps rclone's default.
 */
export function dropboxTeamNamespaceParams(rootInfo: unknown): Record<string, string> {
  if (!rootInfo || typeof rootInfo !== "object") {
    return {};
  }
  const { root_namespace_id: root, home_namespace_id: home } = rootInfo as Record<string, unknown>;
  if (typeof root !== "string" || !root || typeof home !== "string" || !home || root === home) {
    return {};
  }
  return { root_namespace: root };
}

function refusalSummary(body: Record<string, unknown>): string {
  return typeof body.error_summary === "string" ? body.error_summary : "";
}

const DROPBOX_API = [
  { capability: "api", label: "Dropbox API", host: "api.dropboxapi.com", pathPrefixes: ["/2/"] },
  { capability: "content", label: "Dropbox content API", host: "content.dropboxapi.com", pathPrefixes: ["/2/"] },
];

export const DROPBOX_DESCRIPTOR: CloudDriveDescriptor = {
  id: "dropbox",
  label: "Dropbox",
  accountNoun: "Dropbox account",
  clientTags: ["cloud-drive"],
  connectedTags: ["cloud-drive"],
  apiTargets: DROPBOX_API,
  manifest: cloudDriveManifest({
    api: DROPBOX_API,
    id: "dropbox",
    label: "Dropbox",
    description: "Sync workspace folders with a Dropbox account through the user's own Dropbox app.",
    optionsDescription:
      "Player One signs in to Dropbox through an app you create in the Dropbox App Console. Enter the app's key.",
    optionFields: [
      {
        type: "text",
        id: "clientId",
        label: "App key",
        description: "From the app's Settings tab in the Dropbox App Console.",
        required: true,
      },
    ],
    secretLabel: "App secret",
    secretDescription: "Copy the app secret from the same Settings tab (select Show first).",
  }),
  normalizeClientOptions: noClientOptions,
  authorizeUrl: () => "https://www.dropbox.com/oauth2/authorize",
  tokenUrl: () => "https://api.dropboxapi.com/oauth2/token",
  // The grant takes the app's own permissions; `requiredScopes` checks them.
  requestedScopes: [],
  scopeOnTokenRequest: false,
  extraAuthorizeParams: () => ({ token_access_type: "offline" }),
  requiredScopes: DROPBOX_REQUIRED_SCOPES,
  identify: async (call) => {
    const { status, body } = await providerCall({ ...call, url: ACCOUNT_URL, method: "POST" });
    return status === 200 ? optionalEmail(body.email) : undefined;
  },
  revoke: async (call) => {
    // Revoking the access token disables its refresh token too.
    const { status } = await providerCall({
      accessToken: await call.accessToken(),
      fetch: call.fetch,
      timeoutMs: call.timeoutMs,
      url: "https://api.dropboxapi.com/2/auth/token/revoke",
      method: "POST",
    });
    if (status !== 200) {
      throw new Error("revocation_failed");
    }
  },
  probeDrive: async (call) => {
    const { status, body } = await providerCall({ ...call, url: ACCOUNT_URL, method: "POST" });
    if (status === 200) {
      const accountEmail = optionalEmail(body.email);
      return {
        status: "ready",
        ...(accountEmail ? { accountEmail } : {}),
        remoteOptions: dropboxTeamNamespaceParams(body.root_info),
      };
    }
    if (status === 401 && refusalSummary(body).includes("missing_scope")) {
      return { status: "missing_scope" };
    }
    return refusedProbe(status);
  },
  requirements: () => ({
    consoleUrl: "https://www.dropbox.com/developers/apps",
    permissions: [...DROPBOX_REQUIRED_SCOPES],
    accessType: "Full Dropbox",
    notes: [
      "Create a Scoped access app with Full Dropbox access.",
      "Add the callback URL under OAuth 2 Redirect URIs on the Settings tab.",
      "Tick every listed permission on the Permissions tab and select Submit before connecting.",
      "An app in development status can link a limited number of users until Dropbox approves it for production.",
    ],
  }),
};
