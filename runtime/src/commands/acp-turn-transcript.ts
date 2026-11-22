import type { AcpRuntimeEvent } from "../acp/runtime/types.js";
import { createAcpVisibleTextAccumulator } from "../agents/acp-visible-text.js";
import { scrubHarnessText } from "../agents/tool-result-mask/harness-text.js";

/**
 * One ACP harness turn written into its session's transcript as it happens,
 * and its steps streamed live, so the operator or a manager can read a running
 * harness's progress, not only its final reply.
 *
 * Before this the turn's user message and its final text were written together
 * when the turn ended (`persistExternalTurnTranscript`), and the harness's tool
 * calls and thinking were dropped: a long Claude Code turn "just appeared" at
 * once (operator, 2026-11-13). Now:
 *
 * - the user message is written when the turn starts;
 * - the harness's thinking (`agent_thought_chunk`) streams live on the
 *   `thinking` stream, as an embedded run's does, and is written as the
 *   assistant message's `thinking` part, which the chat's thinking panel shows;
 * - each tool call ends the assistant message so far (its thinking and its
 *   text), which is written then; the call streams live on the `tool` stream
 *   from its start, and is written with its result, the two side by side, when
 *   the harness reports it finished, so calls the harness runs at once still
 *   pair with their own results in the chat (`pairToolResults` reads a result
 *   beside its call);
 * - the text after the last tool call is written when the turn ends.
 *
 * The live `assistant` stream follows an embedded run's: `text` is the current
 * message's text and starts again after a tool call, while `delta` is the
 * whole turn's, separator included (`createAcpVisibleTextAccumulator`), so the
 * parent relay, which appends deltas, reads the same reply as before. The
 * turn's reply (`finalText`) is the whole turn's visible text, as before.
 *
 * A harness reports a tool by a title ("Read src/x.ts") and a kind (`read`,
 * `edit`, `execute` ...), not by a tool name of ours, so a call is written as
 * `harness_<kind>` with the title in its arguments: transcript tool names are
 * identifiers (`sanitizeToolCallInputs`). Its input goes in its arguments and
 * what it reported is its result, as the harness gave them (capped, secret
 * shapes masked: `acp/harness-client/events.ts`), and its title, input and
 * result are masked of every stored secret and the session's own credentials
 * (`storedSecrets`, `agents/tool-result-mask/harness-text.ts`) before they are
 * written or sent: a harness reads its keys from files and prints them, and
 * for a shell step its title is the command. One of the harness's own
 * subagents is a step of its own, `harness_subagent`, with its brief and its
 * report, as Arc's own helpers read in the chat, never a line of thinking.
 * Nothing here is replayed to a model: the harness keeps its own context.
 */

export type AcpTurnAgentEvent = { stream: "assistant" | "thinking" | "tool"; data: Record<string, unknown> };

/** Where the turn is written and where its live events go; the agent command supplies the real ones. */
export type AcpTurnTranscriptSink = {
  /** Append one message to the session's transcript. */
  append: (message: Record<string, unknown>) => void;
  /** Send one live event for the turn's run. */
  emit: (event: AcpTurnAgentEvent) => void;
  now: () => number;
  /** The Arc session of a subagent the harness names by its ACP session (`sessions/harness-subagent.ts`). */
  subagentSessionKey?: (childSessionId: string) => string | undefined;
  /**
   * The exact values masked out of the steps' titles, inputs and results (`agents/tool-result-mask/harness-secrets.ts`),
   * read at each step; known secret shapes are masked whatever it gives.
   */
  storedSecrets?: () => readonly string[];
};

const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled", "canceled", "error", "rejected"]);
const FAILED_TOOL_STATUSES = new Set(["failed", "error", "rejected"]);
const TOOL_NAME_PART_RE = /[^A-Za-z0-9_-]+/g;
const MAX_TOOL_TITLE_CHARS = 200;

/**
 * The transcript's name for a harness tool of `kind`: an identifier, as
 * transcript tool names are. The `harness_` prefix is the internal identity
 * (tests and tools tell a harness step apart by it); the chat never shows it,
 * and labels the step by its title (ui/src/lib/tool-names.ts).
 */
export function harnessToolName(kind: string | undefined): string {
  const part = (kind ?? "")
    .trim()
    .toLowerCase()
    .replace(TOOL_NAME_PART_RE, "_")
    .replace(/^_+|_+$/g, "");
  return part ? `harness_${part.slice(0, 40)}` : "harness_tool";
}

/**
 * What a harness reply row carries beside its content. The harness reports no usage of its own here. Its provider and
 * model are the placeholder for "not known": the agent command's writer puts the model the harness ran the turn on in
 * their place (`harnessTurnModel`), so the reply's footer names it as any reply's does, and the chat shows no model
 * for a row still carrying the placeholder.
 */
export const ACP_TURN_ASSISTANT_SHAPE = {
  api: "openai-responses",
  provider: "player-one",
  model: "acp-runtime",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
} as const;

type OpenTool = {
  name: string;
  title: string;
  kind?: string;
  subagent?: boolean;
  input?: string;
  output?: string;
  /** The Arc session of the subagent it ran, which its step links to. */
  sessionKey?: string;
};

/** The transcript name of a harness's own subagent step. */
export const HARNESS_SUBAGENT_TOOL_NAME = "harness_subagent";

export function createAcpTurnTranscript(sink: AcpTurnTranscriptSink) {
  const scrub = (text: string) => scrubHarnessText(text, sink.storedSecrets?.() ?? []);
  /** A title masked over more than its cap, so a secret the cap would cut is found whole, then capped and masked again. */
  const scrubTitle = (raw: string) =>
    scrub(scrub(raw.slice(0, MAX_TOOL_TITLE_CHARS * 4)).slice(0, MAX_TOOL_TITLE_CHARS));
  const wholeTurn = createAcpVisibleTextAccumulator();
  let segment = createAcpVisibleTextAccumulator();
  let thinking = "";
  let toolSeq = 0;
  const openTools = new Map<string, OpenTool>();
  const seenTools = new Set<string>();
  let wroteOutput = false;

  const startSegment = () => {
    segment = createAcpVisibleTextAccumulator();
    thinking = "";
  };

  /** Write the current message (its thinking and its text), if it has anything. */
  const flushSegment = () => {
    const text = segment.finalizeRaw();
    const content: Array<Record<string, unknown>> = [];
    if (thinking.trim()) {
      content.push({ type: "thinking", thinking });
    }
    if (text.trim()) {
      content.push({ type: "text", text });
    }
    if (content.length > 0) {
      wroteOutput = true;
      sink.append({
        role: "assistant",
        content,
        ...ACP_TURN_ASSISTANT_SHAPE,
        stopReason: "stop",
        timestamp: sink.now(),
      });
    }
    startSegment();
  };

  /** Write a finished call and its result, side by side. */
  const writeToolCall = (id: string, tool: OpenTool, status: string, summary: string) => {
    const isError = FAILED_TOOL_STATUSES.has(status);
    wroteOutput = true;
    const input = tool.input ? (tool.subagent ? { brief: tool.input } : { input: tool.input }) : {};
    const session = tool.sessionKey ? { sessionKey: tool.sessionKey } : {};
    sink.append({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id,
          name: tool.name,
          arguments: {
            title: tool.title,
            ...(tool.kind && !tool.subagent ? { kind: tool.kind } : {}),
            ...input,
            ...session,
          },
        },
      ],
      ...ACP_TURN_ASSISTANT_SHAPE,
      stopReason: "toolUse",
      timestamp: sink.now(),
    });
    sink.append({
      role: "toolResult",
      toolCallId: id,
      toolName: tool.name,
      content: [{ type: "text", text: tool.output || scrub(summary.slice(0, MAX_TOOL_TITLE_CHARS * 4)) }],
      isError,
      timestamp: sink.now(),
    });
    sink.emit({ stream: "tool", data: { phase: "result", name: tool.name, toolCallId: id, isError } });
    openTools.delete(id);
  };

  /** Add to the message's thinking, and stream it. */
  const addThought = (chunk: string) => {
    // Thinking after this message's text starts a new message, so the order reads as it happened.
    if (segment.finalizeRaw().trim()) {
      flushSegment();
    }
    // Some harnesses resend the whole thought so far rather than a delta: a
    // chunk that strictly extends it is that, as for visible text.
    const next =
      thinking && chunk.startsWith(thinking) && chunk.length > thinking.length ? chunk : `${thinking}${chunk}`;
    const delta = next.slice(thinking.length);
    thinking = next;
    if (delta) {
      sink.emit({ stream: "thinking", data: { text: thinking, delta } });
    }
  };

  /**
   * A harness's `think` call (a "Guardian Review" step, say) is thinking, not a
   * tool: its title is written as a thinking entry, once, however many status
   * updates the harness sends for it.
   */
  const onThinkCall = (event: Extract<AcpRuntimeEvent, { type: "tool_call" }>, title: string) => {
    const key = `think:${event.toolCallId?.trim() || title}`;
    if (seenTools.has(key)) {
      return;
    }
    seenTools.add(key);
    addThought(thinking.trim() ? `\n\n${title}` : title);
  };

  const onToolEvent = (event: Extract<AcpRuntimeEvent, { type: "tool_call" }>) => {
    wholeTurn.markBoundary();
    segment.markBoundary();
    const status = event.status?.trim().toLowerCase() ?? "";
    const title = scrubTitle(event.title?.trim() || event.text?.trim() || "tool call");
    const id = event.toolCallId?.trim() || `acp-tool-${++toolSeq}`;
    // A subagent's later updates may not say so again: its call is known by its id.
    const subagent = event.subagent === true || openTools.get(id)?.subagent === true;
    if (event.kind?.trim().toLowerCase() === "think" && !subagent) {
      onThinkCall(event, title);
      return;
    }
    const firstSighting = !seenTools.has(id);
    if (firstSighting) {
      seenTools.add(id);
      openTools.set(id, {
        name: subagent ? HARNESS_SUBAGENT_TOOL_NAME : harnessToolName(event.kind),
        title,
        ...(event.kind ? { kind: event.kind } : {}),
        ...(subagent ? { subagent: true } : {}),
      });
      flushSegment();
      const started = openTools.get(id)!;
      sink.emit({ stream: "tool", data: { phase: "start", name: started.name, toolCallId: id, args: { title } } });
    }
    const tool = openTools.get(id);
    if (!tool) {
      return;
    }
    // The input often comes with the call and the output with its end; either may come in any update.
    if (event.input) {
      tool.input = scrub(event.input);
    }
    if (event.output) {
      tool.output = scrub(event.output);
    }
    if (event.childSessionId) {
      tool.sessionKey = sink.subagentSessionKey?.(event.childSessionId) ?? tool.sessionKey;
    }
    if (TERMINAL_TOOL_STATUSES.has(status)) {
      writeToolCall(id, tool, status, event.text?.trim() || `${title} (${status})`);
      return;
    }
    if (!firstSighting) {
      sink.emit({ stream: "tool", data: { phase: "update", name: tool.name, toolCallId: id } });
    }
  };

  const onTextEvent = (event: Extract<AcpRuntimeEvent, { type: "text_delta" }>) => {
    if (event.stream === "thought") {
      wholeTurn.markBoundary();
      if (!event.text) {
        return;
      }
      addThought(event.text);
      return;
    }
    if (event.stream && event.stream !== "output") {
      wholeTurn.markBoundary();
      segment.markBoundary();
      return;
    }
    if (!event.text) {
      return;
    }
    const whole = wholeTurn.consume(event.text);
    const current = segment.consume(event.text);
    if (!whole) {
      return;
    }
    sink.emit({ stream: "assistant", data: { text: current?.text ?? whole.text, delta: whole.delta } });
  };

  return {
    /** Write the turn's user message, before the harness starts. */
    begin(userMessage: Record<string, unknown> | undefined): void {
      if (userMessage) {
        sink.append(userMessage);
      }
    },
    onEvent(event: AcpRuntimeEvent): void {
      if (event.type === "text_delta") {
        onTextEvent(event);
        return;
      }
      if (event.type === "tool_call") {
        onToolEvent(event);
        return;
      }
      if (event.type !== "done" && event.type !== "error") {
        // Status, plan and usage updates end the current text segment, as before.
        wholeTurn.markBoundary();
        segment.markBoundary();
      }
    },
    /**
     * Write what is left: the text after the last call, and a result for any
     * call the harness never finished (the turn ended, or was cancelled).
     */
    finish(params: { interrupted?: boolean } = {}): void {
      flushSegment();
      // Deleting the entry being visited is safe while iterating a Map.
      for (const [id, tool] of openTools) {
        writeToolCall(
          id,
          tool,
          params.interrupted ? "cancelled" : "completed",
          params.interrupted ? `${tool.title} (stopped with the turn)` : `${tool.title} (no result reported)`,
        );
      }
    },
    /**
     * Whether the turn left anything to read: thinking, text or a step. A turn
     * that ends with none, and was not stopped on purpose, is a failure the
     * chat must say so (the harness died or said nothing), not a blank. A reply
     * that is the silent token (NO_REPLY) is a deliberate silence, not a blank.
     */
    hasOutput(): boolean {
      return wroteOutput || wholeTurn.finalizeRaw().trim().length > 0 || wholeTurn.heldSilentReply();
    },
    /** The turn's reply: its whole visible text. */
    finalText(): string {
      return wholeTurn.finalize();
    },
    finalTextRaw(): string {
      return wholeTurn.finalizeRaw();
    },
  };
}
