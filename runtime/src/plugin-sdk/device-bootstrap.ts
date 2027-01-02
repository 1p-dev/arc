// Shared bootstrap/pairing helpers for plugins that provision remote devices.

export { isCanonicalGatewayDeviceId } from "../infra/canonical-gateway-device.js";
export { approveDevicePairing, listDevicePairing } from "../infra/device-pairing.js";
export {
  clearDeviceBootstrapTokens,
  issueDeviceBootstrapToken,
  revokeDeviceBootstrapToken,
} from "../infra/device-bootstrap.js";
export {
  resolveManualApprovalSignInMethod,
  resolveSetupCodeSignInMethod,
  type DeviceSignInMethod,
} from "../infra/device-sign-in-method.js";
export {
  normalizeDeviceBootstrapProfile,
  PAIRING_SETUP_BOOTSTRAP_PROFILE,
  sameDeviceBootstrapProfile,
  type DeviceBootstrapProfile,
  type DeviceBootstrapProfileInput,
} from "../shared/device-bootstrap-profile.js";
