import type { PlayerOneConfig } from "../config/config.js";

/**
 * `gateway.controlUi.allowInsecureAuth` and
 * `gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback` are deliberately
 * absent: the operator's ruling of 2026-09-08 made both the platform default,
 * so an instance running them on is running the prescribed configuration and
 * has nothing to warn about. See config/gateway-control-ui-defaults.ts.
 */
export function collectEnabledInsecureOrDangerousFlags(cfg: PlayerOneConfig): string[] {
  const enabledFlags: string[] = [];
  if (cfg.gateway?.controlUi?.dangerouslyDisableDeviceAuth === true) {
    enabledFlags.push("gateway.controlUi.dangerouslyDisableDeviceAuth=true");
  }
  if (cfg.hooks?.gmail?.allowUnsafeExternalContent === true) {
    enabledFlags.push("hooks.gmail.allowUnsafeExternalContent=true");
  }
  if (Array.isArray(cfg.hooks?.mappings)) {
    for (const [index, mapping] of cfg.hooks.mappings.entries()) {
      if (mapping?.allowUnsafeExternalContent === true) {
        enabledFlags.push(`hooks.mappings[${index}].allowUnsafeExternalContent=true`);
      }
    }
  }
  if (cfg.tools?.exec?.applyPatch?.workspaceOnly === false) {
    enabledFlags.push("tools.exec.applyPatch.workspaceOnly=false");
  }
  return enabledFlags;
}
