import { z } from "zod";
import {
  createJournalTool,
  JOURNAL_TOOL_DESCRIPTION,
  JOURNAL_TOOL_NAME,
  JournalInput,
} from "../../agents/tools/journal-tool.js";
import { createLockTool, LOCK_TOOL_NAME, LockInput } from "../../agents/tools/lock-tool.js";
import { PlatformRefusalError } from "../../agents/tools/tool-refusal.js";
import { type McpSessionToolDefinition, McpToolError, type McpToolResult } from "../tool-definition.js";
import { requireHarnessSessionStanding } from "./session-standing.js";

/**
 * `journal` and `lock` for a coding harness Player One started: Arc's own two
 * tools, the ones its agents load, with the harness's session as the writer
 * and the holder (private-repo coding-harness section 05, "The harness
 * MCP": "its tools have the names the same tools have inside").
 *
 * Each is the agent tool itself, run for the session the credential was bound
 * to, so an entry is stamped with that session, its manager and its division
 * from its own row, and a claim is held in its name, exactly as for any
 * worker. Nothing here decides anything: the arguments are the agent tool's
 * own schema, converted for the MCP server, and the answer is its answer.
 *
 * `lock` has `wait`: a queued claim is granted, and a claim that times out
 * is ended, by a typed system entry to its session, which a harness's turn
 * takes as its prompt under Player One's notice tag
 * (`acp/harness-system-notice.ts`), after any turn it is running. It leaves
 * out `on_expire`, since a notice never cuts a harness's running turn, and
 * `break`, which is the operator's, as a harness's turn never is.
 */

const STANDING_REFUSAL =
  "This session no longer stands as Player One started it: the session has ended, its starter changed, or its harness was switched off. Nothing was written.";

const HARNESS_LOCK_ACTIONS = ["claim", "wait", "release", "status"] as const;

/** The lock tool's arguments a harness has no use for: how a notice lands, and `break`'s. */
const LOCK_FIELDS_LEFT_OUT: ReadonlySet<string> = new Set(["on_expire", "claim_id"]);

const LOCK_DESCRIPTION =
  "Locks on things only one session may use at a time (a test runner, a deploy target, a file one writer at a time), or a few at once (a machine's seats: kind shared). One pool for this installation, shared with every Player One session, and a claim is held in this session's name. " +
  "claim takes it now or says who holds it; wait takes it now or queues you; release gives it back or leaves the queue; status shows holders and queue. " +
  "Give a reason and the shortest ttl_minutes that covers the job, and release the moment the work is done. " +
  "When a lock you wait for is yours, when your claim times out, or when your wait_minutes run out, Player One tells you in a prompt tagged as its system notice, after your current turn ends, so do not poll: end your turn, or carry on with other work, and act on the notice when it comes.";

/** An agent tool's TypeBox schema as the MCP server's raw zod shape, so the two cannot drift apart. */
function zodShapeOf(schema: unknown): z.ZodRawShape {
  // Through JSON, which drops TypeBox's own symbol-keyed marks and leaves the plain JSON Schema.
  const converted = z.fromJSONSchema(JSON.parse(JSON.stringify(schema)) as Parameters<typeof z.fromJSONSchema>[0]);
  if (!(converted instanceof z.ZodObject)) {
    throw new Error("an agent tool's arguments are not an object schema");
  }
  return converted.shape;
}

type AgentToolAnswer = { content: Array<{ type: string; text?: string }>; details?: unknown };

/**
 * The agent tool's answer as an MCP result: its text, its details as the
 * structured result, and a refusal it returns or throws as a tool error.
 */
async function answerOf(run: () => Promise<unknown>): Promise<McpToolResult> {
  let answer: AgentToolAnswer;
  try {
    answer = (await run()) as AgentToolAnswer;
  } catch (error) {
    // A deliberate refusal (an argument the tool will not take, among others) says what to do instead.
    if (error instanceof PlatformRefusalError) {
      throw new McpToolError("invalid_argument", error.message);
    }
    throw error;
  }
  const details =
    answer.details && typeof answer.details === "object" ? (answer.details as Record<string, unknown>) : undefined;
  if (details?.status === "error") {
    const message = typeof details.message === "string" ? details.message : "The call was refused.";
    throw new McpToolError(details.error === "journal_unavailable" ? "unavailable" : "invalid_argument", message);
  }
  const text = answer.content.find((part) => part.type === "text")?.text ?? "";
  return { text, ...(details ? { structured: details } : {}) };
}

export const SESSION_JOURNAL_TOOL: McpSessionToolDefinition = {
  name: JOURNAL_TOOL_NAME,
  description: JOURNAL_TOOL_DESCRIPTION,
  inputSchema: zodShapeOf(JournalInput),
  async run(ctx, args) {
    requireHarnessSessionStanding(ctx.session, STANDING_REFUSAL);
    // No call id: an MCP call is not replayed, so each write is written.
    return await answerOf(() => createJournalTool({ sessionKey: ctx.session.sessionKey }).execute("", args));
  },
};

export const SESSION_LOCK_TOOL: McpSessionToolDefinition = {
  name: LOCK_TOOL_NAME,
  description: LOCK_DESCRIPTION,
  inputSchema: {
    ...Object.fromEntries(Object.entries(zodShapeOf(LockInput)).filter(([name]) => !LOCK_FIELDS_LEFT_OUT.has(name))),
    action: z.enum(HARNESS_LOCK_ACTIONS).describe("What to do."),
  },
  async run(ctx, args) {
    requireHarnessSessionStanding(ctx.session, STANDING_REFUSAL);
    return await answerOf(() =>
      createLockTool({ sessionKey: ctx.session.sessionKey, sandboxed: false, senderIsOwner: false }).execute("", args),
    );
  },
};
