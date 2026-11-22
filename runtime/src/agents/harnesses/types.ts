import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";

/**
 * What a routed session's harness is pointed at: the endpoint surface's address, the session's key and its models,
 * and, for a harness that reads Arc's MCP from these settings (`mcp.arcMcp` `settings-home`), the loopback address of
 * Arc's MCP when the session has a credential (the address only; the settings name the file the header is read from).
 */
export type EndpointSettingsInput = {
  baseUrl: string;
  token: string;
  models?: HarnessEndpointModels;
  arcMcpUrl?: string;
};

/**
 * What a harness does with its definition (`canon/harnesses/`): the part that is code, one file per harness here, read
 * through `harnessBehaviour(id)`. The surface its session speaks to, its model naming and slots, and everything else
 * that is a fact rather than an act stay in its definition.
 */
export type HarnessBehaviour = {
  /** How its session is pointed at Arc's endpoint; absent for a harness whose wire the endpoint does not serve. */
  endpoint?: {
    /** The variables it reads its endpoint, key and model from. */
    environment: (params: EndpointSettingsInput) => Record<string, string>;
    /** Writes what it reads from its own settings, before it starts. Throws when they cannot be written. */
    install?: (params: EndpointSettingsInput) => Promise<void>;
  };
  /** Readies its own login, for a session that does not go through the endpoint. Must not throw. */
  ownLogin?: () => Promise<void>;
  /**
   * The variables a session on its own login is started with, beside its sign-in (`own-login.ts`): where its home is,
   * for a harness whose home in the gateway user's home would not survive a redeploy. Holds no secret.
   */
  ownLoginEnvironment?: () => Record<string, string>;
};
