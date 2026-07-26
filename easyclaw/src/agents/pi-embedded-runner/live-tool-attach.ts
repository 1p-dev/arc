import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("agent/live-tool-attach");

// pi 0.8x keeps `agent.state.tools` live, so a successful tools_load can
// attach the new tool definitions to the CURRENT run instead of ending the
// turn and waking the model with a synthetic continuation message. The model
// simply carries on with its tool loop: on Anthropic the new definitions ride
// as defer_loading entries (the toolResult's addedToolNames marker), on other
// providers they join the tools array the same way a new run would have sent
// them. The [[oc:tools-loaded]] continuation, its auto-bump budget, and the
// NO_REPLY ceremony all become unnecessary.

// Structural: the run wires pi-coding-agent ToolDefinitions, unit tests wire
// plain objects. Anything with a name and an execute works.
type ToolLike = { name: string; execute?: (...args: never[]) => unknown };
type LiveAgent<T> = { state: { tools: T[] } };

export interface LiveToolAttach<T extends ToolLike> {
  /** Call once the agent session exists; attaches are no-ops before this. */
  setAgent(agent: LiveAgent<T>): void;
  /**
   * Wrap the tools_load definition (matched by name) so a successful load
   * attaches the added tools to the live agent. All other tools pass through.
   */
  wrapTools(tools: T[]): T[];
}

function extractAddedToolNames(result: unknown): string[] {
  if (!result || typeof result !== "object") {
    return [];
  }
  const raw = (result as Record<string, unknown>).addedToolNames;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(
    (name): name is string => typeof name === "string" && name.trim().length > 0,
  );
}

export function createLiveToolAttach<T extends ToolLike>(params: {
  /**
   * Resolve loadable tool names to session-ready definitions (the same
   * transformation the run applied to its initial tool set). Unknown names
   * resolve to nothing; the next run still picks them up from the session's
   * persisted loadedTools.
   */
  resolveDefs: (names: string[]) => T[];
  /** The run's dispatch allowlist; mutated in place so guards see new tools. */
  allowedToolNames: Set<string>;
  /** The progressive-disclosure loadable set; attached tools leave it. */
  loadableToolNames: Set<string>;
  runId?: string;
  sessionKey?: string;
}): LiveToolAttach<T> {
  let agent: LiveAgent<T> | undefined;

  const attach = (names: string[]): void => {
    if (names.length === 0) {
      return;
    }
    if (!agent) {
      log.warn(
        `live tool attach skipped (no agent yet): tools=[${names.join(", ")}] ` +
          `runId=${params.runId ?? "?"} sessionKey=${params.sessionKey ?? "?"}`,
      );
      return;
    }
    const present = new Set(agent.state.tools.map((tool) => tool.name));
    const missing = names.filter((name) => !present.has(name));
    const defs = params.resolveDefs(missing);
    const resolved = new Set(defs.map((tool) => tool.name));
    const unresolved = missing.filter((name) => !resolved.has(name));
    if (unresolved.length > 0) {
      // Not fatal: the load is persisted, so the next run serves these tools.
      log.warn(
        `live tool attach could not resolve [${unresolved.join(", ")}]; ` +
          `they become available on the next run. runId=${params.runId ?? "?"}`,
      );
    }
    if (defs.length > 0) {
      agent.state.tools = [...agent.state.tools, ...defs];
    }
    for (const name of names) {
      if (present.has(name) || resolved.has(name)) {
        params.allowedToolNames.add(name);
        params.loadableToolNames.delete(name);
      }
    }
    if (defs.length > 0) {
      log.info(
        `live tool attach: [${defs.map((tool) => tool.name).join(", ")}] joined the ` +
          `running turn. runId=${params.runId ?? "?"} sessionKey=${params.sessionKey ?? "?"}`,
      );
    }
  };

  const wrapTools = (tools: T[]): T[] =>
    tools.map((tool) => {
      if (tool.name !== "tools_load" || typeof tool.execute !== "function") {
        return tool;
      }
      const originalExecute = (tool.execute as (...args: unknown[]) => unknown).bind(tool);
      return {
        ...tool,
        execute: (async (...args: unknown[]) => {
          const result = await originalExecute(...args);
          try {
            attach(extractAddedToolNames(result));
          } catch (error) {
            // The load itself succeeded; never turn an attach hiccup into a
            // tool failure. The next run recovers from persisted loadedTools.
            log.warn(`live tool attach failed: ${String(error)}`);
          }
          return result;
        }) as T["execute"],
      };
    });

  return {
    setAgent(next: LiveAgent<T>) {
      agent = next;
    },
    wrapTools,
  };
}
