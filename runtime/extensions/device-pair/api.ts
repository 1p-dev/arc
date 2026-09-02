export {
  approveDevicePairing,
  clearDeviceBootstrapTokens,
  issueDeviceBootstrapToken,
  PAIRING_SETUP_BOOTSTRAP_PROFILE,
  listDevicePairing,
  revokeDeviceBootstrapToken,
  type DeviceBootstrapProfile,
} from "easy/plugin-sdk/device-bootstrap";
export { definePluginEntry, type EasyPluginApi } from "easy/plugin-sdk/plugin-entry";
export { resolveGatewayBindUrl, resolveTailnetHostWithRunner } from "easy/plugin-sdk/core";
export { createManagedTempDir } from "easy/plugin-sdk/infra-runtime";
export {
  resolvePreferredEasyTmpDir,
  runPluginCommandWithTimeout,
} from "easy/plugin-sdk/sandbox";
export { renderQrPngBase64 } from "./qr-image.js";
