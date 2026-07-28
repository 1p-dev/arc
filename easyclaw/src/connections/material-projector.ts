import {
  EASY_TEST_SERVICE_BROKER_CONSUMER,
  isEasyTestServiceOAuthBundle,
  projectEasyTestServiceBrokerMaterial,
} from "./easy-test-service-oauth.js";
import {
  GOOGLE_WORKSPACE_BROKER_CONSUMER,
  parseGoogleWorkspaceOAuthBundle,
  projectGoogleWorkspaceBrokerMaterial,
  type GoogleWorkspaceMaterialProjectionInput,
} from "./google-workspace-oauth.js";

export type ConnectionBrokerMaterialProjectionInput = GoogleWorkspaceMaterialProjectionInput;

function isGoogleWorkspaceOAuthBundle(material: Uint8Array): boolean {
  try {
    parseGoogleWorkspaceOAuthBundle(material);
    return true;
  } catch {
    return false;
  }
}

export async function projectConnectionBrokerMaterial(
  input: ConnectionBrokerMaterialProjectionInput,
): Promise<Buffer> {
  if (
    isGoogleWorkspaceOAuthBundle(input.material) &&
    input.binding.consumer !== GOOGLE_WORKSPACE_BROKER_CONSUMER
  ) {
    throw new Error("Google Workspace OAuth material requires the Google Workspace consumer");
  }
  if (
    isEasyTestServiceOAuthBundle(input.material) &&
    input.binding.consumer !== EASY_TEST_SERVICE_BROKER_CONSUMER
  ) {
    throw new Error("Easy test service OAuth material requires the easy test service consumer");
  }

  if (input.binding.consumer === GOOGLE_WORKSPACE_BROKER_CONSUMER) {
    return await projectGoogleWorkspaceBrokerMaterial(input);
  }
  if (input.binding.consumer === EASY_TEST_SERVICE_BROKER_CONSUMER) {
    return await projectEasyTestServiceBrokerMaterial(input);
  }
  return input.material;
}
