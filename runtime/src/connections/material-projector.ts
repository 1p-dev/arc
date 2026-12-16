import { brokeredBundleProvider } from "./brokered/bundle.js";
import { byoBindingProblem } from "./byo-oauth/binding-check.js";
import { byoBroker } from "./byo-oauth/broker.js";
import { byoBundleProvider } from "./byo-oauth/bundle.js";
import { customOAuthBindingAllowed } from "./custom-oauth/binding-check.js";
import { isCustomOAuthBundle, parseCustomOAuthBundle } from "./custom-oauth/bundle.js";
import { CUSTOM_OAUTH_BROKER_CONSUMER } from "./custom-oauth/config.js";
import { customOAuthBroker } from "./custom-oauth/projector.js";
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

  const brokeredProvider = brokeredBundleProvider(input.material);
  if (brokeredProvider) {
    if (brokeredProvider === GOOGLE_WORKSPACE_BROKER_CONSUMER) {
      if (input.binding.consumer !== GOOGLE_WORKSPACE_BROKER_CONSUMER) {
        throw new Error("Google Workspace OAuth material requires the Google Workspace consumer");
      }
      return await projectGoogleWorkspaceBrokerMaterial(input);
    }
    const registration = brokeredProvider === input.binding.consumer ? byoBroker(brokeredProvider) : undefined;
    if (!registration) {
      throw new Error(`${brokeredProvider} OAuth material requires the ${brokeredProvider} consumer`);
    }
    const brokeredProblem = byoBindingProblem(input, brokeredProvider, registration.apiTargets);
    if (brokeredProblem) {
      throw new Error(brokeredProblem);
    }
    return await registration.project({ itemId: input.binding.itemId, material: input.material });
  }

  if (input.binding.consumer === GOOGLE_WORKSPACE_BROKER_CONSUMER) {
    return await projectGoogleWorkspaceBrokerMaterial(input);
  }
  if (input.binding.consumer === PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER) {
    return await projectPlayerOneTestServiceBrokerMaterial(input);
  }
  if (isCustomOAuthBundle(input.material)) {
    if (input.binding.consumer !== CUSTOM_OAUTH_BROKER_CONSUMER) {
      throw new Error("Custom OAuth material requires the custom-oauth consumer");
    }
    const broker = customOAuthBroker();
    if (!broker) {
      throw new Error("Custom OAuth broker is not registered");
    }
    const bundle = parseCustomOAuthBundle(input.material);
    if (!customOAuthBindingAllowed(input, bundle)) {
      throw new Error("custom-oauth vault binding is invalid");
    }
    return await broker({ itemId: input.binding.itemId, material: input.material });
  }
  // A use binding names its consumer and its target host, and an agent can write both. So a
  // connected bundle goes only to its own provider's consumer, only as a short-lived token, and
  // only on a binding aimed at that provider's own API: handed over as it is, the client secret and
  // refresh token would go wherever the policy points, and so would the token on any other host.
  const bundleProvider = byoBundleProvider(input.material);
  if (bundleProvider) {
    const registration = bundleProvider === input.binding.consumer ? byoBroker(bundleProvider) : undefined;
    if (!registration) {
      throw new Error(`${bundleProvider} OAuth material requires the ${bundleProvider} consumer`);
    }
    const bundleProblem = byoBindingProblem(input, bundleProvider, registration.apiTargets);
    if (bundleProblem) {
      throw new Error(bundleProblem);
    }
    return await registration.project({ itemId: input.binding.itemId, material: input.material });
  }
  return input.material;
}
