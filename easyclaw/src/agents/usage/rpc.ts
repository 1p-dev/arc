/**
 * Cross-device agent usage tracking, used to rank agents in the UI.
 *
 * Whenever the operator actually starts a chat with an agent (the UI fires
 * `agent-usage.record` from the chat-start path -- NOT when the orchestrator
 * spins up a subagent), we bump that agent's usage. We keep two signals per
 * agent:
 *   - `count`       total chats started with it
 *   - `lastUsedAt`  server timestamp of the most recent start
 *
 * The UI combines them (recency-dominant, see useAgentUsage.ts) to order the
 * agent selector, the agents page, and the new-chat quick-switch row, with
 * `main` always pinned first. Persisting server-side means the ordering
 * follows the operator across devices.
 *
 * Stored in plugin-state.json under `agentUsage`. Pattern mirrors
 * agent-title.ts and the gateway's `agents/sandbox/ownership.ts`.
 */
import * as fsp from "fs/promises";
import * as path from "path";
import { resolveEasyStateDir } from "../../canon/paths.js";

/** How a handler is registered. The plugin passes `api.registerGatewayMethod`. */
export type RegisterAgentUsageMethod = (
  method: string,
  handler: (ctx: {
    params: any;
    respond: (ok: boolean, body?: unknown, error?: { code: string; message: string }) => void;
  }) => unknown,
) => void;

interface UsageEntry {
  count: number;
  lastUsedAt: number;
}
type UsageMap = Record<string, UsageEntry>;

const KEY = "agentUsage";

function pluginStatePath(): string {
  return path.join(resolveEasyStateDir(), "plugin-state.json");
}

async function readPluginState(): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await fsp.readFile(pluginStatePath(), "utf-8"));
  } catch {
    return {};
  }
}

async function writePluginState(state: Record<string, unknown>): Promise<void> {
  const p = pluginStatePath();
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf-8");
  await fsp.rename(tmp, p);
}

/** Coerce arbitrary stored input into a clean usage map. */
function parseUsage(raw: unknown): UsageMap {
  if (!raw || typeof raw !== "object") return {};
  const out: UsageMap = {};
  for (const [agentId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!agentId || typeof value !== "object" || value === null) continue;
    const v = value as Record<string, unknown>;
    const count = typeof v.count === "number" && v.count > 0 ? Math.floor(v.count) : 0;
    const lastUsedAt = typeof v.lastUsedAt === "number" && v.lastUsedAt > 0 ? v.lastUsedAt : 0;
    if (count > 0 || lastUsedAt > 0) out[agentId] = { count, lastUsedAt };
  }
  return out;
}

export function registerAgentUsageRpc(register: RegisterAgentUsageMethod): void {
  register("agent-usage.get", async ({ respond }: any) => {
    try {
      const state = await readPluginState();
      respond(true, { usage: parseUsage(state[KEY]) });
    } catch (error) {
      respond(false, undefined, {
        code: "agent_usage_get_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  register("agent-usage.record", async ({ params, respond }: any) => {
    try {
      const agentId = typeof params?.agentId === "string" ? params.agentId.trim() : "";
      if (!agentId) {
        respond(false, undefined, { code: "agent_usage_bad_id", message: "agentId is required" });
        return;
      }
      const state = await readPluginState();
      const usage = parseUsage(state[KEY]);
      const cur = usage[agentId] ?? { count: 0, lastUsedAt: 0 };
      usage[agentId] = { count: cur.count + 1, lastUsedAt: Date.now() };
      state[KEY] = usage;
      await writePluginState(state);
      respond(true, { usage });
    } catch (error) {
      respond(false, undefined, {
        code: "agent_usage_record_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
