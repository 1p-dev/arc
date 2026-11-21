import type { PlayerOneConfig } from "../../../config/config.js";

/** The backend a config names; `arc`, Arc's own ACP client, when it names none (an old `acpx` is read as `arc`). */
export function resolveConfiguredAcpBackendId(cfg: PlayerOneConfig): string {
  const configured = cfg.acp?.backend?.trim().toLowerCase();
  return configured && configured !== "acpx" ? configured : "arc";
}

/** Whether the backend is the gateway's own, which has nothing to install. */
export function isBuiltInAcpBackend(backendId: string): boolean {
  return backendId.trim().toLowerCase() === "arc";
}

export function resolveAcpInstallCommandHint(cfg: PlayerOneConfig): string {
  const configured = cfg.acp?.runtime?.installCommand?.trim();
  if (configured) {
    return configured;
  }
  const backendId = resolveConfiguredAcpBackendId(cfg);
  if (isBuiltInAcpBackend(backendId)) {
    return "Nothing to install: Arc's own ACP client is part of the gateway. Ready a harness with harness_setup.";
  }
  return `Install and enable the plugin that provides ACP backend "${backendId}".`;
}
