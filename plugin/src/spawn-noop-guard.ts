/**
 * Spawn no-op guard -- rejects `sessions_spawn` / `oc_sessions_spawn`
 * calls with a placeholder or no-op `task` parameter.
 *
 * Why: LLMs occasionally spawn child sessions with `task: "noop"` (or
 * an empty / whitespace-only task) as a "placeholder while I figure
 * out the next step" pattern. The result is a coordinator + child
 * session + LLM call that does literally nothing -- pure waste,
 * burns tokens, breaks the audit trail with empty children.
 *
 * The correct action when an LLM has nothing to do this turn is to
 * call `oc_sessions_yield` (or just return without spawning). This
 * guard blocks the spawn at the tool-call boundary and returns a
 * corrective error message pointing at the right action.
 *
 * Conservative match set: empty/whitespace-only, "noop", "no-op",
 * "no op", "n/a", "none", "skip", "placeholder", "tbd". Extend the
 * set if more placeholder patterns surface in real sessions.
 *
 * Scope: every caller (not just coordinators). A no-op spawn is
 * never legitimate.
 */

const SPAWN_TOOLS: ReadonlySet<string> = new Set(["oc_sessions_spawn", "sessions_spawn"]);

const NOOP_TASKS: ReadonlySet<string> = new Set([
  "",
  "noop",
  "no-op",
  "no op",
  "n/a",
  "none",
  "skip",
  "placeholder",
  "tbd",
]);

function isNoopTask(task: unknown): boolean {
  if (typeof task !== "string") return false;
  const norm = task.trim().toLowerCase();
  return NOOP_TASKS.has(norm);
}

export function registerSpawnNoopGuard(api: {
  on: (event: string, handler: (event: any, ctx: any) => any) => void;
  logger?: { info?: (msg: string) => void };
}): void {
  api.on("before_tool_call", (event: any, ctx: any) => {
    const toolName: string = ctx?.toolName ?? event?.toolName ?? "";
    if (!SPAWN_TOOLS.has(toolName)) return;

    const params = event?.params;
    if (!params || typeof params !== "object") return;

    if (!isNoopTask((params as Record<string, unknown>).task)) return;

    const agentId: string = ctx?.agentId ?? "unknown";
    api.logger?.info?.(
      `spawn-noop-guard: blocked ${toolName} call by ${agentId} (task=${JSON.stringify((params as Record<string, unknown>).task)})`,
    );

    return {
      block: true,
      blockReason:
        "Refused: spawning with an empty or no-op task is never the right action. " +
        "It creates a coordinator + child session + LLM call that does nothing -- " +
        "pure token waste. If you have nothing to do this turn, call " +
        "`oc_sessions_yield` instead (or just return without calling any tool). " +
        "If you genuinely need a child session, pass a concrete `task` describing " +
        "the work that child must perform.",
    };
  });
}
