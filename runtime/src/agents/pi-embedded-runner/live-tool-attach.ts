import { validateToolArguments } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AutoLoadPendingCalls } from "./run/attempt.progressive-tools.js";
import { isDeferredToolName, type RunToolPlan } from "./run-tool-plan.js";

const log = createSubsystemLogger("agent/live-tool-attach");

// A successful tools_load attaches the new tool definitions to the CURRENT
// run instead of ending the turn and waking the model with a synthetic
// continuation message. Mechanism note: pi-agent-core snapshots tools at
// prompt() and the loop never re-reads state; what makes this work is
// pi-coding-agent's AgentSession per-turn refresh (_installAgentNextTurnRefresh
// re-slices agent.state.tools into the loop context after every turn), and the
// attach runs synchronously inside the awaited tool execute, before turn_end.
// If a future path drives a raw Agent without AgentSession, or pi changes the
// next-turn refresh, live attach silently stops working -- revisit then. On
// Anthropic the new definitions ride as defer_loading entries (the
// toolResult's addedToolNames marker); on other providers they join the tools
// array the same way a new run would have sent them.
//
// On a model carrying compat.supportsDeferredToolUniverse the run's tool plan
// declared the whole permitted universe in `tools` at the first turn, so a
// loaded tool is ALREADY in the array and an attach has nothing to attach. It
// reduces to the dispatch allowlist update plus the progressive-disclosure
// loadable set. Appending there would reorder the array mid-session, which is
// `tools_changed` to Anthropic and re-caches system and messages behind it --
// the exact cost the declared universe exists to remove. Without a plan, or
// with the catalogue flag off, everything below behaves as it always has.

// Structural: the run wires pi-coding-agent ToolDefinitions, unit tests wire
// plain objects. Anything with a name and an execute works.
type ToolLike = {
  name: string;
  description?: string;
  parameters?: TSchema;
  prepareArguments?: (args: unknown) => unknown;
  executionMode?: "sequential" | "parallel";
  execute?: (...args: never[]) => unknown;
};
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
  return raw.filter((name): name is string => typeof name === "string" && name.trim().length > 0);
}

/** Tool-call id from either execute-args shape (legacy tuple or options object). */
function readToolCallId(args: unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === "string") {
    return first.trim() || undefined;
  }
  if (first && typeof first === "object") {
    const id = (first as { toolCallId?: unknown }).toolCallId;
    return typeof id === "string" && id.trim() ? id : undefined;
  }
  return undefined;
}

/** Same execute-args shape with the params slot swapped for the original call's. */
function withParams(args: unknown[], nextParams: unknown): unknown[] {
  const first = args[0];
  if (first && typeof first === "object" && !Array.isArray(first)) {
    return [{ ...(first as Record<string, unknown>), params: nextParams }, ...args.slice(1)];
  }
  const next = [...args];
  next[1] = nextParams;
  return next;
}

function prepareAndValidateArgs(params: { tool: ToolLike; toolCallId: string; args: unknown }): unknown {
  const prepared = params.tool.prepareArguments ? params.tool.prepareArguments(params.args) : params.args;
  if (!params.tool.parameters) {
    return prepared;
  }
  return validateToolArguments(
    {
      name: params.tool.name,
      description: params.tool.description ?? "",
      parameters: params.tool.parameters,
    },
    {
      type: "toolCall",
      id: params.toolCallId,
      name: params.tool.name,
      arguments: prepared as Record<string, unknown>,
    },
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
  /**
   * The run's tool plan. When it is active, every name in its deferred block
   * was already declared to the provider, so the attach for that name is the
   * guard-set update alone and NO definition is appended. Absent or inert (the
   * catalogue flag off, a non-Anthropic provider) means today's path.
   */
  toolPlan?: RunToolPlan;
  /**
   * Calls the progressive-disclosure guard rewrote into `tools_load`, keyed by
   * tool-call id. When the load succeeds, the original call is executed here
   * and ITS result is returned, so an autoloaded tool behaves exactly like one
   * that was loaded all along.
   */
  autoLoadPending?: AutoLoadPendingCalls;
  runId?: string;
  sessionKey?: string;
}): LiveToolAttach<T> {
  let agent: LiveAgent<T> | undefined;

  /** Returns the names that could NOT attach to this run (empty on success). */
  const attach = (names: string[]): string[] => {
    if (names.length === 0) {
      return [];
    }
    if (!agent) {
      log.warn(
        `live tool attach skipped (no agent yet): tools=[${names.join(", ")}] ` +
          `runId=${params.runId ?? "?"} sessionKey=${params.sessionKey ?? "?"}`,
      );
      return names;
    }
    const present = new Set(agent.state.tools.map((tool) => tool.name));
    // Names the plan already declared: nothing to resolve and nothing to
    // append, only the guard sets below. Empty whenever the plan is inert, so
    // an unflagged run takes exactly the path it always took.
    const declared = names.filter((name) => isDeferredToolName(params.toolPlan, name));
    const declaredSet = new Set(declared);
    const missing = names.filter((name) => !declaredSet.has(name) && !present.has(name));
    const defs = params.resolveDefs(missing);
    const resolved = new Set(defs.map((tool) => tool.name));
    // A declared name that is not in the live array means the plan and the
    // tools the run actually sent have diverged, so its tool_reference names a
    // schema the provider never saw. Appending it now would re-cache the whole
    // prefix, so report it as unattached instead: the load is persisted and
    // the next run declares it properly.
    const undeclared = declared.filter((name) => !present.has(name));
    if (undeclared.length > 0) {
      log.error(
        `live tool attach: [${undeclared.join(", ")}] are in the run tool plan's deferred ` +
          "block but absent from the live tool array, so they were never declared to the " +
          `provider. Not appending them: that would re-cache the prefix. runId=${params.runId ?? "?"}`,
      );
    }
    const unresolved = [...missing.filter((name) => !resolved.has(name)), ...undeclared];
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
    return unresolved;
  };

  // The load result claims same-turn availability; when a name cannot attach
  // to THIS run (policy/universe divergence), say so in the result itself or
  // the model retries into "Tool not found" until the circuit breaker trips.
  const annotateUnresolved = (result: unknown, unresolved: string[]): void => {
    if (unresolved.length === 0 || !result || typeof result !== "object") {
      return;
    }
    const record = result as { content?: unknown };
    if (!Array.isArray(record.content)) {
      return;
    }
    const one = unresolved.length === 1;
    record.content.push({
      type: "text",
      text:
        `NOTE: ${unresolved.join(", ")} could not attach to the current run; ` +
        `${one ? "it" : "they"} will be available next turn. Do not retry ` +
        `${one ? "it" : "them"} this turn.`,
    });
  };

  const wrapTools = (tools: T[]): T[] =>
    tools.map((tool) => {
      if (tool.name !== "tools_load" || typeof tool.execute !== "function") {
        return tool;
      }
      const originalExecute = (tool.execute as (...args: unknown[]) => unknown).bind(tool);
      return {
        ...tool,
        // Loading mutates the live tool registry and may replay a target that
        // requires sequential execution. Conservatively serialize this batch.
        executionMode: "sequential",
        execute: (async (...args: unknown[]) => {
          const result = await originalExecute(...args);
          let addedNames: string[] = [];
          try {
            addedNames = extractAddedToolNames(result);
            annotateUnresolved(result, attach(addedNames));
          } catch (error) {
            // The load itself succeeded; never turn an attach hiccup into a
            // tool failure. The next run recovers from persisted loadedTools.
            log.warn(`live tool attach failed: ${String(error)}`);
          }
          // Transparent autoload: this call was the model asking for a real
          // tool, rewritten to tools_load by the progressive-disclosure guard.
          // Now that the tool is live, run the call the model actually made.
          const callId = readToolCallId(args);
          const pending = callId ? params.autoLoadPending?.get(callId) : undefined;
          if (callId) {
            params.autoLoadPending?.delete(callId);
          }
          if (!callId || !pending || !addedNames.includes(pending.name)) {
            return result;
          }
          const target = agent?.state.tools.find((tool) => tool.name === pending.name);
          if (!target?.execute) {
            return result;
          }
          try {
            const preparedArgs = prepareAndValidateArgs({
              tool: target,
              toolCallId: callId,
              args: pending.args,
            });
            const realResult = await (target.execute as (...callArgs: unknown[]) => unknown)(
              ...withParams(args, preparedArgs),
            );
            log.info(
              `transparent autoload: ${pending.name} loaded and executed in place. ` +
                `runId=${params.runId ?? "?"} sessionKey=${params.sessionKey ?? "?"}`,
            );
            // Carry the deferral marker onto the real result so Anthropic still
            // declares the new schema after the cache breakpoint.
            if (realResult && typeof realResult === "object") {
              const existingNames = extractAddedToolNames(realResult);
              (realResult as Record<string, unknown>).addedToolNames = [...new Set([...existingNames, ...addedNames])];
              return realResult;
            }
            return realResult ?? result;
          } catch (error) {
            // Executing the real tool failed: fall back to the load result so
            // the model still learns the tool is available and can retry.
            log.warn(`transparent autoload: ${pending.name} loaded but its call failed: ${String(error)}`);
            return result;
          }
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
