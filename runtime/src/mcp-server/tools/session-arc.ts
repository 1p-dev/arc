import { z } from "zod";
import { scrubHarnessArgsFor } from "../../agents/tool-result-mask/harness-secrets.js";
import {
  createJournalTool,
  JOURNAL_TOOL_DESCRIPTION,
  JOURNAL_TOOL_NAME,
  JournalInput,
} from "../../agents/tools/journal-tool.js";
import { createLockTool, LOCK_TOOL_NAME, LockInput } from "../../agents/tools/lock-tool.js";
import { readOldParameterNames } from "../../agents/tools/old-parameter-names.js";
import { checkOutsideTurnToolCall } from "../../agents/tools/policy/outside-turn-gate.js";
import { type McpSessionToolContext, type McpSessionToolDefinition, McpToolError } from "../tool-definition.js";
import { answerOf, zodShapeOf } from "./agent-tool-shape.js";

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
  "This session no longer stands as Arc started it: the session has ended, its starter changed, or its harness was switched off. Nothing was written.";

const HARNESS_LOCK_ACTIONS = ["claim", "wait", "release", "status"] as const;

/** The lock tool's arguments a harness has no use for: how a notice lands, and `break`'s. */
const LOCK_FIELDS_LEFT_OUT: ReadonlySet<string> = new Set(["on_expire", "claim_id"]);

const LOCK_DESCRIPTION =
  "Locks on things only one session may use at a time (a test runner, a deploy target, a file one writer at a time), or a few at once (a machine's seats: kind shared). One pool for this installation, shared with every Arc session, and a claim is held in this session's name. " +
  "claim takes it now or says who holds it; wait takes it now or queues you; release gives it back or leaves the queue; status shows holders and queue. " +
  "Give a reason and the shortest ttl_minutes that covers the job, and release the moment the work is done. " +
  "When a lock you wait for is yours, when your claim times out, or when your wait_minutes run out, Arc tells you in a prompt tagged as its system notice, after your current turn ends, so do not poll: end your turn, or carry on with other work, and act on the notice when it comes.";

function checkSessionToolTurn(actor: McpSessionToolContext["actor"], toolName: string, params: unknown) {
  const { runId, origin } = actor.turn();
  const turnOrigin = runId || origin.origin !== undefined ? origin : (actor.betweenTurnsOrigin?.() ?? origin);
  const gate = { toolName, params, agentId: actor.agentId, sessionKey: actor.sessionKey, turnOrigin };
  const verdict = checkOutsideTurnToolCall(runId ? { ...gate, runId } : gate);
  if (!verdict.allowed) {
    throw new McpToolError("unavailable", verdict.reason, verdict.code);
  }
  return { runId, turnOrigin };
}

export const SESSION_JOURNAL_TOOL: McpSessionToolDefinition = {
  name: JOURNAL_TOOL_NAME,
  description: JOURNAL_TOOL_DESCRIPTION,
  inputSchema: zodShapeOf(JournalInput),
  // `team`, the name of `division` before an arc's parts were divisions, read as it (matches `journal-tool.ts`).
  prepareArguments: (args) => readOldParameterNames(args, { team: "division" }),
  async run(ctx, args) {
    const { actor } = ctx;
    actor.requireStanding(STANDING_REFUSAL);
    const { runId, turnOrigin } = checkSessionToolTurn(actor, JOURNAL_TOOL_NAME, args);
    // No call id: an MCP call is not replayed, so each write is written. Its note and headline are read by other
    // sessions and their models, so they are masked of the stored secrets the harness may have read (security re-read
    // of lane J, G3).
    const masked = await scrubHarnessArgsFor(actor.sessionKey, args, ["note", "headline", "arc"]);
    return await answerOf(() =>
      createJournalTool({ sessionKey: actor.sessionKey, ...(runId ? { runId } : {}), turnOrigin }).execute("", masked),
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
    checkSessionToolTurn(ctx.actor, LOCK_TOOL_NAME, args);
    // Never the owner: `break` is left out of the schema and refused by the agent tool too, so an actor releases
    // only the claims of the session it acts as, as that session's own agent may.
    return await answerOf(() =>
      createLockTool({ sessionKey: ctx.actor.sessionKey, sandboxed: false, senderIsOwner: false }).execute("", args),
    );
  },
};
