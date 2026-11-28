import type { ConnectionManifest, ConnectionSetupGuideStep } from "../types.js";
import { CUSTOM_OAUTH_ADAPTER_ID } from "./config.js";

/**
 * Manifest and setup guide for the built-in Custom OAuth 2.0 connection adapter.
 *
 * All security-sensitive options (endpoints, API base URL, scopes, and read-only vs
 * read-write access) are captured by the owner on the Connections page alongside the
 * client secret and encrypted into the Vault item before consent.
 */

export const CUSTOM_OAUTH_CONNECTION_MANIFEST: ConnectionManifest = {
  id: CUSTOM_OAUTH_ADAPTER_ID,
  label: "Custom OAuth",
  description: "Connect any OAuth 2.0 API using your own client credentials.",
  auth: { kind: "oauth2", bringYourOwnClient: true },
  setup: {
    steps: [
      {
        id: "options",
        stage: "options",
        form: {
          title: "Connect a Custom OAuth service",
          description:
            "Enter the provider's OAuth 2.0 endpoints, scopes, and the exact HTTPS API base URL this token may call. All of these are locked into the Vault item when you save and cannot be changed by an agent.",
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
          submitLabel: "Continue",
        },
      },
      {
        id: "credentials",
        stage: "credentials",
        form: {
          title: "Add your OAuth client credentials",
          description:
            "Register the callback URL in your provider's developer console, then add your client secret (or upload a client JSON file) or pick a client already captured in Vault.",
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
                tags: [CUSTOM_OAUTH_ADAPTER_ID, "oauth-client"],
                aliases: ["custom oauth"],
              },
            },
          ],
          submitLabel: "Review & confirm",
        },
      },
    ],
  },
  capabilities: [
    {
      id: "api",
      label: "API",
      description: "Call the connected OAuth service's pinned HTTPS API without exposing tokens to agents.",
      access: ["readonly", "readwrite"],
    },
  ],
  defaults: {
    access: "readonly",
    maxConcurrentRequests: 4,
  },
};

export function buildCustomOAuthSetupGuide(callbackUrl: string): ConnectionSetupGuideStep[] {
  return [
    {
      title: "Add this redirect URI to your OAuth app",
      body: "In your provider's OAuth client settings, register this exact HTTPS callback URL as an authorized redirect URI. PKCE (S256) is always enabled.",
      copy: { label: "Callback URL", value: callbackUrl },
      tip: "For Google OAuth clients, create a Web application client and include access_type=offline&prompt=consent under More options so Google issues a refresh token.",
    },
  ];
}
