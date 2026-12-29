import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeOptionalSecretInput } from "../utils/normalize-secret-input.js";
import { AMAZON_BEDROCK_PROVIDER_ID } from "./amazon-bedrock-region.js";
import { hasAnthropicVertexAvailableAuth } from "./anthropic-vertex-provider.js";
import { GCP_VERTEX_CREDENTIALS_MARKER } from "./model-auth-markers.js";
import { normalizeProviderIdForAuth } from "./provider-id.js";

/**
 * The host's own Google Cloud identity, for the two Vertex providers, which
 * authenticate with Application Default Credentials (a service-account file
 * or the metadata server) rather than with a key Player One holds. Player One
 * never reads that credential: Google's client does, at dispatch, so the
 * answer here is a marker saying it is there, never a key.
 *
 * An API key in the environment is never one of these (operator, 2026-11-12:
 * a provider key in the environment is never used to call a provider), so
 * `GOOGLE_CLOUD_API_KEY` is not read. Amazon Bedrock's host credentials are
 * the AWS SDK's own chain, read by pi-ai's Bedrock adapter in `aws-sdk` mode
 * (model-auth.ts `hasBedrockHostAuth`), and need no marker here.
 */
export type HostCloudCredential = { apiKey: string; source: string };

/** Providers that use the host's own cloud login, whatever address their entry points at. */
export const HOST_CLOUD_PROVIDERS: ReadonlySet<string> = new Set([
  AMAZON_BEDROCK_PROVIDER_ID,
  "google-vertex",
  "anthropic-vertex",
]);

function hasGoogleVertexAdc(env: NodeJS.ProcessEnv): boolean {
  const explicitCredentialsPath = normalizeOptionalSecretInput(env.GOOGLE_APPLICATION_CREDENTIALS);
  const credentialsExist = explicitCredentialsPath
    ? existsSync(explicitCredentialsPath)
    : existsSync(join(homedir(), ".config", "gcloud", "application_default_credentials.json"));
  const hasProject = Boolean(
    normalizeOptionalSecretInput(env.GOOGLE_CLOUD_PROJECT) || normalizeOptionalSecretInput(env.GCLOUD_PROJECT),
  );
  const hasLocation = Boolean(normalizeOptionalSecretInput(env.GOOGLE_CLOUD_LOCATION));
  return credentialsExist && hasProject && hasLocation;
}

/** The marker for the host's Vertex credentials, or null when the provider is not a Vertex one or the host has none. */
export function resolveHostCloudCredential(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): HostCloudCredential | null {
  const normalized = normalizeProviderIdForAuth(provider);
  if (normalized === "google-vertex" && hasGoogleVertexAdc(env)) {
    return { apiKey: GCP_VERTEX_CREDENTIALS_MARKER, source: "gcloud adc" }; // secret-scan-ok: marker, not credential material
  }
  if (normalized === "anthropic-vertex" && hasAnthropicVertexAvailableAuth(env)) {
    return { apiKey: GCP_VERTEX_CREDENTIALS_MARKER, source: "gcloud adc" }; // secret-scan-ok: marker, not credential material
  }
  return null;
}
