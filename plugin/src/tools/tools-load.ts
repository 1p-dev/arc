/**
 * tools_load -- agent tool for attaching tool schemas mid-session.
 *
 * Replaces the older `tools_promote` (the term "promote" leaked an internal
 * tier model that never mattered to the LLM -- "load" is what the agent is
 * actually doing). Pass arrays of tools and/or toolsets:
 *
 *   tools_load({ tools: ["oc_browser"] })
 *   tools_load({ toolsets: ["job-admin", "workspace-use"] })
 *   tools_load({ tools: ["site_admin"], toolsets: ["job-admin"] })
 *
 * Loaded tools attach to the LIVE run: the gateway (pi 0.8x) appends the new
 * definitions to the running agent's tool state when this result lands, so
 * the model keeps its current turn and can call the new tools immediately.
 * The old auto-bump continuation ([[oc:tools-loaded]] wake-up message,
 * NO_REPLY ceremony, 50-bump budget) is gone; on Anthropic the new
 * definitions ride as defer_loading entries so the cached prefix survives.
 *
 * Loads PERSIST for the rest of the session. Re-loading an already-loaded
 * tool is a no-op -- detected and skipped.
 */

import { isOwnerOnlyToolName as isGatewayOwnerOnlyToolName } from "openclaw/plugin-sdk/tool-policy";
import { loadTools } from "../tools-visibility.js";
import { getTool, isOwnerOnlyTool } from "openclaw/plugin-sdk/easy-tool-registry";
import { getToolset, listToolsets } from "openclaw/plugin-sdk/easy-tool-registry";
import { readAgentToolAllowlist, policyDeniedRemedy } from "../agent-tool-allowlist.js";
import { toolHardExclusion } from "openclaw/plugin-sdk/tool-policy";
import type { PluginRuntime } from "openclaw/plugin-sdk";
import { truncateForModel } from "../truncate-for-model.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

// The auto-bump continuation machinery (bump budget, [[oc:tools-loaded]]
// delivery, yield settle) was removed when tool loading became live-attach:
// the gateway appends loaded definitions to the running agent, so there is no
// follow-up turn to schedule. The delivery runtime plumbing below survives
// because registration still wires it; removing it end-to-end is follow-up
// cleanup once live-attach has soaked.

/** Signature of the runtime function we use to fire the continuation message. */
export type SessionDeliverFn = (params: {
  sessionKey: string;
  message: string;
  deliver: boolean;
  idempotencyKey?: string;
  channel?: string;
  accountId?: string;
  to?: string;
  threadId?: string | number;
  inputProvenance?: Parameters<PluginRuntime["subagent"]["run"]>[0]["inputProvenance"];
  teamChat?: Parameters<PluginRuntime["subagent"]["run"]>[0]["teamChat"];
}) => Promise<{ runId?: string }>;

interface SessionDeliveryRuntimeStore {
  candidates: SessionDeliverFn[];
  preferred?: SessionDeliverFn;
}

// EasyClaw evaluates the plugin in both gateway-bound and hook-only contexts.
// Tool factories from either context can become the live registry, so retain
// every delivery runtime on globalThis and discard only candidates that prove
// they are unavailable. This mirrors the voice-prime runtime selection: a
// later hook-only evaluation must never replace the usable gateway runtime.
const deliveryRuntimeStore: SessionDeliveryRuntimeStore =
  ((globalThis as any).__g1_toolLoadDeliveryRuntime ??= { candidates: [] });

function registerSessionDeliveryRuntime(deliver: SessionDeliverFn): void {
  if (!deliveryRuntimeStore.candidates.includes(deliver)) {
    deliveryRuntimeStore.candidates.unshift(deliver);
  }
}

/** Register one delivery candidate for each plugin evaluation context. */
export function configureToolsLoadRuntime(deliver: SessionDeliverFn): void {
  registerSessionDeliveryRuntime(deliver);
}

function isUnavailableSessionDeliveryRuntime(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /subagent methods are only available during a gateway request|requires a gateway request scope|No scope set/i.test(
    message,
  );
}

async function deliverWithAvailableRuntime(
  params: Parameters<SessionDeliverFn>[0],
): Promise<{ runId?: string }> {
  const candidates = [
    ...deliveryRuntimeStore.candidates,
    ...(deliveryRuntimeStore.preferred ? [deliveryRuntimeStore.preferred] : []),
  ].filter((candidate, index, all) => all.indexOf(candidate) === index);

  let unavailableError: unknown;
  for (const deliver of candidates) {
    try {
      const result = await deliver(params);
      deliveryRuntimeStore.preferred = deliver;
      deliveryRuntimeStore.candidates = [deliver];
      return result;
    } catch (error) {
      if (!isUnavailableSessionDeliveryRuntime(error)) {
        deliveryRuntimeStore.preferred = deliver;
        throw error;
      }
      unavailableError = error;
      deliveryRuntimeStore.candidates = deliveryRuntimeStore.candidates.filter(
        (candidate) => candidate !== deliver,
      );
      if (deliveryRuntimeStore.preferred === deliver) {
        deliveryRuntimeStore.preferred = undefined;
      }
    }
  }

  throw unavailableError ?? new Error("Tools load continuation runtime is unavailable.");
}

/** Shared dispatcher passed to every per-session tools_load factory. */
export const deliverToolsLoadContinuation: SessionDeliverFn = deliverWithAvailableRuntime;

export interface SessionDeliveryContext {
  channel?: string;
  accountId?: string;
  to?: string;
  threadId?: string | number;
  teamChat?: Parameters<PluginRuntime["subagent"]["run"]>[0]["teamChat"];
}

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

function asStringArray(value: unknown): string[] {
  if (typeof value === "string") {
    const t = value.trim();
    return t ? [t] : [];
  }
  if (!Array.isArray(value)) return [];
  return value
    .filter((x): x is string => typeof x === "string")
    .map((s) => s.trim())
    .filter(Boolean);
}

// readAgentToolAllowlist now lives in ../agent-tool-allowlist.js (shared with the
// dispatch-time not-found classifier, so load-time and dispatch-time verdicts
// about "is this tool policy-denied" can never diverge).

export function createToolsLoadTool(
  registrationSessionKey?: string,
  _deliverToSession?: SessionDeliverFn,
  registrationAgentId?: string,
  registrationSenderIsOwner?: boolean,
  deliveryContext?: SessionDeliveryContext,
) {
  return {
    name: "tools_load",
    label: "Load Tools",
    description:
      "Attach tool schemas for the rest of this session.\n\n" +
      "RULES:\n" +
      "1. Load exact tools by default: `tools_load({ tools: ['job_create'] })`. Use `toolsets` only when the current task genuinely needs several tools from that bundle: `tools_load({ toolsets: ['job-admin'] })`. Combine all known needs in one call.\n" +
      "2. Loads persist for the session. Don't re-load tools already attached.\n" +
      "3. The new tools attach to your CURRENT run immediately: after this result you can call them right away, in this same turn. Do NOT `exec` to simulate a tool you just loaded, do NOT spawn placeholder subagents, and do NOT end your turn to \"wait\" for the tools.\n" +
      "4. Silent to the user: never write \"I've loaded X\" or \"please send Y again\". Just continue the task with the new tools.\n\n" +
      "RECOVERY: if a required named tool is absent from the live tool list, or a call returns \"Tool not found\", call `tools_load({ tools: ['<name>'] })` ONCE to classify and recover it. On success the tool attaches immediately and you can retry the call in this same turn; if the result notes it could not attach to the current run, it becomes available next turn -- do not retry it this turn. Don't `tools_search`, don't `exec` to diagnose, and don't `save_memory`. A result of `owner_only` or `unavailable_for_agent` is terminal for the current policy: do not retry or infer a registry, restart, or transport fault. `excluded_by_design` is terminal outright -- the tool is a boundary rather than a permission, no policy grants it, so do not retry it and do not ask for a policy change. For `owner_only`, achieve the goal another way or hand the work to the owner/operator agent. For `unavailable_for_agent`, only the operator agent may widen its policy when genuinely needed. Trust the result over this rule.",
    parameters: {
      type: "object",
      properties: {
        tools: {
          type: "array",
          items: { type: "string" },
          description: "Exact tool names to load (e.g. ['oc_browser', 'site_admin']).",
        },
        toolsets: {
          type: "array",
          items: { type: "string" },
          description:
            "Toolset ids to load (e.g. ['job-admin', 'workspace-use']). Each id expands to every tool in the set.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      try {
        const sessionKey = ctx?.sessionKey || registrationSessionKey || "";
        // agentId comes from registration context (api.registerTool factory ctx).
        // Per-call ctx may omit it; the registration ctx always has it for
        // agent-scoped tools. See engram/concepts/problems/plugin-tool-sessionkey-registration.md.
        const agentId = (typeof ctx?.agentId === "string" && ctx.agentId)
          || registrationAgentId
          || "";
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
            '`toolset` is not valid for tools_load. Use `toolsets: ["job-admin"]` or `tools: ["job_create"]`.',
          );
        }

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
          for (const t of set.tools) expandedFromToolsets.add(t);
        }
        if (unknownToolsets.length > 0 && acceptedToolsets.length === 0 && requestedTools.length === 0) {
          const available = listToolsets().map((t) => t.id);
          return err(
            "unknown_toolset",
            `None of the requested toolsets are defined: ${unknownToolsets.join(", ")}. Available: ${available.join(", ")}.`,
          );
        }

        // ── Resolve individual tools ─────────────────────────────────────
        const acceptedTools: string[] = [];
        const unknownTools: string[] = [];
        for (const name of requestedTools) {
          if (getTool(name)) {
            acceptedTools.push(name);
          } else {
            unknownTools.push(name);
          }
        }

        // ── Boundaries no policy can lift ────────────────────────────────
        // Checked BEFORE the allowlist, because that is the order the
        // advertisement gate uses: a tool excluded here is stripped from the
        // agent's dispatch registry whatever its policy says. Reporting it as
        // "not in your role's tool policy" sent an operator to authorise a
        // change that could never take effect (#515), and loading it wrote a
        // name that came back `alreadyPresent` while never dispatching (#513).
        // isSandbox is false here: a sandboxed agent has no tools_load
        // (requiresToolLoader), and the gateway's own dispatch gate stays
        // fail-closed regardless of what this loader accepts.
        let toLoadAll = Array.from(new Set([...acceptedTools, ...expandedFromToolsets]));
        const hardExcluded = toLoadAll.flatMap((name) => {
          const exclusion = toolHardExclusion(name, { agentId, isSandbox: false });
          return exclusion ? [{ name, ...exclusion }] : [];
        });
        if (hardExcluded.length > 0) {
          const excludedNames = hardExcluded.map((entry) => entry.name);
          toLoadAll = toLoadAll.filter((name) => !excludedNames.includes(name));
          if (toLoadAll.length === 0 && acceptedToolsets.length === 0) {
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
        // getTool()/getToolset() above check the GLOBAL registry; the agent's
        // dispatch registry is further clamped by its tool policy. Loading
        // (and advertising) a policy-denied tool produces "Tool X not found"
        // at call time with no way for the model to tell why -- filter here
        // and say so instead.
        const allowlist = await readAgentToolAllowlist(agentId);
        let toLoad = toLoadAll;
        let unavailableTools: string[] = [];
        if (allowlist) {
          unavailableTools = toLoad.filter((name) => !allowlist.has(name));
          toLoad = toLoad.filter((name) => allowlist.has(name));
          if (toLoad.length === 0 && unavailableTools.length > 0) {
            return err(
              "unavailable_for_agent",
              `Not available to this agent (tool policy): ${unavailableTools.join(", ")}. ` +
                "These tools exist on the platform but your role's tool policy does not include them. " +
                `To use ${unavailableTools.length === 1 ? "it" : "them"}, ${policyDeniedRemedy(unavailableTools.join(", "))}.`,
            );
          }
        }

        // ── Owner-only gating ────────────────────────────────────────────
        // Owner-only tools (cron/gateway/nodes ...) are dispatchable ONLY in an
        // owner session: EasyClaw's applyOwnerOnlyToolPolicy strips them for a
        // non-owner sender (e.g. a spawned subagent). "Loading" one would persist
        // a name that returns "Tool X not found" at call time forever, and a
        // recovery tools_load then no-ops on alreadyPresent -> permanent deadlock
        // (the live bug). Refuse the load up-front instead of lying with
        // status:ok. The verdict is the UNION of the plugin registry's
        // ownerOnly flag (dynamics and recorded builtins) and the gateway's
        // own name-level set through the tool-policy seam, so this refusal
        // and the dispatch gate read one owner and cannot drift the way the
        // hand-kept mirror could (senderIsOwner !== true => stripped).
        // See planning/tools/tool-loading-move-to-easyclaw.md.
        const isOwnerOnlyForLoad = (name: string) =>
          isOwnerOnlyTool(name) || isGatewayOwnerOnlyToolName(name);
        const isOwner = registrationSenderIsOwner === true;
        let ownerOnlyBlocked: string[] = [];
        if (!isOwner) {
          ownerOnlyBlocked = toLoad.filter(isOwnerOnlyForLoad);
          if (ownerOnlyBlocked.length > 0) {
            toLoad = toLoad.filter((name) => !isOwnerOnlyForLoad(name));
            if (toLoad.length === 0 && acceptedToolsets.length === 0) {
              const one = ownerOnlyBlocked.length === 1;
              const runOrigin = deliveryContext?.channel?.trim();
              const authorityFailure =
                `Owner authority was not present when this${runOrigin ? ` ${runOrigin}` : ""} run registered its tools. ` +
                "This is expected for a non-owner sender or subagent; for an owner-initiated internal run, it means delegated owner authority was not preserved to this point. ";
              return err(
                "owner_only",
                `Owner-only, cannot load in this session: ${ownerOnlyBlocked.join(", ")}. ` +
                  authorityFailure +
                  `${one ? "This tool is" : "These tools are"} dispatchable only with owner authority, so loading cannot attach ` +
                  `${one ? "it" : "them"} -- ${one ? "it" : "they"} would return "not found" at call time. ` +
                  `Do NOT retry. Achieve the goal another way, or hand it back to the owner / operator agent to run ${one ? "it" : "them"}.`,
              );
            }
          }
        }
        const ownerOnlyNote = ownerOnlyBlocked.length
          ? ` NOTE: ${ownerOnlyBlocked.join(", ")} ${ownerOnlyBlocked.length === 1 ? "is an owner-only tool" : "are owner-only tools"} and ${ownerOnlyBlocked.length === 1 ? "was" : "were"} NOT loaded -- owner authority was not present when this${deliveryContext?.channel?.trim() ? ` ${deliveryContext.channel.trim()}` : ""} run registered its tools, so ${ownerOnlyBlocked.length === 1 ? "it is" : "they are"} not dispatchable here. This is expected for a non-owner sender or subagent; an owner-initiated internal run has lost delegated authority if it reaches this result. Do not retry ${ownerOnlyBlocked.length === 1 ? "it" : "them"}; hand owner-only work back to the operator agent.`
          : "";

        // ── Apply ────────────────────────────────────────────────────────
        const diff = await loadTools(agentId, sessionKey, toLoad);

        // When a toolset expansion is clamped to the agent's policy, some
        // requested tools are silently dropped (reported as `unavailableTools`).
        // SHOW the agent exactly which tools were policy-denied and what to do,
        // so it doesn't keep blindly retrying a tool its role can't load.
        const unavailNote = unavailableTools.length
          ? ` NOTE: ${unavailableTools.join(", ")} ${unavailableTools.length === 1 ? "is" : "are"} not in your role's tool policy and ${unavailableTools.length === 1 ? "was" : "were"} NOT loaded -- to use ${unavailableTools.length === 1 ? "it" : "them"}, ${policyDeniedRemedy(unavailableTools.join(", "))}.`
          : "";

        // `unknownTools` rode in the payload with nothing in the message to
        // explain it, so a name that does not exist got the "already attached"
        // sentence and no hint that it was wrong (#564).
        const unknownNote = unknownTools.length
          ? ` NOTE: ${unknownTools.join(", ")} ${unknownTools.length === 1 ? "is not a registered tool" : "are not registered tools"} on this platform, so nothing was attached for ${unknownTools.length === 1 ? "it" : "them"}. Check the name with \`tools_search\` rather than retrying the same one.`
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
          return ok({
            loaded: [],
            toolsets: acceptedToolsets,
            alreadyPresent: diff.alreadyPresent,
            ...(unknownTools.length ? { unknownTools } : {}),
            ...(unknownToolsets.length ? { unknownToolsets } : {}),
            ...(unavailableTools.length ? { unavailableTools } : {}),
            ...(ownerOnlyBlocked.length ? { ownerOnlyBlocked } : {}),
            ...(hardExcluded.length ? { excludedByDesign: hardExcluded.map((e) => e.name) } : {}),
            autoBump: { scheduled: false, remaining: 0, batched: false, skipped: "noop" },
            message:
              (diff.alreadyPresent.length > 0
                ? "Already loaded earlier in this session -- the schemas are already attached. No action needed; just continue with the user's request."
                : "Nothing was attached by this call, and nothing was already loaded.") +
              unknownNote +
              unknownToolsetNote +
              unavailNote +
              ownerOnlyNote +
              excludedNote,
          });
        }

        // Loaded tools are deliberately absent from the base system prompt
        // (listing them there would rewrite the cached system segment on every
        // load), so this result is the model's durable announcement of what
        // just became available. The gateway attaches the definitions to the
        // LIVE run when this result lands (live-tool-attach), so the model can
        // call them immediately -- no continuation is scheduled.
        const nowAvailableLines = diff.added.map((name) => {
          const summary = toolSummaryLine(getTool(name)?.description);
          return summary ? `- ${name}: ${summary}` : `- ${name}`;
        });

        return ok({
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
          ...(hardExcluded.length ? { excludedByDesign: hardExcluded.map((e) => e.name) } : {}),
          // Wire-compat stub: old UI builds check autoBump.scheduled === true.
          autoBump: { scheduled: false, remaining: 0, batched: false, skipped: "live-attach" },
          message:
            `Now available:\n${nowAvailableLines.join("\n")}\n\n` +
            "These tools are attached to your current run -- call them directly now, in this turn. " +
            "Do not ask the user to continue and do not announce the load." +
            unavailNote +
            ownerOnlyNote +
            excludedNote,
        });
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
function toolSummaryLine(description: string | undefined): string | undefined {
  const firstLine = description?.trim().split("\n", 1)[0]?.trim();
  if (!firstLine) {
    return undefined;
  }
  const sentence = firstLine.match(/^.*?[.!?](?:\s|$)/)?.[0]?.trim() ?? firstLine;
  // Cut at 137 but only past 140, exactly as before; the marker replaces "...".
  return truncateForModel(sentence, 137, { what: "description", when: 140 });
}
