import { optionalEmail } from "../google-workspace-config.js";
import { cloudDriveManifest, noClientOptions } from "./manifest.js";
import { providerCall, refusedProbe } from "./provider-http.js";
import type { CloudDriveDescriptor } from "./types.js";

const ME_URL = "https://api.box.com/2.0/users/me?fields=login";

/**
 * Box. Its refresh tokens work once (each refresh returns a new one and voids
 * the old) and lapse after 60 days unused, so only the gateway's projector ever
 * refreshes, and a Box connection nobody syncs for two months needs
 * reconnecting. Box reports no granted scopes, so readiness cannot prove write
 * access: a missing write scope surfaces on the first sync.
 */
const BOX_API = [
  {
    capability: "api",
    label: "Box API",
    host: "api.box.com",
    pathPrefixes: ["/2.0/"],
    // Asked for by `fields`: a preview link that carries a token of its own, and a download link,
    // the file's own or its shared link's, that needs none.
    tokenFreeLinks: [{ keys: ["expiring_embed_link", "download_url"] }],
  },
  { capability: "upload", label: "Box upload API", host: "upload.box.com", pathPrefixes: ["/api/2.0/"] },
];

export const BOX_DESCRIPTOR: CloudDriveDescriptor = {
  id: "box",
  label: "Box",
  accountNoun: "Box account",
  clientTags: ["cloud-drive"],
  connectedTags: ["cloud-drive"],
  apiTargets: BOX_API,
  manifest: cloudDriveManifest({
    api: BOX_API,
    id: "box",
    label: "Box",
    description: "Sync workspace folders with a Box account through the user's own Box app.",
    optionsDescription:
      "Player One signs in to Box through a Custom App you create in the Box Developer Console. Enter the app's client ID.",
    optionFields: [
      {
        type: "text",
        id: "clientId",
        label: "Client ID",
        description: "From the app's Configuration tab, under OAuth 2.0 Credentials.",
        required: true,
      },
    ],
    secretLabel: "Client secret",
    secretDescription: "Copy the client secret from the same OAuth 2.0 Credentials section.",
  }),
  normalizeClientOptions: noClientOptions,
  authorizeUrl: () => "https://account.box.com/api/oauth2/authorize",
  tokenUrl: () => "https://api.box.com/oauth2/token",
  requestedScopes: [],
  scopeOnTokenRequest: false,
  requiredScopes: [],
  identify: async (call) => {
    const { status, body } = await providerCall({ ...call, url: ME_URL });
    return status === 200 ? optionalEmail(body.login) : undefined;
  },
  revoke: async (call) => {
    const { status } = await providerCall({
      accessToken: "",
      fetch: call.fetch,
      timeoutMs: call.timeoutMs,
      url: "https://api.box.com/oauth2/revoke",
      method: "POST",
      authorize: false,
      form: new URLSearchParams({
        client_id: call.bundle.clientId,
        client_secret: call.bundle.clientSecret, // secret-scan-ok: trusted revocation request
        token: call.bundle.refreshToken, // secret-scan-ok: trusted revocation request
      }),
    });
    if (status !== 200) {
      throw new Error("revocation_failed");
    }
  },
  probeDrive: async (call) => {
    const { status, body } = await providerCall({ ...call, url: ME_URL });
    if (status === 200) {
      const accountEmail = optionalEmail(body.login);
      return { status: "ready", ...(accountEmail ? { accountEmail } : {}), remoteOptions: {} };
    }
    return refusedProbe(status);
  },
  requirements: () => ({
    consoleUrl: "https://app.box.com/developers/console",
    appType: "Custom App with User Authentication (OAuth 2.0)",
    permissions: ["Read all files and folders stored in Box", "Write all files and folders stored in Box"],
    notes: [
      "Add the callback URL as a Redirect URI on the app's Configuration tab and save the changes.",
      "Tick both listed Application Scopes.",
      "A Box enterprise may have to approve the custom app in the Admin Console before its users can authorise it.",
      "A Box connection that is not used for 60 days has to be reconnected.",
    ],
  }),
};
