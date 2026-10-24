import { createHash } from "node:crypto";
import type { OAuthProvider } from "../orchestration/types.js";
import { CLOUD_DRIVE_PROVIDERS } from "./cloud-drive-providers.js";

/**
 * The deterministic setup chat a Workspaces tile opens when its drive is not
 * ready, and the fixed instruction the main agent receives there. One chat per
 * project and drive, so a second click returns to the same conversation.
 */

export function buildCloudDriveSetupSessionKey(provider: OAuthProvider, projectId: string): string {
  const normalized = projectId.trim();
  if (!normalized) {
    throw new Error("project_id_required");
  }
  const seed = CLOUD_DRIVE_PROVIDERS[provider].setupSeed;
  const hex = createHash("sha256").update(`${seed}\0${normalized}`).digest("hex").slice(0, 32);
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return `agent:main:aa:${uuid}`;
}

export function googleDriveSetupInstruction(): string {
  return [
    "The operator chose Add Google Drive in Workspaces.",
    "The Google Drive tile explained that folder sync uses Drive read/write access, so this click explicitly selected Drive and read/write.",
    "Load the google-workspace skill and its Drive guidance.",
    "Set up this Player One instance's Google Workspace connection for Google Drive with read/write access.",
    "Ask whether they are a Google Workspace or Cloud administrator and whether this is for one Player One instance or several, but do not ask them to choose the service or access level again unless they want to change it.",
    "Check the existing connection first and expand it when possible.",
    "Guide the operator through enabling the Google Drive API and the tenant-owned OAuth flow with direct links and simple directions; ask for a screenshot if Google Cloud is unclear.",
    "Verify the result with a small Drive read, then tell the operator to return to Workspaces and click Add Google Drive again.",
  ].join(" ");
}

/** The same fixed text for every chat and every turn: no instance, project or account detail. */
export function ownAppSetupInstruction(provider: Exclude<OAuthProvider, "gdrive">): string {
  const { label, adapter } = CLOUD_DRIVE_PROVIDERS[provider];
  return [
    `The operator chose Connect to ${label} in Workspaces.`,
    `${label} folder sync signs in through the operator's own ${label} app, which they create in ${label}'s developer console; Player One holds no ${label} app of its own.`,
    `Load the cloud-drives skill, then load its cloud-drive-app-${provider} child with skills_load, and follow it in this chat.`,
    `Check for an existing ${label} connection first with the connections tool (adapter ${adapter}) and reuse or reconnect it when there is one.`,
    `Otherwise take this instance's exact redirect URI from connections requirements, guide the operator through creating the app one console page at a time, capture the app secret only through the setup form's secure field, start the connection and wait for its connection-status card.`,
    `Verify it with connections status, which reports whether the drive is ready, then tell the operator to return to Workspaces, choose Connect storage and click Connect to ${label} again.`,
  ].join(" ");
}

export function cloudDriveSetupInstruction(provider: OAuthProvider): string {
  return provider === "gdrive" ? googleDriveSetupInstruction() : ownAppSetupInstruction(provider);
}

/** Google Drive keeps the key its deliveries were made under; the others share a versioned prefix. */
export function cloudDriveSetupIdempotencyKey(input: {
  provider: OAuthProvider;
  sessionKey: string;
  readiness: string;
  connectionId?: string;
}): string {
  const prefix =
    input.provider === "gdrive"
      ? "workspace-google-drive-setup-v3"
      : `workspace-cloud-drive-setup-v1:${input.provider}`;
  return [prefix, input.sessionKey.slice(-36), input.readiness, input.connectionId ?? "none"].join(":");
}
