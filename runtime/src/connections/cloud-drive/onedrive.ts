import { optionalEmail } from "../google-workspace-config.js";
import { normalizeMicrosoft365Tenant } from "../microsoft-365-oauth.js";
import { cloudDriveManifest } from "./manifest.js";
import { providerCall, refusedProbe } from "./provider-http.js";
import type { CloudDriveDescriptor } from "./types.js";

const GRAPH = "https://graph.microsoft.com/v1.0";

/**
 * Delegated Microsoft Graph scopes. Files.ReadWrite.All covers the user's
 * OneDrive and the document libraries they can open; Sites.Read.All lets them
 * find SharePoint sites to add; the identity scopes return a refresh token and
 * the account's address.
 */
export const ONEDRIVE_SCOPES = [
  "openid",
  "email",
  "offline_access",
  "User.Read",
  "Files.ReadWrite.All",
  "Sites.Read.All",
] as const;

const ONEDRIVE_DRIVE_TYPES = new Set(["personal", "business", "documentLibrary"]);

function tenantOf(options: Record<string, string>): string {
  return normalizeMicrosoft365Tenant(options.tenant);
}

/**
 * The tenant the caller supplied, or nothing. `common` is the default (the
 * options form prefills it and `tenantOf` falls back to it), so it never
 * overrides the tenant a stored client or connection already carries: a
 * re-consent with no options, or with the form's default, keeps a
 * single-tenant registration on its Directory ID (AADSTS50194 otherwise), the
 * rule the Microsoft 365 mailbox adapter follows.
 */
function suppliedTenant(input: Record<string, unknown>): Record<string, string> {
  const tenant = normalizeMicrosoft365Tenant(input.tenant);
  return tenant === "common" ? {} : { tenant };
}

const ONEDRIVE_API = [
  {
    capability: "graph",
    label: "Microsoft Graph files API",
    host: "graph.microsoft.com",
    pathPrefixes: ["/v1.0/me/drive", "/v1.0/drives/"],
    // Every file in a listing or a lookup comes with a link that downloads it for about an hour, no
    // token needed (`@content.downloadUrl` is the older OneDrive API's name for it). A thumbnail's
    // link carries a token of its own for hours, and the large one shows a page or a picture
    // clearly: from `$expand=thumbnails` anywhere, and from the thumbnails calls themselves. A
    // preview call answers with a viewer that acts as the connected account for whoever opens it:
    // `getUrl`, or `postUrl` with the form fields in `postParameters`.
    tokenFreeLinks: [
      { keys: ["@microsoft.graph.downloadUrl", "@content.downloadUrl", "thumbnails"] },
      { keys: ["url"], onPathsWith: "/thumbnails" },
      { keys: ["getUrl", "postUrl", "postParameters"], onPathsWith: "/preview" },
    ],
  },
];

export const ONEDRIVE_DESCRIPTOR: CloudDriveDescriptor = {
  id: "onedrive",
  label: "OneDrive",
  accountNoun: "OneDrive account",
  clientTags: ["cloud-drive"],
  connectedTags: ["cloud-drive"],
  apiTargets: ONEDRIVE_API,
  manifest: cloudDriveManifest({
    api: ONEDRIVE_API,
    id: "onedrive",
    label: "OneDrive",
    description:
      "Sync workspace folders with OneDrive and SharePoint document libraries through the user's own Microsoft Entra app registration.",
    optionsDescription:
      "Player One signs in to OneDrive through an app registration you create in Microsoft Entra. Enter the registration's details.",
    optionFields: [
      {
        type: "text",
        id: "clientId",
        label: "Application (client) ID",
        description: "From the app registration's Overview page.",
        required: true,
        placeholder: "00000000-0000-0000-0000-000000000000",
      },
      {
        type: "text",
        id: "tenant",
        label: "Directory (tenant) ID",
        description:
          "From the same Overview page. Leave as 'common' only if the registration accepts accounts in any organisation or personal Microsoft accounts.",
        required: true,
        default: "common",
      },
    ],
    secretLabel: "Client secret value",
    secretDescription: "Create a client secret under the registration's Certificates & secrets and paste its Value.",
  }),
  normalizeClientOptions: suppliedTenant,
  authorizeUrl: (options) => `https://login.microsoftonline.com/${tenantOf(options)}/oauth2/v2.0/authorize`,
  tokenUrl: (options) => `https://login.microsoftonline.com/${tenantOf(options)}/oauth2/v2.0/token`,
  requestedScopes: ONEDRIVE_SCOPES,
  scopeOnTokenRequest: true,
  // A first connect lets the person pick the account; a reconnect opens on the one already connected.
  extraAuthorizeParams: (_options, sign): Record<string, string> =>
    sign.accountHint ? { response_mode: "query" } : { response_mode: "query", prompt: "select_account" },
  accountHintParam: "login_hint",
  requiredScopes: ["Files.ReadWrite.All"],
  identify: async (call) => {
    const { status, body } = await providerCall({ ...call, url: `${GRAPH}/me?$select=mail,userPrincipalName` });
    return status === 200 ? (optionalEmail(body.mail) ?? optionalEmail(body.userPrincipalName)) : undefined;
  },
  probeDrive: async (call) => {
    const { status, body } = await providerCall({ ...call, url: `${GRAPH}/me/drive?$select=id,driveType` });
    if (status === 200 && typeof body.id === "string" && body.id) {
      const driveType =
        typeof body.driveType === "string" && ONEDRIVE_DRIVE_TYPES.has(body.driveType) ? body.driveType : "personal";
      return { status: "ready", remoteOptions: { drive_id: body.id, drive_type: driveType } };
    }
    // No OneDrive behind the account: a licence without it, or one never opened.
    if (status === 404 || status === 200) {
      return { status: "drive_unavailable" };
    }
    return refusedProbe(status);
  },
  requirements: (options) => ({
    tenant: tenantOf(options),
    consoleUrl: "https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade",
    platform: "Web",
    permissions: [
      "Microsoft Graph: Files.ReadWrite.All",
      "Microsoft Graph: Sites.Read.All",
      "Microsoft Graph: User.Read",
      "Microsoft Graph: offline_access",
      "Microsoft Graph: openid",
      "Microsoft Graph: email",
    ],
    notes: [
      "Register the callback URL as a Web redirect URI on the app registration.",
      "Add the listed delegated permissions; an administrator may have to grant consent for the organisation.",
      "A single-tenant registration needs its Directory (tenant) ID, not 'common'.",
      "Client secrets expire; note the expiry date and reconnect with a new secret before it passes.",
    ],
  }),
};
