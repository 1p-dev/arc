import type { VaultStoredItem } from "../vault/types.js";
import { parseGoogleOAuthWebClient, type GoogleOAuthWebClient } from "./google-workspace-config.js";
import {
  GOOGLE_WORKSPACE_BROKER_CONSUMER,
  parseGoogleWorkspaceOAuthBundle,
} from "./google-workspace-oauth.js";

export type GoogleOAuthClientSource = "captured-client" | "connected-bundle";

export function assertGoogleOAuthClientSource(item: VaultStoredItem): GoogleOAuthClientSource {
  if (item.status !== "active") {
    throw new Error("credentialRef must reference an active Vault item");
  }
  if (item.expiresAt !== undefined) {
    throw new Error("save the Google OAuth client permanently before starting the connection");
  }
  if (item.metadata.kind === "oauth-bundle") {
    if (item.metadata.provenance?.provider !== GOOGLE_WORKSPACE_BROKER_CONSUMER) {
      throw new Error("credentialRef must reference an existing Google Workspace connection");
    }
    return "connected-bundle";
  }
  if (item.metadata.kind !== "credential-bundle" && item.metadata.kind !== "secret-text") {
    throw new Error(
      "credentialRef must reference captured Google OAuth client JSON or an existing Google Workspace connection",
    );
  }
  if (
    item.metadata.provenance?.sourceType !== "user-prompt" &&
    !item.metadata.tags.includes("user-prompt")
  ) {
    throw new Error("credentialRef must come from Easy secure browser capture");
  }
  if (!item.metadata.tags.includes("user-supplied")) {
    throw new Error("credentialRef must come from Easy secure browser capture");
  }
  return "captured-client";
}

export function parseGoogleOAuthClientSourceMaterial(input: {
  source: GoogleOAuthClientSource;
  material: Uint8Array;
  expectedCallbackUrl: string;
}): GoogleOAuthWebClient {
  if (input.source === "captured-client") {
    return parseGoogleOAuthWebClient(input.material, input.expectedCallbackUrl);
  }
  const bundle = parseGoogleWorkspaceOAuthBundle(input.material);
  return {
    clientId: bundle.clientId,
    clientSecret: bundle.clientSecret, // secret-scan-ok: parsed tenant-owned Vault material
  };
}
