import type { PlayerOneConfig } from "../config/config.js";
import { normalizeConfiguredMcpServers } from "../config/mcp-config.js";
import type { BundleMcpDiagnostic, BundleMcpServerConfig } from "../plugins/bundle-mcp.js";
import { loadEnabledBundleMcpConfig } from "../plugins/bundle-mcp.js";
import { asksForInstanceSignature } from "../signed-requests/mcp-auth.js";

export type EmbeddedPiMcpConfig = {
  mcpServers: Record<string, BundleMcpServerConfig>;
  diagnostics: BundleMcpDiagnostic[];
};

export function loadEmbeddedPiMcpConfig(params: { workspaceDir: string; cfg?: PlayerOneConfig }): EmbeddedPiMcpConfig {
  const bundleMcp = loadEnabledBundleMcpConfig({
    workspaceDir: params.workspaceDir,
    cfg: params.cfg,
  });
  const configuredMcp = normalizeConfiguredMcpServers(params.cfg?.mcp?.servers);
  // Signing as this instance is the operator's to grant, through their own
  // config (signed-requests/); a bundle plugin's server that asks for it is
  // dropped rather than run unsigned or signed.
  const diagnostics = [...bundleMcp.diagnostics];
  const bundleServers = Object.fromEntries(
    Object.entries(bundleMcp.config.mcpServers).filter(([name, server]) => {
      if (!asksForInstanceSignature(server)) {
        return true;
      }
      diagnostics.push({
        pluginId: "bundle-mcp",
        message: `server "${name}" asks for instance signature, which only the operator's own mcp.servers may; skipped`,
      });
      return false;
    }),
  );

  return {
    // Player One config is the owner-managed layer, so it overrides bundle defaults.
    mcpServers: {
      ...bundleServers,
      ...configuredMcp,
    },
    diagnostics,
  };
}
