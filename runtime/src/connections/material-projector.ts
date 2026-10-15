import {
  GOOGLE_WORKSPACE_BROKER_CONSUMER,
  parseGoogleWorkspaceOAuthBundle,
  projectGoogleWorkspaceBrokerMaterial,
  type GoogleWorkspaceMaterialProjectionInput,
} from "./google-workspace-oauth.js";
import { isMicrosoft365OAuthBundle } from "./microsoft-365-oauth.js";
import {
  PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER,
  isPlayerOneTestServiceOAuthBundle,
  projectPlayerOneTestServiceBrokerMaterial,
} from "./player-one-test-service-oauth.js";

export type ConnectionBrokerMaterialProjectionInput = GoogleWorkspaceMaterialProjectionInput;

function isGoogleWorkspaceOAuthBundle(material: Uint8Array): boolean {
  try {
    parseGoogleWorkspaceOAuthBundle(material);
    return true;
  } catch {
    return false;
  }
}

export async function projectConnectionBrokerMaterial(input: ConnectionBrokerMaterialProjectionInput): Promise<Buffer> {
  if (isGoogleWorkspaceOAuthBundle(input.material) && input.binding.consumer !== GOOGLE_WORKSPACE_BROKER_CONSUMER) {
    throw new Error("Google Workspace OAuth material requires the Google Workspace consumer");
  }
  if (
    isPlayerOneTestServiceOAuthBundle(input.material) &&
    input.binding.consumer !== PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER
  ) {
    throw new Error("Player One test service OAuth material requires the Player One test service consumer");
  }
  if (isMicrosoft365OAuthBundle(input.material)) {
    // A mailbox bundle is drawn on by the email channel through the connection
    // runtime only; no broker consumer may ever receive the client secret and
    // refresh token as material.
    throw new Error("Microsoft 365 mailbox OAuth material is not projected through the Vault broker");
  }

  if (input.binding.consumer === GOOGLE_WORKSPACE_BROKER_CONSUMER) {
    return await projectGoogleWorkspaceBrokerMaterial(input);
  }
  if (input.binding.consumer === PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER) {
    return await projectPlayerOneTestServiceBrokerMaterial(input);
  }
  return input.material;
}
