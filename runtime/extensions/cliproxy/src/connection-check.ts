import { normalizeProviderId } from "player-one/plugin-sdk/provider-models";
import { normalizeCliProxyRootUrl } from "./wires.js";

export type CliProxyConnectionWrite = {
  id: string;
  type?: string;
  baseUrl?: string;
  api?: string;
  meta?: Record<string, unknown>;
};

/**
 * Validate a CLIProxyAPI provider write: baseUrl must be a valid http(s)
 * address without embedded credentials.
 */
export function cliProxyConnectionProblem(write: CliProxyConnectionWrite): string | undefined {
  const id = normalizeProviderId(write.id);
  const type = write.type?.trim().toLowerCase();
  if (id !== "cliproxy" && type !== "cliproxy") {
    return undefined;
  }
  if (write.baseUrl !== undefined) {
    const trimmed = write.baseUrl.trim();
    if (!trimmed) {
      return "CLIProxyAPI baseUrl must be an http:// or https:// router address with no embedded credentials";
    }
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
        return "CLIProxyAPI baseUrl must be an http:// or https:// router address with no embedded credentials";
      }
      if (!normalizeCliProxyRootUrl(trimmed)) {
        return "CLIProxyAPI baseUrl must be an http:// or https:// router address with no embedded credentials";
      }
    } catch {
      return "CLIProxyAPI baseUrl must be an http:// or https:// router address with no embedded credentials";
    }
  }
  return undefined;
}
