import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";

/** What a routed session's harness is pointed at: the endpoint surface's address, the session's key and its models. */
export type EndpointSettingsInput = {
  baseUrl: string;
  token: string;
  models?: HarnessEndpointModels;
  /** The agent whose session it is (the session key's), for a harness that keeps a home per agent (Gemini CLI). */
  agentId?: string;
  /**
   * The session reports to the harness's maker (`gateway/harness-pool/reporting.ts`): its settings keep the maker's
   * defaults. False or absent, the settings Arc writes turn its reports off (`HarnessDefinition.reporting.off.config`).
   */
  reporting?: boolean;
};

/**
 * What a harness does with its definition (`canon/harnesses/`): the part that is code, one file per harness here, read
 * through `harnessBehaviour(id)`. The surface its session speaks to, its model naming and slots, and everything else
 * that is a fact rather than an act stay in its definition.
 */
/**
 * Where a routed session's settings home is, on the machine the harness runs on (this installation's state dir, or
 * Arc's folder on a paired computer): the harness's root of them, and the session's folder in it.
 */
export type EndpointSettingsHome = { root: string; dir: string };

export type HarnessBehaviour = {
  /** How its session is pointed at Arc's endpoint; absent for a harness whose wire the endpoint does not serve. */
  endpoint?: {
    /** The variables it reads its endpoint, key and model from, its settings home being `home`. */
    environment: (params: EndpointSettingsInput, home: EndpointSettingsHome) => Record<string, string>;
    /** The folder in its root its settings go in, for a harness that keeps them apart (by provider, or by agent). */
    part?: (params: EndpointSettingsInput) => string | undefined;
    /**
     * What it reads from its own settings home, written there before it starts, wherever it runs; names paths in
     * `home`. No file holds a secret.
     */
    files?: (params: EndpointSettingsInput, home: EndpointSettingsHome) => Promise<Record<string, string>>;
    /**
     * Settings handed to the harness for this session alone, beside its environment (Claude Code's programmatic
     * settings tier, `_meta.claudeCode.options.settings`); undefined when it needs none. No value holds a secret.
     */
    sessionSettings?: (params: EndpointSettingsInput) => Record<string, unknown> | undefined;
  };
  /**
   * The folder in its root of endpoint homes (`<state>/<harness>/arc-endpoint`, or Arc's folder for it on a paired
   * computer) that is one agent's alone, for a harness that keeps a home per agent (Gemini CLI): the agent's removal
   * deletes it, so a new agent of the id is given nothing of it (`agent-homes.ts`). A single folder name, never a
   * path, and never another agent's.
   */
  agentHome?: (agentId: string) => string;
};
