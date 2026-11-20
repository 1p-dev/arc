import { z } from "zod";
import {
  createJournalTool,
  JOURNAL_TOOL_DESCRIPTION,
  JOURNAL_TOOL_NAME,
  JournalInput,
} from "../../agents/tools/journal-tool.js";
import { createLockTool, LOCK_TOOL_NAME, LockInput } from "../../agents/tools/lock-tool.js";
import { PlatformRefusalError } from "../../agents/tools/tool-refusal.js";
import { JOURNAL_LIMITS } from "../../journal/fields.js";
import { defaultJournalServiceDeps, type JournalServiceDeps } from "../../journal/service.js";
import type { McpSessionActor } from "../session-actor.js";
import { type McpSessionToolDefinition, McpToolError, type McpToolResult } from "../tool-definition.js";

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
 * A harness on a seat key (`seat-actor.ts`) has no session of its own here,
 * so it writes and holds as the seat's holder, the session that started it:
 * its entries are the holder's, with `who` naming the harness and its machine
 * (`journalDepsFor`) and filed under its own task id (`journalArgsFor`), and
 * its claims are the holder's claims, so it releases
 * what the holder may and nothing of anyone else's.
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
export function zodShapeOf(schema: unknown): z.ZodRawShape {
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

/**
 * The journal's own deps, with the writer's `who` marked by the actor when it
 * acts as a session it is not (a seat, as its holder): the entry is the
 * holder's, in its branch and division, and its `who` says it came from the
 * harness on that machine. A field the server sets, so the note keeps all of
 * its length and nothing the harness writes can unmark it.
 */
function journalDepsFor(actor: McpSessionActor): (() => JournalServiceDeps) | undefined {
  const mark = actor.mark;
  if (!mark) {
    return undefined;
  }
  return () => {
    const deps = defaultJournalServiceDeps();
    return {
      ...deps,
      identify: (sessionKey: string) => {
        const identity = deps.identify(sessionKey);
        if (!identity) {
          return null;
        }
        return { ...identity, who: mark.journalWho(identity.who).slice(0, JOURNAL_LIMITS.whoChars) };
      },
    };
  };
}

/**
 * A write's arguments with its task id set by the actor when it acts as a
 * session it is not (a seat, as its holder): the harness's own task, so its
 * END does not close the holder's (T-dd36c09cff3d). A write with no task id,
 * or with one that is not text (the journal refuses it by name), is unchanged.
 */
function journalArgsFor(actor: McpSessionActor, args: Record<string, unknown>): Record<string, unknown> {
  const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
  if (!actor.mark || args.action !== "write" || !taskId) {
    return args;
  }
  return { ...args, taskId: actor.mark.journalTaskId(taskId) };
}

export const SESSION_JOURNAL_TOOL: McpSessionToolDefinition = {
  name: JOURNAL_TOOL_NAME,
  description: JOURNAL_TOOL_DESCRIPTION,
  inputSchema: zodShapeOf(JournalInput),
  async run(ctx, args) {
    const { actor } = ctx;
    actor.requireStanding(STANDING_REFUSAL);
    // No call id: an MCP call is not replayed, so each write is written.
    return await answerOf(() =>
      createJournalTool({ sessionKey: actor.sessionKey }, journalDepsFor(actor)).execute(
        "",
        journalArgsFor(actor, args),
      ),
    );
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
    ctx.actor.requireStanding(STANDING_REFUSAL);
    // Never the owner: `break` is left out of the schema and refused by the agent tool too, so an actor releases
    // only the claims of the session it acts as, as that session's own agent may.
    return await answerOf(() =>
      createLockTool({ sessionKey: ctx.actor.sessionKey, sandboxed: false, senderIsOwner: false }).execute("", args),
    );
  },
};
