/**
 * Dynamic-tool registration.
 *
 * Scans definitions on disk and registers each as a real plugin tool via
 * `api.registerTool()`. The LLM sees the tool natively, with its declared
 * input schema and description. Calls the HTTP executor under the hood.
 *
 * Lifecycle:
 *   - At plugin boot, `registerAllOnBoot(api)` scans and registers.
 *   - After `tool_create` / `tool_update`, the handler calls
 *     `registerOne(api, def)` so the new tool is available on the next turn.
 *   - After `tool_retire`, `unregisterOne(name)` drops the tool from the
 *     live catalogue so the group resolver stops including it.
 *
 * Hot-register probe: whether `api.registerTool()` can be called after the
 * initial plugin init depends on Player One. v1 calls it and falls back to a
 * warn log + SIGUSR1 suggestion if the attempt throws.
 */

import { getToolByName, listCatalogue, setCatalogue } from "./catalogue.js";
import { executeDynamicTool } from "./executor.js";
import type { DynamicToolDefinition } from "./schema.js";
import { listDefinitionsSync, readDefinition } from "./storage.js";

// Keep factories alive so we can offer them back if the plugin reloads them.
const _registeredNames = new Set<string>();

interface PluginApiShape {
  registerTool: (factory: (ctx: unknown) => unknown) => void;
  logger: { info: (m: string) => void; warn: (m: string) => void };
}

function buildToolFactory(def: DynamicToolDefinition): (ctx: unknown) => unknown {
  return (ctx: unknown) => {
    const callerAgentId = (ctx as { agentId?: string })?.agentId ?? "unknown";
    const callerSession = (ctx as { sessionKey?: string })?.sessionKey;
    // The declaration as the catalogue holds it NOW, read each time a turn
    // builds its tools. Core tool registration is keyed by name and the first
    // factory holds (`plugins/core-registrations.ts`), so the factory a
    // `tool_update` hot-registers is not the one that serves the tool: without
    // this read the model kept the boot-time description and input schema until
    // a restart while `execute` below ran the new definition. `registerOne` and
    // `refreshOne` put the new definition in the catalogue before anything asks.
    const declared = getToolByName(def.name) ?? def;
    return {
      name: def.name,
      label: declared.label ?? declared.name,
      description: declared.description,
      parameters: declared.input_schema,
      async execute(_id: string, params: Record<string, unknown>) {
        // Resolve the CURRENT definition from disk at call time. The closure's
        // `def` is a snapshot from registration: tool_test's verification stamp
        // (and any tool_update) lands on disk + re-registers, but an earlier
        // factory instance can still be the one a session constructs from --
        // executing its stale snapshot made jailed agents hit `unverified_tool`
        // on tools the owner had just verified (live incident 2026-07-02,
        // session d08769f9). Disk is the one source of truth across module
        // instances and processes; retiredAt rides along so retire also
        // fail-closes here via the executor's retired check.
        const live = (await readDefinition(def.name)) ?? def;
        const result = await executeDynamicTool({
          definition: live,
          input: params ?? {},
          agentId: callerAgentId,
          ...(callerSession !== undefined && { sessionKey: callerSession }),
        });
        const body = result.ok
          ? { ok: true, ...result.payload }
          : {
              ok: false,
              error: result.error?.code,
              message: result.error?.message,
              ...(result.error?.details ? { details: result.error.details } : {}),
            };
        return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }] };
      },
    };
  };
}

/** Scan the dynamic-tools directory and register every non-retired tool. */
export function registerAllOnBoot(api: PluginApiShape): void {
  const defs = listDefinitionsSync();
  const active: DynamicToolDefinition[] = [];
  for (const def of defs) {
    if (def.retiredAt) {
      continue;
    }
    try {
      api.registerTool(buildToolFactory(def));
      _registeredNames.add(def.name);
      active.push(def);
    } catch (err) {
      api.logger.warn(`dynamic-tools: failed to register '${def.name}' on boot: ${String(err)}`);
    }
  }
  setCatalogue(active);
  api.logger.info(`dynamic-tools: registered ${active.length} tool(s) (${_registeredNames.size} unique)`);
}

/**
 * Register (or refresh) a single tool. Used by tool_create / tool_update.
 * Returns whether the runtime registration succeeded; the definition file
 * has already been written by the caller regardless.
 */
export function registerOne(api: PluginApiShape, def: DynamicToolDefinition): boolean {
  if (def.retiredAt) {
    return false;
  }
  try {
    api.registerTool(buildToolFactory(def));
    _registeredNames.add(def.name);
    const current = listCatalogue().filter((d) => d.name !== def.name);
    current.push(def);
    setCatalogue(current);
    return true;
  } catch (err) {
    api.logger.warn(
      `dynamic-tools: hot-register failed for '${def.name}': ${String(err)} -- a gateway reload will register on next boot`,
    );
    return false;
  }
}

/** Remove a tool from the live catalogue. Does not un-register with Player One. */
export function unregisterOne(name: string): void {
  const current = listCatalogue().filter((d) => d.name !== name);
  setCatalogue(current);
}

export async function refreshOne(name: string): Promise<DynamicToolDefinition | null> {
  const def = await readDefinition(name);
  if (!def) {
    unregisterOne(name);
    return null;
  }
  if (def.retiredAt) {
    unregisterOne(name);
    return def;
  }
  const current = listCatalogue().filter((d) => d.name !== name);
  current.push(def);
  setCatalogue(current);
  return def;
}

/** Used by tool_list RPC. */
export function snapshotCatalogue(): DynamicToolDefinition[] {
  return listCatalogue();
}

// Expose catalogue lookups for consumers (group resolver):
export { getToolByName };
