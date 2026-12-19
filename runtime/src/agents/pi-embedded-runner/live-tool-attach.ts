import { validateToolArguments } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";
import { readToolsLoadCall } from "../../canon/tools-load-call.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveOcToolAlias } from "../tools/registry/tool-name-alias.js";
import { prepareCheckedToolArguments } from "../tools/tool-arguments.js";
import { isToolAbortError, toolErrorResultFromThrown } from "../tools/tool-error-result.js";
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
// `context_search` attaches tools too: its hydrated result loads them through
// tools_load's gates and carries the same marker (`addedToolNames`, and
// `details.alreadyPresent`; search/hydrate/execute.ts), so it is wrapped the
// same way for the attach alone. It carries no call to replay, and its no-op
// is not a loop to count: a search that attached nothing is an ordinary search.
//
// On a model carrying compat.supportsDeferredToolUniverse the run's tool plan
// declared the whole permitted universe in `tools` at the first turn, so a
// loaded tool is ALREADY in the array and an attach has nothing to attach. It
// reduces to the dispatch allowlist update plus the progressive-disclosure
// loadable set. Appending there would reorder the array mid-session, which is
// `tools_changed` to Anthropic and re-caches system and messages behind it --
// the exact cost the declared universe exists to remove. Without a plan, or
// with the catalogue flag off, everything below behaves as it always has.
//
// Without the declared universe the new definitions join the array where the
// next turn's rendering puts them (`nextTurnToolOrder`, run/next-turn-tool-order.ts):
// the session's loads sit sorted inside the allow list, before the resident
// MCP and LSP tools. Appended at the end instead, the attach changed the
// array once and the next turn's rendering changed it back, so the next turn,
// and a compaction after the turn, missed the provider's cache a second time.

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
type LiveAgent<T> = { state: { tools: T[]; messages?: unknown[] } };

export interface LiveToolAttach<T extends ToolLike> {
  /** Call once the agent session exists; attaches are no-ops before this. */
  setAgent(agent: LiveAgent<T>): void;
  /**
   * Wrap the tools_load and context_search definitions (matched by name) so a
   * result that loaded tools attaches them to the live agent. All other tools
   * pass through.
   */
  wrapTools(tools: T[]): T[];
}

/** The search whose hydrated result carries the attach marker, as `tools_load`'s does. */
const SEARCH_ATTACH_TOOL = "context_search";
/**
 * Every tool whose result may carry `tools_load`'s marker without being a
 * load: the hydrated search, `skills_load`, which attaches the tools its
 * skills declare (`agents/skills/tools/load.ts`), and `pins`, when it pins a
 * tool to the caller's own session (`agents/tools/pins-tool.ts`).
 */
const RESULT_ATTACH_TOOLS: ReadonlySet<string> = new Set([SEARCH_ATTACH_TOOL, "skills_load", "pins"]);

function readNameList(source: unknown, field: string): string[] {
  if (!source || typeof source !== "object") {
    return [];
  }
  const raw = (source as Record<string, unknown>)[field];
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((name): name is string => typeof name === "string" && name.trim().length > 0);
}

function extractAddedToolNames(result: unknown): string[] {
  return readNameList(result, "addedToolNames");
}

/**
 * The names a `tools_load` reports as ALREADY loaded.
 *
 * `tools_load` answers a re-load with `alreadyPresent` and an empty `loaded`,
 * so nothing is "added" and, until this, nothing attached either: the guard
 * sets were untouched, no parked call was replayed and no `tool_reference` was
 * re-emitted. The model read "already attached, no action needed", called
 * again, and the call was rewritten into the same load (0.3.244, sd244jobs2).
 * An already-present name is therefore an attach candidate exactly like an
 * added one.
 *
 * It is read from the result's `details`, which is the payload the tool
 * returned, because that is where the runtime's tool adapter puts a coerced
 * result's body; the top level is checked too, for a tool that returns the
 * payload flat. Nothing about the result CHANGES to carry it -- the field has
 * been in the no-op payload since the no-op branch existed -- so the bytes the
 * model reads are the bytes it read yesterday.
 */
function extractAlreadyPresentNames(result: unknown): string[] {
  if (!result || typeof result !== "object") {
    return [];
  }
  const fromDetails = readNameList((result as { details?: unknown }).details, "alreadyPresent");
  return fromDetails.length > 0 ? fromDetails : readNameList(result, "alreadyPresent");
}

/**
 * The fields a `tools_load` answer uses to say "nothing happened, and here is
 * why". Two calls whose values agree across all of them told the model exactly
 * the same thing, whether that was "already loaded" or a refusal.
 */
const NOOP_SHAPE_FIELDS = [
  "alreadyPresent",
  "unknownTools",
  "unavailableTools",
  "ownerOnlyBlocked",
  "subagentDenied",
  "excludedByDesign",
  "unknownToolsets",
] as const;

/**
 * The shape of a load that changed nothing: the whole answer, not just the
 * already-present names.
 *
 * A refusal (`owner_only`, `unavailable_for_agent`, `unknown_toolset`,
 * `excluded_by_design`) is as repeatable as a no-op and just as invisible to
 * the guards, so it is counted by the same rule. Keyed on every list plus the
 * error code, because a model that alternates two different refusals is not
 * looping on either one.
 */
function readNoopShape(result: unknown): { key: string; names: string[]; code: string } | undefined {
  if (!result || typeof result !== "object") {
    return undefined;
  }
  const details = (result as { details?: unknown }).details ?? result;
  const parts: string[] = [];
  let any = false;
  for (const field of NOOP_SHAPE_FIELDS) {
    const names = readNameList(details, field).toSorted();
    if (names.length > 0) {
      any = true;
    }
    parts.push(`${field}=${names.join("|")}`);
  }
  const rawCode = (details as Record<string, unknown>)?.error;
  const code = typeof rawCode === "string" ? rawCode : "";
  if (code) {
    any = true;
  }
  if (!any) {
    return undefined;
  }
  return { key: [...parts, `error=${code}`].join(";"), names: readNameList(details, "alreadyPresent"), code };
}

/**
 * How many identical no-op loads one run answers before saying so as a failure.
 *
 * The no-op is success-shaped, so none of the existing guards count it: the
 * loop detector's per-tool streak was dodged in one of the 0.3.244 chats (22
 * calls, no breaker) and the failure breaker never sees a success. Three is a
 * count, not a judgement about wording: the first answers the question, the
 * second is the model not reading it, and the third is a loop.
 */
const IDENTICAL_NOOP_LIMIT = 3;

/** How many distinct no-op name sets one run tracks before evicting the oldest. */
const MAX_TRACKED_NOOP_KEYS = 32;

/** Tool-call id from either execute-args shape (legacy tuple or options object). */
/**
 * Carry a load's guide block (`guideText`, tools-load.ts) onto the result of
 * the call the load replayed, after that call's own content.
 */
function appendGuideText(target: object, load: unknown): void {
  const text = load && typeof load === "object" ? (load as Record<string, unknown>).guideText : undefined;
  const content = (target as Record<string, unknown>).content;
  if (typeof text === "string" && text.length > 0 && Array.isArray(content)) {
    content.push({ type: "text", text });
  }
}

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

/** The call's params from either execute-args shape. */
function readParams(args: unknown[]): unknown {
  const first = args[0];
  if (first && typeof first === "object" && !Array.isArray(first)) {
    return (first as { params?: unknown }).params;
  }
  return args[1];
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

/**
 * The carried call, prepared and checked exactly as a direct call to the tool
 * would be (`tools/tool-arguments.ts`), so an argument the tool cannot take is
 * the same coded `invalid_argument` refusal whichever way the call arrived.
 * The runner's validator then supplies its coercions, as it does for a direct
 * call.
 */
function prepareAndValidateArgs(params: { tool: ToolLike; toolCallId: string; args: unknown }): unknown {
  const prepared = prepareCheckedToolArguments(params.tool, params.args);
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

/**
 * What the model reads when the call `tools_load` carried throws: that call's
 * error, in the coded form a direct call to the tool would have produced
 * (`toolErrorResultFromThrown`), then one line saying the tool is attached.
 * `addedToolNames` is kept so the newly attached schema is still declared.
 */
function autoloadedCallFailure(toolName: string, error: unknown, addedToolNames: string[]): unknown {
  const failed = toolErrorResultFromThrown({ toolName, error });
  return {
    ...failed,
    content: [
      ...failed.content,
      { type: "text", text: `${toolName} is loaded and attached to this run; call it directly.` },
    ],
    ...(addedToolNames.length > 0 ? { addedToolNames } : {}),
  };
}

/**
 * Pure. The live tools in the order the next turn renders them: the tools
 * before the first one it renders stay where they are (pi puts an extension's
 * registered tools first), the rendered ones follow in `rendered` order, and
 * the rest (client tools, a deferred block, a name the next turn will not
 * render) follow in their own order. Nothing is added or dropped.
 */
export function orderLikeNextTurn<T extends { name: string }>(tools: readonly T[], rendered: readonly string[]): T[] {
  const rank = new Map<string, number>();
  rendered.forEach((name, index) => {
    if (!rank.has(name)) {
      rank.set(name, index);
    }
  });
  const firstRendered = tools.findIndex((tool) => rank.has(tool.name));
  if (firstRendered < 0) {
    return [...tools];
  }
  const rest = tools.slice(firstRendered);
  const inRenderOrder = rest
    .filter((tool) => rank.has(tool.name))
    .toSorted((a, b) => (rank.get(a.name) ?? 0) - (rank.get(b.name) ?? 0));
  return [...tools.slice(0, firstRendered), ...inRenderOrder, ...rest.filter((tool) => !rank.has(tool.name))];
}

/**
 * Pure. Whether the model can see a planned-deferred tool on this run's next request, by the rule the payload wrapper
 * applies (`proxy-stream-wrappers.ts`, pi-ai's `deferred-tools`): a `tools_load` result in the history reveals it (its
 * `addedToolNames` names it), the session held it when the run began (sent immediate), or the history already calls
 * it (sent immediate). Otherwise it is declared deferred with nothing revealing it: the one case a re-announce is for,
 * after a compaction summarised its load away.
 */
export function isToolVisibleToModel(messages: readonly unknown[], name: string, held: ReadonlySet<string>): boolean {
  if (held.has(name)) {
    return true;
  }
  for (const message of messages) {
    if (!message || typeof message !== "object") {
      continue;
    }
    const record = message as { role?: unknown; addedToolNames?: unknown; content?: unknown };
    if (record.role === "toolResult" && readNameList(record, "addedToolNames").includes(name)) {
      return true;
    }
    if (record.role === "assistant" && Array.isArray(record.content)) {
      for (const block of record.content) {
        const call = block as { type?: unknown; name?: unknown };
        // Compared without case: on a Claude sign-in the wire spells some names differently (`read` as `Read`).
        if (
          call &&
          call.type === "toolCall" &&
          typeof call.name === "string" &&
          call.name.toLowerCase() === name.toLowerCase()
        ) {
          return true;
        }
      }
    }
  }
  return false;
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
   * The names the next turn renders, in its order, once the session has also
   * loaded `attached` (every name this run appended). An attach that appends
   * puts the live array in that order (`orderLikeNextTurn`), so the next
   * turn's request, and a compaction made from this turn's, starts with the
   * tools this turn ends with and is read from the provider's cache. Absent,
   * or answering undefined, the new definitions stay at the end, as before.
   */
  nextTurnToolOrder?: (attached: readonly string[]) => readonly string[] | undefined;
  runId?: string;
  sessionKey?: string;
}): LiveToolAttach<T> {
  let agent: LiveAgent<T> | undefined;
  /** Every name this run appended to the live array, for the next turn's order. */
  const appended = new Set<string>();

  /** The live array with `defs` added, in the next turn's order when the run knows it. */
  const withAttached = (tools: T[], defs: T[]): T[] => {
    const next = [...tools, ...defs];
    if (!params.nextTurnToolOrder) {
      return next;
    }
    for (const def of defs) {
      appended.add(def.name);
    }
    try {
      const rendered = params.nextTurnToolOrder([...appended]);
      return rendered ? orderLikeNextTurn(next, rendered) : next;
    } catch (error) {
      // The attach still happens: at the end, as before, at the cost of the cache.
      log.warn(
        `live tool attach could not read the next turn's tool order, so the new tools go last: ${String(error)} ` +
          `runId=${params.runId ?? "?"}`,
      );
      return next;
    }
  };

  /**
   * Returns names that could NOT attach to this run, split into:
   * - `deferredToNextTurn`: genuinely recoverable on the next turn (either the
   *   agent is not initialized yet, or the run has a definition for the name
   *   and withheld appending it to preserve the deferred tool plan cache);
   * - `unavailable`: this run's post-policy tool universe has no definition for
   *   the name (stripped by policy, model/channel restriction, or an
   *   unavailable plugin), so promising next-turn availability would be false.
   */
  const attach = (names: string[]): { deferredToNextTurn: string[]; unavailable: string[] } => {
    if (names.length === 0) {
      return { deferredToNextTurn: [], unavailable: [] };
    }
    if (!agent) {
      log.warn(
        `live tool attach skipped (no agent yet): tools=[${names.join(", ")}] ` +
          `runId=${params.runId ?? "?"} sessionKey=${params.sessionKey ?? "?"}`,
      );
      return { deferredToNextTurn: names, unavailable: [] };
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
    // schema the provider never saw. Check whether this run has a definition
    // for it at all: if it does, withholding the append preserves the cache and
    // the next run declares it; if it does not, the next turn under the same
    // session/policy will lack it too, so report it as unavailable rather than
    // promising next-turn attach.
    const undeclared = declared.filter((name) => !present.has(name));
    let undeclaredResolvable = new Set<string>();
    if (undeclared.length > 0) {
      undeclaredResolvable = new Set(params.resolveDefs(undeclared).map((tool) => tool.name));
      log.error(
        `live tool attach: [${undeclared.join(", ")}] are in the run tool plan's deferred ` +
          "block but absent from the live tool array, so they were never declared to the " +
          `provider. Not appending them: that would re-cache the prefix. runId=${params.runId ?? "?"}`,
      );
    }
    const deferredToNextTurn = undeclared.filter((name) => undeclaredResolvable.has(name));
    const unavailable = [
      ...missing.filter((name) => !resolved.has(name)),
      ...undeclared.filter((name) => !undeclaredResolvable.has(name)),
    ];
    if (deferredToNextTurn.length > 0) {
      log.warn(
        `live tool attach deferred [${deferredToNextTurn.join(", ")}] to the next run ` +
          `to preserve the deferred tool plan. runId=${params.runId ?? "?"}`,
      );
    }
    if (unavailable.length > 0) {
      log.warn(
        `live tool attach found no definition in this run for [${unavailable.join(", ")}]; ` +
          `not promising next-turn availability. runId=${params.runId ?? "?"}`,
      );
    }
    if (defs.length > 0) {
      agent.state.tools = withAttached(agent.state.tools, defs);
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
    return { deferredToNextTurn, unavailable };
  };

  // The load result claims same-turn availability; when a name cannot attach
  // to THIS run, tell the model honestly whether the next turn will carry it
  // or whether this session has no definition for it at all.
  const annotateUnresolved = (
    result: unknown,
    outcome: { deferredToNextTurn: string[]; unavailable: string[] },
  ): void => {
    if (
      (outcome.deferredToNextTurn.length === 0 && outcome.unavailable.length === 0) ||
      !result ||
      typeof result !== "object"
    ) {
      return;
    }
    const record = result as { content?: unknown };
    if (!Array.isArray(record.content)) {
      return;
    }
    if (outcome.deferredToNextTurn.length > 0) {
      const one = outcome.deferredToNextTurn.length === 1;
      record.content.push({
        type: "text",
        text:
          `NOTE: ${outcome.deferredToNextTurn.join(", ")} could not attach to the current run; ` +
          `${one ? "it" : "they"} will be available next turn. Do not retry ` +
          `${one ? "it" : "them"} this turn.`,
      });
    }
    if (outcome.unavailable.length > 0) {
      const one = outcome.unavailable.length === 1;
      record.content.push({
        type: "text",
        text:
          `NOTE: ${outcome.unavailable.join(", ")} could not attach to this run because no tool ` +
          "definition is available for this session (restricted by policy, model, channel, or an " +
          `unavailable plugin); ${one ? "it" : "they"} will not become available on the next turn either. ` +
          `Do not retry ${one ? "it" : "them"}.`,
      });
    }
  };

  /**
   * Per-RUN memory of identical no-op loads, keyed by the set of names the load
   * reported as already present. Per run only: `createLiveToolAttach` is built
   * once per attempt, so this dies with the run and nothing session-wide learns
   * from it.
   */
  const identicalNoopCounts = new Map<string, number>();
  const countIdenticalNoop = (key: string): number => {
    const next = (identicalNoopCounts.get(key) ?? 0) + 1;
    // Capped: a run that asks for 10,000 distinct name sets is pathological in
    // its own right and must not also grow a map. Dropping the oldest key costs
    // one repeat of a load nobody is looping on.
    if (identicalNoopCounts.size >= MAX_TRACKED_NOOP_KEYS && !identicalNoopCounts.has(key)) {
      const oldest = identicalNoopCounts.keys().next();
      if (!oldest.done) {
        identicalNoopCounts.delete(oldest.value);
      }
    }
    identicalNoopCounts.set(key, next);
    return next;
  };

  /**
   * The answer to an identical no-op the run has already given twice.
   *
   * It states the fact and it is an ERROR, which is the point: a success-shaped
   * no-op is invisible to the failure circuit breaker and was dodged by the
   * loop detector's per-tool streak in one of the 0.3.244 chats, so the model
   * could repeat it until the global breaker killed the session. The decision
   * is the count; the sentence is only how the count is said.
   */
  const repeatedNoopResult = (shape: { names: string[]; code: string }, count: number): unknown => {
    const list = shape.names.join(", ");
    const one = shape.names.length === 1;
    log.warn(
      `tools_load answered the same ${shape.code ? `refusal (${shape.code})` : "no-op"} ${count} times in one run` +
        `${list ? ` for [${list}]` : ""}; answering with an error so the guards can count it. ` +
        `runId=${params.runId ?? "?"} sessionKey=${params.sessionKey ?? "?"}`,
    );
    const text = list
      ? `${list} ${one ? "is" : "are"} attached to this run; call ${one ? "it" : "them"} directly. ` +
        `This load has been answered ${count} times in this run and has changed nothing. ` +
        `Do not call tools_load for ${one ? "it" : "them"} again.`
      : `This load has been answered ${count} times in this run with the same result and has changed nothing. ` +
        "Repeating it will not change it. Achieve the goal another way, or say what you need.";
    return {
      isError: true,
      content: [{ type: "text", text }],
      details: {
        status: "error",
        error: "tools_load_noop_repeat",
        ...(shape.code ? { refusal: shape.code } : {}),
        ...(shape.names.length ? { alreadyPresent: [...shape.names] } : {}),
        repeats: count,
      },
    };
  };

  /**
   * Re-announce an already-present name that the run's plan declares.
   *
   * On the flagged path the schema reaches the model through the
   * `tool_reference` pi serialises from `addedToolNames`, and a transcript can
   * lose the one the original load carried -- compaction summarises that turn
   * away. Marking the no-op result re-emits it, so ONE re-load is enough to
   * make the tool visible again instead of starting the loop over.
   *
   * It has a precondition in pi, and a backstop for when the precondition does
   * not hold. pi only emits the reference for a name its own transcript rule
   * still defers (the load result must precede every call of the tool). When a
   * compaction keeps a call of the tool but drops the load result, pi places
   * that tool immediate instead -- and the payload wrapper now leaves it
   * immediate (`anthropicToolNamesUsedWithoutReference`), so the model gets the
   * full schema on that turn rather than a deferred entry nothing reveals.
   * Either way one re-load is enough, which is what the model does after a
   * compaction.
   *
   * Gated on the plan: with no plan, or an inert one, `isDeferredToolName` is
   * false for every name and the result is not touched at all. That matters
   * beyond tidiness -- pi derives deferral from `addedToolNames` for OpenAI
   * tool-search rows and for Anthropic rows with references on, so writing the
   * field on an unflagged run would move a tool out of the immediate block and
   * change the request shape.
   */
  const markRevealedDeferredTools = (result: unknown, names: string[]): void => {
    if (!result || typeof result !== "object") {
      return;
    }
    // Only a name the model cannot see now: one the request sends deferred with nothing revealing it. Re-announcing a
    // name it already sees (revealed, held at run start, or already called) moves an immediate tool to the deferred
    // block, which changes the tool block and costs the whole prompt cache (mai, 25 Nov 2026, A-1125-69: an Email
    // triage run re-loaded `decide` and its next call read nothing). Frank: an already-loaded tool is skipped with a
    // notice and changes nothing; the load's own "already loaded" text is that notice.
    const held = new Set(params.toolPlan?.heldAtRunStart ?? []);
    const messages = agent?.state.messages ?? [];
    const declared = names.filter(
      (name) => isDeferredToolName(params.toolPlan, name) && !isToolVisibleToModel(messages, name, held),
    );
    if (declared.length === 0) {
      return;
    }
    const existing = extractAddedToolNames(result);
    (result as Record<string, unknown>).addedToolNames = [...new Set([...existing, ...declared])];
    log.info(
      `live tool attach: re-announced [${declared.join(", ")}] from an already-present load so the ` +
        `deferred schema is revealed again. runId=${params.runId ?? "?"}`,
    );
  };

  /**
   * Attach every name a result made callable on this run, the names it added
   * and those it reported already present, and return the names now live.
   * An added name that could not attach is annotated exactly as it was. A
   * revealed one is annotated only where the plan declared it, so an unflagged
   * run's result keeps the bytes it has today: there, an already-present name
   * is in the kernel and always attaches, and the one case that could fail (a
   * load the registry no longer carries) is the divergence `attach` already
   * logs. A revealed name the plan declared is re-announced.
   */
  const attachFromResult = (result: unknown): string[] => {
    const addedNames = extractAddedToolNames(result);
    const revealed = extractAlreadyPresentNames(result).filter((name) => !addedNames.includes(name));
    const candidates = [...addedNames, ...revealed];
    const outcome = attach(candidates);
    const shouldAnnotate = (name: string) => addedNames.includes(name) || isDeferredToolName(params.toolPlan, name);
    annotateUnresolved(result, {
      deferredToNextTurn: outcome.deferredToNextTurn.filter(shouldAnnotate),
      unavailable: outcome.unavailable.filter(shouldAnnotate),
    });
    const unresolvedSet = new Set([...outcome.deferredToNextTurn, ...outcome.unavailable]);
    const liveNames = candidates.filter((name) => !unresolvedSet.has(name));
    markRevealedDeferredTools(
      result,
      liveNames.filter((name) => !addedNames.includes(name)),
    );
    return liveNames;
  };

  /**
   * `context_search` and `skills_load`: a hydrated result that loaded tools,
   * or a skill load that attached the tools its skills declare, carries
   * `tools_load`'s marker, and they attach to the run exactly as a load's do,
   * so the result's "attached" is true in this turn. Nothing else of the load
   * wrapper applies: there is no carried call, and no no-op loop to count.
   */
  const wrapSearch = (tool: T, execute: (...args: unknown[]) => unknown): T => ({
    ...tool,
    execute: (async (...args: unknown[]) => {
      const result = await execute(...args);
      try {
        attachFromResult(result);
      } catch (error) {
        // The search itself succeeded; the next run recovers from the
        // persisted loadedTools.
        log.warn(`live tool attach after ${tool.name} failed: ${String(error)}`);
      }
      return result;
    }) as T["execute"],
  });

  const wrapTools = (tools: T[]): T[] =>
    tools.map((tool) => {
      if (typeof tool.execute !== "function") {
        return tool;
      }
      if (RESULT_ATTACH_TOOLS.has(tool.name)) {
        return wrapSearch(tool, (tool.execute as (...args: unknown[]) => unknown).bind(tool));
      }
      if (tool.name !== "tools_load") {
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
          // Every name this load made callable on this run, added or revealed.
          // The replay below reads it, so an already-present name finishes the
          // model's original call exactly as a freshly loaded one does.
          let liveNames: string[] = [];
          let identicalNoops = 0;
          let noopShape: { key: string; names: string[]; code: string } | undefined;
          try {
            noopShape = extractAddedToolNames(result).length === 0 ? readNoopShape(result) : undefined;
            if (noopShape) {
              identicalNoops = countIdenticalNoop(noopShape.key);
            }
            liveNames = attachFromResult(result);
          } catch (error) {
            // The load itself succeeded; never turn an attach hiccup into a
            // tool failure. The next run recovers from persisted loadedTools.
            log.warn(`live tool attach failed: ${String(error)}`);
          }
          // Transparent autoload: the load carries the call the model made
          // (the progressive-disclosure guard rewrote a call to an unloaded
          // tool into this shape, or the model wrote it). Now that the tool is
          // live, run that call. The call stays on the record, so the model
          // reads what it did. A `call` beside several names or a toolset reads
          // as no call: every name above is attached and nothing runs, which is
          // what the load result's own note tells the model.
          const callId = readToolCallId(args) ?? "";
          const pending = readToolsLoadCall(readParams(args));
          if (noopShape && identicalNoops >= IDENTICAL_NOOP_LIMIT && !pending) {
            return repeatedNoopResult(noopShape, identicalNoops);
          }
          // The load may have named the tool without its `oc_` prefix; it
          // attached the registered name, so run the call under that (#869).
          const callName = pending ? resolveOcToolAlias(pending.name, (name) => liveNames.includes(name)) : undefined;
          if (!pending || !callName) {
            return result;
          }
          const target = agent?.state.tools.find((tool) => tool.name === callName);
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
              `transparent autoload: ${callName} loaded and executed in place. ` +
                `runId=${params.runId ?? "?"} sessionKey=${params.sessionKey ?? "?"}`,
            );
            // Carry the deferral marker onto the real result so Anthropic still
            // declares the new schema after the cache breakpoint.
            if (realResult && typeof realResult === "object") {
              const existingNames = extractAddedToolNames(realResult);
              // Read back off the load result rather than from a local: it is
              // the same list as before on every unflagged run, and on a
              // flagged one it also carries the names a no-op revealed, so the
              // replayed result re-emits their `tool_reference` too.
              const announced = extractAddedToolNames(result);
              (realResult as Record<string, unknown>).addedToolNames = [...new Set([...existingNames, ...announced])];
              // The load sent the tool's guide (agents/skills/pairings/); the
              // replayed call's result is what the model reads, so it rides there.
              appendGuideText(realResult, result);
              return realResult;
            }
            return realResult ?? result;
          } catch (error) {
            if (isToolAbortError(error)) {
              throw error;
            }
            // The call's own answer, coded, with the load beside it. Handing
            // back the bare load result here swallowed the call: a refused
            // argument read as `{status:"ok", loaded:[...]}`, and the model
            // never learnt its call did not run (live on mai at 238aae5ff).
            log.warn(`transparent autoload: ${callName} loaded but its call failed: ${String(error)}`);
            return autoloadedCallFailure(callName, error, extractAddedToolNames(result));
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
