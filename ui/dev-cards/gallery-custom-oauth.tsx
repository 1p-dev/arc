/**
 * Gallery for the Custom OAuth connection flow on `/admin/connections` (`ExternalConnections` + `ConnectDialog` +
 * `CustomOAuthReview`): real page and real dialog over a fake gateway matching the runtime's manifest and RPC
 * payloads. Nothing here ships; served by `vite` from `ui/` at `/dev-cards/gallery-custom-oauth.html` and shot by
 * `gallery-custom-oauth.shoot.mjs` on a browser runner (`RUN_ON_IMAGE=browser`).
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Toaster } from "sonner";
import "../src/index.css";
import type {
  ConnectedAccount,
  ConnectionManifest,
  CustomOAuthNormalizedConfig,
  VaultClientOption,
} from "../src/components/connections/connection-model";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { GatewayContext } from "../src/gateway/store";
import ExternalConnections from "../src/pages/ExternalConnections";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");

const CUSTOM_OAUTH_MANIFEST: ConnectionManifest = {
  id: "custom-oauth",
  label: "Custom OAuth",
  description: "Connect any OAuth 2.0 API using your own client credentials.",
  presentation: { group: "accounts", gives: [], brand: "Custom OAuth", accent: "#4f46e5" },
  setup: {
    steps: [
      {
        id: "options",
        stage: "options",
        form: {
          title: "Connect a Custom OAuth service",
          description:
            "Enter the provider's OAuth 2.0 endpoints, scopes, and the exact HTTPS API base URL this token may call. All of these are locked into the Vault item when you save and cannot be changed by an agent.",
          submitLabel: "Continue",
          fields: [
            {
              type: "text",
              id: "name",
              label: "Connection name",
              description: "A short label for this service (for example YouTube Read-Only or Spotify).",
              placeholder: "YouTube Read-Only",
              required: true,
            },
            {
              type: "text",
              id: "authorizeUrl",
              label: "Authorization URL",
              description: "The provider's OAuth 2.0 authorization endpoint (public HTTPS on port 443).",
              placeholder: "https://accounts.google.com/o/oauth2/v2/auth",
              required: true,
            },
            {
              type: "text",
              id: "tokenUrl",
              label: "Token URL",
              description: "The provider's OAuth 2.0 token endpoint where codes and refresh tokens are exchanged.",
              placeholder: "https://oauth2.googleapis.com/token",
              required: true,
            },
            {
              type: "text",
              id: "apiBaseUrl",
              label: "API base URL",
              description:
                "The exact HTTPS host and path prefix the access token may be sent to. A trailing slash is enforced so /api/ never matches /api-admin.",
              placeholder: "https://youtube.googleapis.com/youtube/v3/",
              required: true,
            },
            {
              type: "text",
              id: "scopes",
              label: "OAuth scopes",
              description: "Space-separated scopes to request. Callback fails if the provider grants fewer scopes.",
              placeholder: "https://www.googleapis.com/auth/youtube.readonly",
              required: true,
            },
            {
              type: "choice",
              id: "access",
              label: "HTTP method access",
              description:
                "Read-only restricts requests to GET and HEAD only. Note that some APIs perform writes on GET while GraphQL APIs read via POST — your provider's OAuth scopes remain the authoritative permission boundary.",
              required: true,
              default: "readonly",
              options: [
                {
                  value: "readonly",
                  label: "Read-only (GET, HEAD)",
                  description: "Allows only GET and HEAD requests to the pinned API prefix.",
                },
                {
                  value: "readwrite",
                  label: "Read & write",
                  description: "Allows GET, HEAD, POST, PUT, PATCH, and DELETE requests.",
                },
              ],
            },
            {
              type: "text",
              id: "revocationUrl",
              label: "Revocation URL (optional)",
              description: "RFC 7009 revocation endpoint called when you disconnect.",
              placeholder: "https://oauth2.googleapis.com/revoke",
              advanced: true,
            },
            {
              type: "choice",
              id: "clientAuthMethod",
              label: "Token endpoint client authentication",
              description: "How client credentials are sent to the token and revocation endpoints.",
              default: "body",
              advanced: true,
              options: [
                { value: "body", label: "Request body (default)" },
                { value: "basic", label: "HTTP Basic header" },
              ],
            },
            {
              type: "text",
              id: "extraAuthorizeParams",
              label: "Extra authorization parameters (optional)",
              description:
                "Extra key=value pairs (separated by & or newlines), for example access_type=offline&prompt=consent for Google offline refresh. Reserved OAuth parameters are blocked.",
              placeholder: "access_type=offline&prompt=consent",
              advanced: true,
            },
            {
              type: "text",
              id: "issuer",
              label: "Expected issuer (optional, RFC 9207)",
              description:
                "Only needed if the provider sends an iss callback parameter that differs from the Authorization URL's origin.",
              placeholder: "https://accounts.google.com",
              advanced: true,
            },
          ],
        },
      },
      {
        id: "credentials",
        stage: "credentials",
        form: {
          title: "Add your OAuth client credentials",
          description:
            "Register the callback URL in your provider's developer console, then add your client secret (or upload a client JSON file) or pick a client already captured in Vault.",
          submitLabel: "Review & confirm",
          fields: [
            {
              type: "text",
              id: "clientId",
              label: "Client ID",
              description: "Required when pasting a plain client secret. Leave blank if uploading a client JSON file.",
              required: false,
            },
            {
              type: "secret",
              id: "credentialRef",
              label: "Client secret or OAuth client JSON",
              description:
                "Paste the client secret or drop your downloaded OAuth client JSON file. Stored encrypted in Vault together with the endpoints you entered.",
              required: true,
              variant: "longText",
              disablePasswordManager: true,
              persist: {
                name: "custom-oauth-client",
                title: "Custom OAuth client",
                description: "Owner-captured custom OAuth client credentials and pinned endpoints.",
                kind: "credential-bundle",
                tags: ["custom-oauth", "oauth-client"],
                aliases: ["custom oauth"],
              },
            },
          ],
        },
      },
    ],
  },
};

const CONNECTED_ACCOUNTS: ConnectedAccount[] = [
  {
    adapter: "custom-oauth",
    label: "Custom OAuth",
    displayName: "YouTube Read-Only",
    apiTarget: "youtube.googleapis.com/youtube/v3/",
    access: "readonly",
    scopes: ["https://www.googleapis.com/auth/youtube.readonly"],
    revocationConfigured: true,
    connectionRef: { source: "connection", provider: "player-one", adapter: "custom-oauth", id: "custom-yt-1" },
    enabled: true,
    gives: [],
    capabilities: [{ id: "api", label: "API" }],
    connectedAt: Date.now() - 3600_000,
  },
  {
    adapter: "custom-oauth",
    label: "Custom OAuth",
    displayName: "Linear Workspace",
    apiTarget: "api.linear.app/graphql/",
    access: "readwrite",
    scopes: ["read", "write"],
    revocationConfigured: false,
    connectionRef: { source: "connection", provider: "player-one", adapter: "custom-oauth", id: "custom-linear-2" },
    enabled: true,
    gives: [],
    capabilities: [{ id: "api", label: "API" }],
    connectedAt: Date.now() - 86_400_000,
  },
];

const VAULT_CLIENTS: VaultClientOption[] = [
  {
    id: "vault-client-google-web",
    title: "Google OAuth Web Client (YouTube)",
    kind: "credential-bundle",
    updatedAt: Date.now() - 1_800_000,
  },
  {
    id: "vault-client-linear-app",
    title: "Linear OAuth Client",
    kind: "secret-text",
    updatedAt: Date.now() - 7_200_000,
  },
];

function normalizeSample(options: Record<string, unknown>): CustomOAuthNormalizedConfig {
  const access = options.access === "readwrite" ? "readwrite" : "readonly";
  const scopesText =
    typeof options.scopes === "string" && options.scopes.trim()
      ? options.scopes.trim()
      : "https://www.googleapis.com/auth/youtube.readonly";
  const revocationUrl =
    typeof options.revocationUrl === "string" && options.revocationUrl.trim()
      ? options.revocationUrl.trim()
      : "https://oauth2.googleapis.com/revoke";
  return {
    name: typeof options.name === "string" && options.name.trim() ? options.name.trim() : "YouTube Read-Only",
    authorizeUrl:
      typeof options.authorizeUrl === "string" && options.authorizeUrl.trim()
        ? options.authorizeUrl.trim()
        : "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl:
      typeof options.tokenUrl === "string" && options.tokenUrl.trim()
        ? options.tokenUrl.trim()
        : "https://oauth2.googleapis.com/token",
    tokenHost: "oauth2.googleapis.com",
    revocationUrl,
    revocationHost: "oauth2.googleapis.com",
    apiHost: "youtube.googleapis.com",
    apiPathPrefixes: ["/youtube/v3/"],
    requestedScopes: scopesText.split(/\s+/u),
    access,
    clientAuthMethod: options.clientAuthMethod === "basic" ? "basic" : "body",
    extraAuthorizeParams: { access_type: "offline", prompt: "consent" },
  };
}

const gateway = {
  status: "connected",
  error: null,
  httpBaseUrl: "https://instance.example.com",
  token: "gallery-preview-token", // secret-scan-ok: gallery stub
  features: new Set<string>(),
  on: () => () => {},
  onStatus: () => () => {},
  request: async (method: string, req: Record<string, unknown> = {}) => {
    switch (method) {
      case "connections.catalogue":
        return {
          ok: true,
          payload: {
            adapters: [CUSTOM_OAUTH_MANIFEST],
            signIn: { ready: true },
            ownerAgentId: "main",
            channelForms: [],
          },
        };
      case "connections.list":
        return { ok: true, payload: { connections: CONNECTED_ACCOUNTS } };
      case "connections.vaultClients":
        return { ok: true, payload: { items: VAULT_CLIENTS } };
      case "connections.requirements": {
        const options = (req.options ?? {}) as Record<string, unknown>;
        return {
          ok: true,
          payload: {
            callbackUrl: "https://instance.example.com/oauth/custom-oauth/callback",
            guide: [
              {
                title: "Add this redirect URI to your OAuth app",
                body: "In your provider's OAuth client settings, register this exact HTTPS callback URL as an authorized redirect URI. PKCE (S256) is always enabled.",
                copy: { label: "Callback URL", value: "https://instance.example.com/oauth/custom-oauth/callback" },
                tip: "For Google OAuth clients, create a Web application client and include access_type=offline&prompt=consent under More options so Google issues a refresh token.",
              },
            ],
            normalized: normalizeSample(options),
          },
        };
      }
      case "channels.status":
        return { ok: true, payload: { channelOrder: [], channelLabels: {}, channels: {}, channelAccounts: {} } };
      case "channels.pairing.list":
        return { ok: true, payload: { requests: [] } };
      case "channels.allowlist.list":
        return { ok: true, payload: { entries: [] } };
      default:
        return { ok: true, payload: {} };
    }
  },
};

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    const id = window.setTimeout(
      () => void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready))),
      600,
    );
    return () => window.clearTimeout(id);
  }, []);

  return (
    <GatewayContext.Provider value={gateway as never}>
      <SiteAssistProvider>
        <TooltipProvider>
          <HeaderSearchProvider>
            <MemoryRouter initialEntries={["/admin/connections"]}>
              <div className="min-h-screen bg-background text-foreground">
                <ExternalConnections />
              </div>
              <Toaster position="bottom-right" />
            </MemoryRouter>
          </HeaderSearchProvider>
        </TooltipProvider>
      </SiteAssistProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
