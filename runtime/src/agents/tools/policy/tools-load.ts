/**
 * tools_load -- agent tool for attaching tool schemas mid-session.
 *
 * Replaces the older `tools_promote` (the term "promote" leaked an internal
 * tier model that never mattered to the LLM -- "load" is what the agent is
 * actually doing). Pass arrays of tools and/or toolsets, as many as the work
 * needs in one call:
 *
 *   tools_load({ tools: ["<name>", "<name>"] })
 *   tools_load({ toolsets: ["<id>"] })
 *   tools_load({ tools: ["<name>"], toolsets: ["<id>"] })
 *   tools_load({ tools: ["<name>"], call: { ...<name>'s arguments } })
 *
 * `call` is a shortcut for exactly one tool: beside one name and no toolsets,
 * the runtime's live attach executes `<name>` with those arguments once it is
 * live and returns that tool's result (live-tool-attach.ts). The
 * progressive-disclosure guard writes this shape when a model calls a tool
 * before loading it, so the call the model made stays on the record. Beside
 * several names or any toolset, `call` names no single tool to run: everything
 * loads exactly as it would without `call`, nothing runs, and the result says
 * so (`callNotRunNote`). Refusing that load taught a model that a load takes
 * one tool, so it loaded each tool on its own (2026-10-17).
 *
 * Loaded tools attach to the LIVE run: the runtime (pi 0.8x) appends the new
 * definitions to the running agent's tool state when this result lands, so
 * the model keeps its current turn and can call the new tools immediately.
 * The old auto-bump continuation ([[oc:tools-loaded]] wake-up message,
 * NO_REPLY ceremony, 50-bump budget) is gone; on Anthropic the new
 * definitions ride as defer_loading entries so the cached prefix survives.
 *
 * Loads PERSIST for the rest of the session. Re-loading an already-loaded
 * tool is a no-op -- detected and skipped.
 *
 * Runtime-owned since chunk 07 stage two, beside the policy it enforces: the
 * hard exclusions, the per-agent allowlist and the owner-only names are all
 * this directory's. The plugin still REGISTERS the tool (`api.registerTool`
 * with this factory, through `player-one/plugin-sdk/player-one-tool-visibility`), so what
 * the agent sees -- the name, the description bytes, the result shape and
 * `source: "plugin"` -- is unchanged by the move.
 */

import { readToolsLoadCall, readToolsLoadNameList } from "../../../canon/tools-load-call.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import { truncateForModel } from "../../../infra/truncate-for-model.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import type { SessionOwnerAuthoritySource } from "../../session-owner-authority.js";
import { teammateToolOfSession } from "../../team-chat/reply-tool.js";
import { payloadTextResult } from "../common.js";
import { searchTools } from "../registry/catalog.js";
import { getToolset, listToolsets } from "../registry/toolsets.js";
import { ownerSetupNote } from "./inside-session.js";
import { agentToolDescription, agentToolExists, agentToolIsOwnerOnly, readAgentToolLoadCeiling } from "./mcp-tools.js";
import { policyDeniedRemedy } from "./not-found.js";
import { loadTools } from "./session-loaded-tools.js";
import { resolveSubagentToolDenial } from "./subagent-policy.js";
import { spareTeammateToolOfToolsets } from "./teammate-tools.js";
import { gateToolLoad, resolveToolNames } from "./tools-load-gate.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

/**
 * Every result `tools_load` returns for a refusal or a fault, in one place.
 *
 * Exported so a test builds the REAL envelope instead of restating it. The
 * batch-9 fixture wrote `{status:"error", error:"kind_use_only", message}` by
 * hand -- a shape no producer in this tree writes -- and that is exactly why it
 * went green while the live refusal went on raising the save_memory nudge
 * (`.local/next-stage/mai-probe-int8.md`, FAIL 3). A test that calls this
 * cannot drift from what the tool ships.
 */
export function toolsLoadErrorResult(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** Local alias: the branches below read as `err(code, message)` and stay put. */
const err = toolsLoadErrorResult;

// The auto-bump continuation machinery (bump budget, [[oc:tools-loaded]]
// delivery, yield settle) went when tool loading became live-attach: the
// runtime appends loaded definitions to the running agent, so there is no
// follow-up turn to schedule. Its delivery runtime (`configureToolsLoadRuntime`,
// `deliverToolsLoadContinuation` and the `__g1_toolLoadDeliveryRuntime`
// candidate store) survived because registration still wired it into a factory
// argument the factory ignored; chunk 07 stage two deleted it with the move.

/**
 * What the registering context knows about the run this tool instance belongs
 * to. Only `channel` is read (it names the run's origin in an owner-only
 * refusal); the rest are carried because the registration site passes them and
 * a narrower type here would reject its object.
 */
export interface SessionDeliveryContext {
  /**
   * Which arm of the one owner-authority resolver made this run an owner run
   * (`agents/session-owner-authority.ts`). Named in the refusal line below:
   * `session-stamp` is a run that held owner authority solely because the
   * session carries the stamp, `connection` one whose caller carried it, and
   * `none` a run that resolved neither.
   */
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  channel?: string;
  accountId?: string;
  to?: string;
  threadId?: string | number;
  teamChat?: unknown;
  /** Runtime config snapshot for subagent policy resolution (`./subagent-policy.ts`). */
  config?: PlayerOneConfig;
  /** Active run id for turn-scoped policy reads. */
  runId?: string;
}

const loadLog = createSubsystemLogger("tools-load");

/**
 * The one line that names the owner-only gate's inputs when it refuses a load.
 *
 * The 0.3.208 shakedown of tenant-1a2b3c4e watched `oc_cron` load and serve three
 * calls at 08:51-08:53 and then answer `owner_only` at 08:57 -- same session,
 * same sender, no restart (abnormality 1). Neither log sink named what the gate
 * had been given, so the flip could not be attributed from the chair: the
 * refusal sentence says owner authority was absent without saying which run
 * asked, on whose authority, or whether an authority was supplied at all.
 *
 * So the refusal says it. The distinction that matters is `false` against
 * absent: `false` is a run that resolved a non-owner sender (a subagent, an
 * external user), while `undefined` is a registration site that passed no
 * authority at all -- a different defect with a different owner. `runOrigin` is
 * the registering run's delivery channel, which is what tells a platform
 * re-entry apart from a person typing.
 *
 * Since 0.3.209 the authority is one resolver's verdict, so the line names the
 * arm that produced it too (`agents/session-owner-authority.ts`): `connection`
 * for a caller that carried owner authority itself, `session-stamp` for a run
 * that held it only because the session carries the stamp, `none` for neither,
 * and `absent` for a registration site that resolved nothing at all.
 */
export function buildOwnerOnlyLoadRefusalLog(params: {
  blocked: readonly string[];
  agentId: string;
  sessionKey: string;
  runOrigin?: string;
  registrationSenderIsOwner: boolean | undefined;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
}): string {
  const authority =
    params.registrationSenderIsOwner === undefined ? "absent" : String(params.registrationSenderIsOwner);
  return (
    `tools_load refused owner_only: tools=[${params.blocked.join(", ")}] ` +
    `agent=${params.agentId} session=${params.sessionKey} ` +
    `runOrigin=${params.runOrigin?.trim() || "unknown"} registrationSenderIsOwner=${authority} ` +
    `authoritySource=${params.ownerAuthoritySource ?? "absent"}`
  );
}

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

const asStringArray = readToolsLoadNameList;

/** How many registered names a miss suggests. */
const CLOSEST_TOOLS = 3;

/**
 * For each requested name that is not a registered tool, the closest
 * registered names by the catalogue's own search (`searchTools`, the scoring
 * tools_search and context_search use), the name's words read as the query:
 * a direct load never dead-ends (operator, 2026-09-25). With nothing close,
 * the old advice to check the name with tools_search.
 */
function closestToolsNote(unknown: readonly string[]): string {
  const close = unknown.map((name) => ({
    name,
    closest: searchTools(name.replace(/[^\p{L}\p{N}]+/gu, " "), CLOSEST_TOOLS).map((tool) => tool.name),
  }));
  if (close.every(({ closest }) => closest.length === 0)) {
    return ' Find the right one with `context_search` (attach: ["tools"]) rather than retrying the same name.';
  }
  return close
    .filter(({ closest }) => closest.length > 0)
    .map(({ name, closest }) => ` Closest${unknown.length > 1 ? ` to ${name}` : ""}: ${closest.join(", ")}.`)
    .join("");
}

/**
 * What a load says when it carried a `call` that names no single tool to run
 * (several names, or any toolset). The load itself went through as if `call`
 * were absent, so the note says the call did not run, why, and that loading
 * several at once is right: the refusal this replaced read as "a load takes one
 * tool", and the model that read it loaded each tool on its own (2026-10-17).
 * `attached` is false only when nothing this load named is attached, where
 * pointing at a tool to call would send the model to one it does not have.
 * The attached variant ends by ruling out a re-load: the first sentence says
 * how `call` would run, and a model could otherwise retry as a one-tool load
 * with `call`, which the live attach replays even on a no-op, so it works but
 * spends the very step this note exists to save.
 */
export function callNotRunNote(attached: boolean): string {
  return (
    " NOTE: `call` did not run: it runs only when `tools` names exactly one tool and no `toolsets` are given. " +
    "Loading several tools in one call is right." +
    (attached
      ? " Every tool this load attached is live now; call the one you meant by its own name, in this same turn. " +
        "Do not call tools_load for it again."
      : "")
  );
}

// readAgentToolAllowlist is the runtime's reader, shared with the dispatch-time
// not-found classifier, so load-time and dispatch-time verdicts about "is this
// tool policy-denied" can never diverge. The loader reads it through
// readAgentToolLoadCeiling, which adds only the agent's MCP tools.

/**
 * What a load needs to send the guides of the tools it was asked for by name
 * (`agents/skills/pairings/`): the skill a tool's manual lives in arrives with
 * the tool, once per window. Absent, a load sends none.
 */
export type ToolsLoadGuides = {
  workspaceDir?: string;
  deliverGuides: (
    ctx: { agentId: string; sessionKey: string; workspaceDir?: string },
    tools: readonly string[],
  ) => Promise<{ text: string } | null>;
};

/**
 * A load's result with its guides: the payload text the model always reads,
 * then the guides as a block of their own, so a skill's text is not escaped
 * into JSON. The payload's fields stay on the result, where the live attach
 * and pi read the load's marker, and `guideText` lets the live attach carry
 * the guides onto a replayed call's result.
 */
function withGuides(result: Record<string, unknown>, guides: { text: string } | null) {
  if (!guides) {
    return result;
  }
  const payload = payloadTextResult(result);
  return {
    ...result,
    content: [...payload.content, { type: "text" as const, text: guides.text }],
    details: result,
    guideText: guides.text,
  };
}

export function createToolsLoadTool(
  registrationSessionKey?: string,
  registrationAgentId?: string,
  registrationSenderIsOwner?: boolean,
  deliveryContext?: SessionDeliveryContext,
  guideOptions?: ToolsLoadGuides,
) {
  return {
    name: "tools_load",
    label: "Load Tools",
    description:
      "Attach tool schemas on demand. Name every tool you already know you need in one call (`tools: ['<name>', ...]`); attached tools are callable immediately in this same turn and stay attached for the session, so never re-load one that is already live.\n\n" +
      "A toolset (`tools_load({ toolsets: ['<id>'] })`) attaches every tool in a named group, and each schema then rides every later turn; load a toolset only when the work needs most of the group; to reach one tool, name that tool.\n\n" +
      "Silent to the user: continue the task with the new tools. Never `exec` to imitate a loaded tool, spawn a placeholder helper for it, or end the turn to wait for it.\n\n" +
      'RECOVERY: when a tool is absent or returns "Tool not found", load it by name ONCE and retry in the same turn. If the result says it could not attach to this run, it is available next turn. If denied or unknown, stop calling it and say so.',
    parameters: {
      type: "object",
      properties: {
        tools: {
          type: "array",
          items: { type: "string" },
          description: "Exact tool names to attach, every one you need in this one call.",
        },
        toolsets: {
          type: "array",
          items: { type: "string" },
          description: "Toolset ids. Each attaches every tool in its group for the rest of the chat.",
        },
        call: {
          type: "object",
          properties: {},
          additionalProperties: true,
          description:
            "Optional shortcut: arguments for a tool to run as soon as it is attached, returning its result. It runs only when `tools` names exactly one tool and no `toolsets` are given; beside several names everything still loads and the call does not run.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      try {
        const sessionKey = ctx?.sessionKey || registrationSessionKey || "";
        // agentId comes from registration context (api.registerTool factory ctx).
        // Per-call ctx may omit it; the registration ctx always has it for
        // agent-scoped tools.
        const agentId = (typeof ctx?.agentId === "string" && ctx.agentId) || registrationAgentId || "";
        if (!sessionKey) {
          return err("no_session", "Cannot load tools: no session key available.");
        }
        if (!agentId) {
          return err("no_agent", "Cannot load tools: no agent id available.");
        }

        const requestedTools = asStringArray(params.tools);
        const requestedToolsets = asStringArray(params.toolsets);

        if (Object.hasOwn(params, "toolset")) {
          return err(
            "invalid_argument",
            '`toolset` is not valid for tools_load. Use `tools: ["<name>"]` or `toolsets: ["<id>"]`.',
          );
        }

        const hasCall = Object.hasOwn(params, "call") && params.call !== undefined;
        if (hasCall) {
          const call = params.call;
          if (!call || typeof call !== "object" || Array.isArray(call)) {
            return err("invalid_argument", "`call` must be an object: the arguments for the tool named in `tools`.");
          }
        }
        // Whether the live attach will run `call` is `readToolsLoadCall`'s
        // verdict, the one reader it uses itself, so this note and the replay
        // cannot disagree about a load's shape (a repeated name counts twice in
        // both). A call it will not run changes nothing else about the load.
        const callNotRun = hasCall && readToolsLoadCall(params) === undefined;

        if (requestedTools.length === 0 && requestedToolsets.length === 0) {
          return err(
            "missing_argument",
            "Pass `tools` (array of names) and/or `toolsets` (array of group ids). At least one must be non-empty.",
          );
        }

        // ── Resolve toolsets ─────────────────────────────────────────────
        const acceptedToolsets: string[] = [];
        const unknownToolsets: string[] = [];
        const expandedFromToolsets = new Set<string>();
        for (const id of requestedToolsets) {
          const set = getToolset(id);
          if (!set) {
            unknownToolsets.push(id);
            continue;
          }
          acceptedToolsets.push(set.id);
          for (const t of set.tools) {
            expandedFromToolsets.add(t);
          }
        }
        if (unknownToolsets.length > 0 && acceptedToolsets.length === 0 && requestedTools.length === 0) {
          const available = listToolsets().map((t) => t.id);
          return err(
            "unknown_toolset",
            `None of the requested toolsets are defined: ${unknownToolsets.join(", ")}. Available: ${available.join(", ")}.`,
          );
        }

        // ── Resolve individual tools ─────────────────────────────────────
        // A name without the `oc_` prefix of a tool registered with it loads
        // that tool, and the result names the canonical spelling (#869).
        const {
          accepted: acceptedTools,
          unknown: unknownTools,
          aliases,
        } = resolveToolNames(requestedTools, agentToolExists(agentId), { allowBareRouterPrefix: true });
        const aliasPairs = Object.entries(aliases);
        const aliasNote = aliasPairs.length
          ? ` NOTE: ${aliasPairs.map(([requested, canonical]) => `${requested} is registered as ${canonical}`).join("; ")}; call ${aliasPairs.length === 1 ? "it by that name" : "them by those names"}.`
          : "";

        // ── Boundaries no policy can lift ────────────────────────────────
        // Checked BEFORE the allowlist, because that is the order the
        // advertisement gate uses: a tool excluded here is stripped from the
        // agent's dispatch registry whatever its policy says. Reporting it as
        // "not in your role's tool policy" sent an operator to authorise a
        // change that could never take effect (#515), and loading it wrote a
        // name that came back `alreadyPresent` while never dispatching (#513).
        // The three gates (hard exclusions, allowlist, owner-only) are
        // `gateToolLoad`'s, shared with the hydrated context_search attach; the
        // sections below turn its verdict into this tool's results, in the
        // order the gates run. A sandboxed agent has no tools_load
        // (requiresToolLoader), and the runtime's own dispatch gate stays
        // fail-closed regardless of what this loader accepts.
        // The allowlist with the agent's permitted MCP tools on it, and their
        // owner-only verdict beside the registry's (mcp-tools.ts).
        const runId = (typeof ctx?.runId === "string" && ctx.runId) || deliveryContext?.runId;
        const ceiling = await readAgentToolLoadCeiling(agentId, {
          sessionKey,
          senderIsOwner: registrationSenderIsOwner,
          runId,
        });
        // A toolset naming both teammate tools loads the one this session takes.
        const spareTeammate = spareTeammateToolOfToolsets(
          expandedFromToolsets,
          acceptedTools,
          () => teammateToolOfSession({ agentId, sessionKey, allowlist: ceiling }),
          ceiling,
        );
        if (spareTeammate) {
          expandedFromToolsets.delete(spareTeammate);
        }
        const toLoadAll = Array.from(new Set([...acceptedTools, ...expandedFromToolsets]));
        // The names above are checked against the GLOBAL registry and the
        // agent's own MCP tools; the agent's dispatch registry is further
        // clamped by its tool policy.
        const subagentDenial = resolveSubagentToolDenial(sessionKey, deliveryContext?.config);
        const gate = gateToolLoad({
          names: toLoadAll,
          agentId,
          allowlist: ceiling,
          isOwner: registrationSenderIsOwner === true,
          isOwnerOnly: agentToolIsOwnerOnly(agentId),
          isSubagentDenied: subagentDenial?.isDenied,
        });
        const hardExcluded = gate.excluded;
        if (hardExcluded.length > 0) {
          const excludedNames = hardExcluded.map((entry) => entry.name);
          if (gate.afterExclusion.length === 0 && acceptedToolsets.length === 0) {
            return err(
              "excluded_by_design",
              `Excluded by design, not by policy: ${excludedNames.join(", ")}. ` +
                hardExcluded.map((entry) => entry.reason).join(" ") +
                " Do NOT retry and do not request a policy change; achieve the goal another way.",
            );
          }
        }
        const excludedNote = hardExcluded.length
          ? ` NOTE: ${hardExcluded.map((entry) => entry.name).join(", ")} ${hardExcluded.length === 1 ? "was" : "were"} NOT loaded -- excluded by design, not by policy. ${hardExcluded.map((entry) => entry.reason).join(" ")} Do not retry ${hardExcluded.length === 1 ? "it" : "them"}.`
          : "";

        // ── Per-agent availability ───────────────────────────────────────
        // Loading (and advertising) a policy-denied tool produces "Tool X not
        // found" at call time with no way for the model to tell why -- filter
        // here and say so instead.
        const unavailableTools = gate.unavailable;
        // A name of the teammate pair this agent does not hold while it holds
        // the other is not the operator's to add: say which one it has. The
        // gate leaves it out of this list when the call asked for both.
        const heldInPlaceText = gate.heldInPlace
          .map(({ name, held }) => `${name} is not in your role's tool policy: ${policyDeniedRemedy(name, held)}.`)
          .join(" ");
        if (gate.afterAllowlist.length === 0 && (unavailableTools.length > 0 || heldInPlaceText)) {
          return err(
            "unavailable_for_agent",
            [
              unavailableTools.length > 0
                ? `Not available to this agent (tool policy): ${unavailableTools.join(", ")}. ` +
                  "These tools exist on the platform but your role's tool policy does not include them. " +
                  `To use ${unavailableTools.length === 1 ? "it" : "them"}, ${policyDeniedRemedy(unavailableTools.join(", "))}.`
                : "",
              heldInPlaceText,
            ]
              .filter(Boolean)
              .join(" "),
          );
        }

        // ── Owner-only gating ────────────────────────────────────────────
        // Owner-only tools (cron/gateway/nodes ...) are dispatchable ONLY in an
        // owner session: Player One's applyOwnerOnlyToolPolicy strips them for a
        // non-owner sender (e.g. a spawned subagent). "Loading" one would persist
        // a name that returns "Tool X not found" at call time forever, and a
        // recovery tools_load then no-ops on alreadyPresent -> permanent deadlock
        // (the live bug). Refuse the load up-front instead of lying with
        // status:ok. The verdict is the runtime's one owner-only name source
        // (agents/tools/policy/owner-only.ts, through the tool-policy seam):
        // the same set dispatch strips by, taught by every tool that declares
        // itself owner-only, so this refusal and the dispatch gate cannot
        // drift (senderIsOwner !== true => stripped).
        const ownerOnlyBlocked = gate.ownerOnly;
        const toLoad = gate.permitted;
        const ownerSetup = ` ${ownerSetupNote(sessionKey)}`.trimEnd();
        if (ownerOnlyBlocked.length > 0 && toLoad.length === 0 && acceptedToolsets.length === 0) {
          const one = ownerOnlyBlocked.length === 1;
          const runOrigin = deliveryContext?.channel?.trim();
          loadLog.info(
            buildOwnerOnlyLoadRefusalLog({
              blocked: ownerOnlyBlocked,
              agentId,
              sessionKey,
              runOrigin,
              registrationSenderIsOwner,
              ownerAuthoritySource: deliveryContext?.ownerAuthoritySource,
            }),
          );
          const authorityFailure =
            `Owner authority was not present when this${runOrigin ? ` ${runOrigin}` : ""} run registered its tools. ` +
            "This is expected for a non-owner sender or subagent; for an owner-initiated internal run, it means delegated owner authority was not preserved to this point. ";
          return err(
            "owner_only",
            `Owner-only, cannot load in this session: ${ownerOnlyBlocked.join(", ")}. ` +
              authorityFailure +
              `${one ? "This tool is" : "These tools are"} dispatchable only with owner authority, so loading cannot attach ` +
              `${one ? "it" : "them"} -- ${one ? "it" : "they"} would return "not found" at call time. ` +
              `Do NOT retry. Achieve the goal another way, or hand it back to the owner / operator agent to run ${one ? "it" : "them"}.${ownerSetup}`,
          );
        }
        const ownerOnlyNote = ownerOnlyBlocked.length
          ? ` NOTE: ${ownerOnlyBlocked.join(", ")} ${ownerOnlyBlocked.length === 1 ? "is an owner-only tool" : "are owner-only tools"} and ${ownerOnlyBlocked.length === 1 ? "was" : "were"} NOT loaded -- owner authority was not present when this${deliveryContext?.channel?.trim() ? ` ${deliveryContext.channel.trim()}` : ""} run registered its tools, so ${ownerOnlyBlocked.length === 1 ? "it is" : "they are"} not dispatchable here. This is expected for a non-owner sender or subagent; an owner-initiated internal run has lost delegated authority if it reaches this result. Do not retry ${ownerOnlyBlocked.length === 1 ? "it" : "them"}; hand owner-only work back to the operator agent.${ownerSetup}`
          : "";

        // ── Subagent policy gating ───────────────────────────────────────
        // Subagent sessions apply `resolveSubagentToolPolicyForSession` at
        // construction (`pi-tools.ts`), stripping SUBAGENT_TOOL_DENY_ALWAYS
        // (e.g. `oc_session_status`), SUBAGENT_TOOL_DENY_LEAF (`oc_subagents`,
        // `oc_sessions_spawn`, `oc_agents_list` when `role === "leaf"`), and
        // any configured `tools.subagents.tools` rules. Refuse up-front rather
        // than persisting to `loadedTools` and promising next-turn attach.
        const subagentDenied = gate.subagentDenied;
        if (subagentDenied.length > 0 && toLoad.length === 0 && acceptedToolsets.length === 0) {
          return err(
            "subagent_policy_denied",
            subagentDenial?.reasonFor(subagentDenied) ??
              `Not available to this subagent session (subagent policy): ${subagentDenied.join(", ")}.`,
          );
        }
        const subagentDeniedNote = subagentDenied.length
          ? ` NOTE: ${
              subagentDenial?.reasonFor(subagentDenied) ??
              `${subagentDenied.join(", ")} ${subagentDenied.length === 1 ? "was" : "were"} NOT loaded (denied by subagent tool policy).`
            }`
          : "";

        // ── Apply ────────────────────────────────────────────────────────
        const diff = await loadTools(agentId, sessionKey, toLoad);

        // Guides follow tools named one by one: a toolset is a request for a
        // group, not for each tool's manual. One hop only (pairings/expand.ts).
        const named = new Set(acceptedTools);
        const guidesFor = (live: readonly string[]) =>
          guideOptions
            ? guideOptions.deliverGuides(
                { agentId, sessionKey, workspaceDir: guideOptions.workspaceDir },
                live.filter((name) => named.has(name)),
              )
            : Promise.resolve(null);

        // When a toolset expansion is clamped to the agent's policy, some
        // requested tools are silently dropped (reported as `unavailableTools`).
        // SHOW the agent exactly which tools were policy-denied and what to do,
        // so it doesn't keep blindly retrying a tool its role can't load.
        const unavailNote =
          (unavailableTools.length
            ? ` NOTE: ${unavailableTools.join(", ")} ${unavailableTools.length === 1 ? "is" : "are"} not in your role's tool policy and ${unavailableTools.length === 1 ? "was" : "were"} NOT loaded -- to use ${unavailableTools.length === 1 ? "it" : "them"}, ${policyDeniedRemedy(unavailableTools.join(", "))}.`
            : "") + (heldInPlaceText ? ` NOTE: ${heldInPlaceText}` : "");

        // `unknownTools` rode in the payload with nothing in the message to
        // explain it, so a name that does not exist got the "already attached"
        // sentence and no hint that it was wrong (#564).
        const unknownNote = unknownTools.length
          ? ` NOTE: ${unknownTools.join(", ")} ${unknownTools.length === 1 ? "is not a registered tool" : "are not registered tools"} on this platform, so nothing was attached for ${unknownTools.length === 1 ? "it" : "them"}.${closestToolsNote(unknownTools)}`
          : "";
        const unknownToolsetNote = unknownToolsets.length
          ? ` NOTE: ${unknownToolsets.join(", ")} ${unknownToolsets.length === 1 ? "is not a defined toolset" : "are not defined toolsets"}, so nothing was attached for ${unknownToolsets.length === 1 ? "it" : "them"}.`
          : "";

        // No-op: nothing new. Skip the auto-bump so we don't burn a bump
        // and don't render a duplicate "Tools Loaded" card.
        //
        // Which no-op it was decides what the agent should do next, so the
        // message says which. "Already attached, no action needed" is true
        // ONLY when something was already present; saying it for a name that
        // does not exist, or for a toolset policy clamped away, sends the
        // agent to call a tool it does not have and fail at dispatch with
        // "not found" -- the loop #513/#515 closed, reached by the branch
        // that fix did not touch (#564).
        if (diff.added.length === 0) {
          const noopGuides = await guidesFor(diff.alreadyPresent);
          return withGuides(
            ok({
              loaded: [],
              toolsets: acceptedToolsets,
              alreadyPresent: diff.alreadyPresent,
              ...(unknownTools.length ? { unknownTools } : {}),
              ...(unknownToolsets.length ? { unknownToolsets } : {}),
              ...(unavailableTools.length ? { unavailableTools } : {}),
              ...(ownerOnlyBlocked.length ? { ownerOnlyBlocked } : {}),
              ...(subagentDenied.length ? { subagentDenied } : {}),
              ...(hardExcluded.length ? { excludedByDesign: hardExcluded.map((e) => e.name) } : {}),
              ...(aliasPairs.length ? { aliases } : {}),
              autoBump: { scheduled: false, remaining: 0, batched: false, skipped: "noop" },
              message:
                (diff.alreadyPresent.length > 0
                  ? "Already loaded earlier in this session -- the schemas are already attached. No action needed; just continue with the user's request."
                  : "Nothing was attached by this call, and nothing was already loaded.") +
                (callNotRun ? callNotRunNote(diff.alreadyPresent.length > 0) : "") +
                aliasNote +
                unknownNote +
                unknownToolsetNote +
                unavailNote +
                ownerOnlyNote +
                subagentDeniedNote +
                excludedNote,
            }),
            noopGuides,
          );
        }

        // Loaded tools are deliberately absent from the base system prompt
        // (listing them there would rewrite the cached system segment on every
        // load), so this result is the model's durable announcement of what
        // just became available. The runtime attaches the definitions to the
        // LIVE run when this result lands (live-tool-attach), so the model can
        // call them immediately -- no continuation is scheduled.
        const nowAvailableLines = diff.added.map((name) => {
          const summary = toolSummaryLine(agentToolDescription(agentId, name));
          return summary ? `- ${name}: ${summary}` : `- ${name}`;
        });

        const loadGuides = await guidesFor([...diff.added, ...diff.alreadyPresent]);
        return withGuides(
          ok({
            loaded: diff.added,
            // pi 0.8x deferred tool loading: the runtime lifts this onto the
            // ToolResultMessage so supporting Anthropic models declare the newly
            // loaded tools with defer_loading and the cached prefix survives.
            addedToolNames: diff.added,
            toolsets: acceptedToolsets,
            ...(diff.alreadyPresent.length ? { alreadyPresent: diff.alreadyPresent } : {}),
            ...(unknownTools.length ? { unknownTools } : {}),
            ...(unknownToolsets.length ? { unknownToolsets } : {}),
            ...(unavailableTools.length ? { unavailableTools } : {}),
            ...(ownerOnlyBlocked.length ? { ownerOnlyBlocked } : {}),
            ...(subagentDenied.length ? { subagentDenied } : {}),
            ...(hardExcluded.length ? { excludedByDesign: hardExcluded.map((e) => e.name) } : {}),
            ...(aliasPairs.length ? { aliases } : {}),
            // Wire-compat stub: old UI builds check autoBump.scheduled === true.
            autoBump: { scheduled: false, remaining: 0, batched: false, skipped: "live-attach" },
            message:
              `Now available:\n${nowAvailableLines.join("\n")}\n\n` +
              "These tools are attached to your current run -- call them directly now, in this turn. " +
              "Do not ask the user to continue and do not announce the load." +
              (callNotRun ? callNotRunNote(true) : "") +
              aliasNote +
              // A misspelt name beside good ones was reported only in the
              // payload's `unknownTools`, so "call the one you meant" could point
              // at a tool that never loaded; the no-op branch already said so.
              unknownNote +
              unknownToolsetNote +
              unavailNote +
              ownerOnlyNote +
              subagentDeniedNote +
              excludedNote,
          }),
          loadGuides,
        );
      } catch (error) {
        return err("load_failed", (error as Error).message);
      }
    },
  };
}

/**
 * First sentence of a tool description, capped, for the "Now available" list
 * in the load result. The full description travels with the deferred tool
 * schema, so this is orientation, not documentation.
 */
export function toolSummaryLine(description: string | undefined): string | undefined {
  const firstLine = description?.trim().split("\n", 1)[0]?.trim();
  if (!firstLine) {
    return undefined;
  }
  const sentence = firstLine.match(/^.*?[.!?](?:\s|$)/)?.[0]?.trim() ?? firstLine;
  // Cut at 137 but only past 140, exactly as before; the marker replaces "...".
  return truncateForModel(sentence, 137, { what: "description", when: 140 });
}
