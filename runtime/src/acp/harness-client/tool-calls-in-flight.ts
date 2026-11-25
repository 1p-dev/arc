/**
 * The tool calls of a harness's running turn that have not finished, from its ACP updates: a `tool_call` starts one
 * (pending or in progress), a `tool_call_update` to `completed` or `failed` ends it. Read by the steer, whose message
 * stops a running call on some harnesses (`steer-cut-note.ts`).
 */

const ENDED: ReadonlySet<string> = new Set(["completed", "failed"]);

export class ToolCallsInFlight {
  /** By call id, the call's title as the harness named it (its tool and what it does); "" when it named none. */
  private readonly running = new Map<string, string>();

  /** Takes one ACP session update; anything that is no tool call is ignored. */
  heard(update: unknown): void {
    if (typeof update !== "object" || update === null) {
      return;
    }
    const fields = update as Record<string, unknown>;
    const id = typeof fields.toolCallId === "string" ? fields.toolCallId : undefined;
    if (!id || (fields.sessionUpdate !== "tool_call" && fields.sessionUpdate !== "tool_call_update")) {
      return;
    }
    const status = typeof fields.status === "string" ? fields.status : undefined;
    const title = typeof fields.title === "string" ? fields.title.trim() : undefined;
    if (status && ENDED.has(status)) {
      this.running.delete(id);
    } else if (fields.sessionUpdate === "tool_call") {
      this.running.set(id, title ?? "");
    } else if (title && this.running.has(id)) {
      this.running.set(id, title);
    }
  }

  /** A turn starts or ends: what it had running is no longer the next turn's. */
  clear(): void {
    this.running.clear();
  }

  get count(): number {
    return this.running.size;
  }

  /** The running calls' titles, in the order they started; an untitled call reads as "a tool call". */
  get titles(): string[] {
    return [...this.running.values()].map((title) => title || "a tool call");
  }
}
