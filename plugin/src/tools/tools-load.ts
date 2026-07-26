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
 * Loaded tools attach their full schema to the API tools field for the
 * NEXT turn (the current turn's tool list is locked at request time).
 * To keep the user from typing "continue", this tool **auto-bumps the
 * agent's own turn**: after loading, it schedules an internal continuation
 * message so the next turn fires automatically with the new schemas
 * attached. Hard cap of 50 auto-bumps per session so a misbehaving agent
 * can't loop on loading.
 *
 * Loads PERSIST for the rest of the session. Re-loading an already-loaded
 * tool is a no-op -- detected and skipped without consuming a bump.
 */

import { loadTools } from "../tools-visibility.js";
import { getTool, isOwnerOnlyTool } from "../tool-registry.js";
import { getToolset, listToolsets } from "../toolsets.js";
import { extractGatewayChannelFromSessionKey } from "../session-key-channel.js";
import { readAgentToolAllowlist, policyDeniedRemedy } from "../agent-tool-allowlist.js";
import type { PluginRuntime } from "openclaw/plugin-sdk";
import { randomUUID } from "node:crypto";
import {
  clearAutoBumpPending,
  clearAutoContinuationPending,
  markAutoBumpPending,
  markAutoContinuationPending,
} from "./auto-bump-pending.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

// ---------------------------------------------------------------------------
// Auto-bump (per-session continuation)
// ---------------------------------------------------------------------------

/**
 * Hard cap on how many times tools_load can self-bump (auto-continue) within one
 * session. This is a LOOP BACKSTOP, not a routine budget: re-loading an
 * already-loaded tool no-ops and never bumps (see the diff.added===0 path), so
 * the count only grows on turns that load genuinely NEW tools. A long, legitimate
 * multi-phase task can do that many times, so the ceiling is set high (50) -- it
 * should only ever trip on a pathological load-without-progress loop, where the
 * inline STOP / circuit breaker are the real guards anyway. (Was 5, which tripped
 * on ordinary progressive disclosure and stranded the agent.) Once exhausted,
 * tools_load still loads; it just stops auto-continuing.
 */
const MAX_AUTO_BUMPS_PER_SESSION = 50;
const TOOLS_LOAD_YIELD_SETTLE_TIMEOUT_MS = 250;

interface BumpStore {
  counts: Map<string, number>;
}

// Keep the same global key as tools_promote used so an in-flight session
// upgraded mid-conversation does not get a fresh budget.
const bumpStore: BumpStore = ((globalThis as any).__toolPromoteBumps ??= { counts: new Map() });

function incrementBump(sessionKey: string): number {
  const next = (bumpStore.counts.get(sessionKey) ?? 0) + 1;
  bumpStore.counts.set(sessionKey, next);
  return next;
}

function bumpsRemaining(sessionKey: string): number {
  return Math.max(0, MAX_AUTO_BUMPS_PER_SESSION - (bumpStore.counts.get(sessionKey) ?? 0));
}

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

/**
 * Marker prefix on the synthetic continuation message. The UI detects this
 * prefix and renders a "Tools Loaded" card instead of the raw text. The
 * payload that follows is JSON so the card can render which tools/toolsets
 * loaded. The agent also recognises this prefix (per its system prompt) and
 * treats the message as its own auto-continuation, NOT a user instruction.
 */
const CONTINUATION_MARKER = "[[oc:tools-loaded]]";

interface PendingLoad {
  toolsets: string[];
  tools: string[];
}

interface PendingFlush {
  loads: PendingLoad[];
  flushScheduled: boolean;
}

const pendingFlushes: Map<string, PendingFlush> =
  ((globalThis as any).__toolLoadFlushes ??= new Map());

function triggerToolsLoadYield(sessionKey: string, payload: ContinuationPayload): string | undefined {
  try {
    const registry = (globalThis as Record<string, unknown>).__g1_sessionYieldTriggers as
      | Map<
          string,
          (
            message?: string,
            options?: { settleTimeoutMs?: number; source?: string },
          ) => { resumeTask?: string } | void
        >
      | undefined;
    const trigger = registry?.get(sessionKey);
    if (typeof trigger !== "function") {
      return undefined;
    }
    const loaded = payload.tools.length ? payload.tools.join(", ") : payload.toolsets.join(", ");
    const result = trigger(`Loaded ${loaded || "tools"} — continuing with the new tools attached.`, {
      settleTimeoutMs: TOOLS_LOAD_YIELD_SETTLE_TIMEOUT_MS,
      source: "tools_load",
    });
    const resumeTask = result?.resumeTask?.trim();
    return resumeTask || undefined;
  } catch {
    /* best-effort; falls back to the NO_REPLY continuation path */
    return undefined;
  }
}

/**
 * Aggregates loads made within the same tick into a SINGLE auto-bump.
 * With array params one call usually carries everything, but we keep the
 * batching as defence in depth (parallel tool_use blocks, multiple async
 * tool runs in the same poll phase, etc.).
 */
function scheduleAutoBump(
  sessionKey: string,
  deliver: SessionDeliverFn,
  load: PendingLoad,
  deliveryContext?: SessionDeliveryContext,
): { scheduled: boolean; remaining: number; batched: boolean } {
  let pending = pendingFlushes.get(sessionKey);
  if (!pending) {
    pending = { loads: [], flushScheduled: false };
    pendingFlushes.set(sessionKey, pending);
  }
  pending.loads.push(load);

  const remainingBefore = bumpsRemaining(sessionKey);
  if (pending.flushScheduled) {
    return { scheduled: true, remaining: Math.max(0, remainingBefore - 1), batched: true };
  }
  if (remainingBefore <= 0) {
    return { scheduled: false, remaining: 0, batched: false };
  }

  pending.flushScheduled = true;
  // Mark the session BEFORE the current turn's run-end is processed by the
  // registry. The G1 patch in EasyClaw checks this marker (consume-on-read)
  // and suppresses the false "task completion" announce that would otherwise
  // fire to the parent for this auto-bump turn. The marker is NOT cleared
  // when deliver resolves: subagent.run just queues the new run and returns
  // a runId in microseconds, long before the LLM finishes its NO_REPLY turn
  // and the announce check runs. Clearing on deliver().then() raced ahead of
  // the announce check and wiped the marker before it could be read (live
  // hit: job a09f4b50). The announce check itself consumes the marker; TTL
  // catches the case where the follow-up never reaches EasyClaw.
  markAutoBumpPending(sessionKey);
  const continuationId = randomUUID();
  markAutoContinuationPending(sessionKey, "tools_load", continuationId);
  setImmediate(() => {
    const flush = pendingFlushes.get(sessionKey);
    pendingFlushes.delete(sessionKey);
    if (!flush || flush.loads.length === 0) {
      clearAutoBumpPending(sessionKey);
      clearAutoContinuationPending(sessionKey, continuationId);
      return;
    }
    incrementBump(sessionKey);
    const payload = buildContinuationPayload(sessionKey, flush.loads, continuationId);
    const resumeTask = triggerToolsLoadYield(sessionKey, payload);
    if (resumeTask) {
      payload.resumeTask = resumeTask;
    }
    const message = `${CONTINUATION_MARKER} ${JSON.stringify(payload)}`;
    const contextChannel = deliveryContext?.channel?.trim().toLowerCase();
    const channel = contextChannel
      ? contextChannel === "webchat"
        ? undefined
        : contextChannel
      : extractGatewayChannelFromSessionKey(sessionKey);
    // Prefer the trusted origin captured by the tool factory. This covers main
    // sessions such as `agent:main:main`, whose channel lives in delivery
    // context rather than in the key. Fall back to four-part channel keys for
    // older callers. Script-created and synthetic sessions still use
    // deliver:false, avoiding ambiguous channel selection on multi-channel
    // installations.
    deliver({
      sessionKey,
      message,
      deliver: !!channel,
      idempotencyKey: continuationId,
      inputProvenance: {
        kind: "internal_system",
        sourceSessionKey: sessionKey,
        sourceTool: "tools_load",
        continuationId,
      },
      ...(deliveryContext?.teamChat ? { teamChat: deliveryContext.teamChat } : {}),
      ...(channel ? { channel } : {}),
      ...(channel && deliveryContext?.accountId
        ? { accountId: deliveryContext.accountId }
        : {}),
      ...(channel && deliveryContext?.to ? { to: deliveryContext.to } : {}),
      ...(channel && deliveryContext?.threadId != null
        ? { threadId: deliveryContext.threadId }
        : {}),
    }).catch((error) => {
      // Deliver failed -- the follow-up run will never fire, so release the
      // mark immediately rather than letting it block real announces for the
      // full TTL window. Success path leaves the mark in place; the upcoming
      // announce check on the current run-end consumes it.
      console.warn(`[tools_load] auto-bump delivery failed for ${sessionKey}: ${(error as Error).message}`);
      clearAutoBumpPending(sessionKey);
      clearAutoContinuationPending(sessionKey, continuationId);
    });
  });

  return { scheduled: true, remaining: remainingBefore - 1, batched: false };
}

interface ContinuationPayload {
  continuationId: string;
  toolsets: string[];
  tools: string[];
  bumpsRemaining: number;
  /** Exact transient cron/Sentry task to resume when the original input was not durable. */
  resumeTask?: string;
}

function buildContinuationPayload(
  sessionKey: string,
  loads: PendingLoad[],
  continuationId: string,
): ContinuationPayload {
  const toolsetSet = new Set<string>();
  const toolSet = new Set<string>();
  for (const l of loads) {
    for (const s of l.toolsets) toolsetSet.add(s);
    for (const t of l.tools) toolSet.add(t);
  }
  return {
    continuationId,
    toolsets: Array.from(toolsetSet).sort(),
    tools: Array.from(toolSet).sort(),
    bumpsRemaining: bumpsRemaining(sessionKey),
  };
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
  deliverToSession?: SessionDeliverFn,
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
      "1. Load everything you need in ONE call: `tools_load({ toolsets: ['job-admin','workspace-use'], tools: ['site_admin'] })`. No sequential calls.\n" +
      "2. Loads persist for the session. Don't re-load tools already attached.\n" +
      "3. The new schemas attach on the NEXT turn (this turn's tool list is locked). Loading auto-continues for you: the runtime ends this turn and fires a continuation with the new tools attached -- you do NOT need to do anything. Do NOT `exec` to simulate the tool you just loaded; do NOT spawn placeholder subagents to \"yield\". (If your turn does not end on its own, reply with exactly `NO_REPLY` and nothing else to end it.)\n" +
      "4. A delivered `[[oc:tools-loaded]]` message is a runtime-accepted continuation. Resume the latest unfinished task with the new tools, even if another user turn arrived while it was queued. If its JSON has `resumeTask`, that is the exact transient cron/Sentry task to execute; do not fall back to an older user message. Never answer it with `NO_REPLY`.\n" +
      "5. Silent to the user: never write \"I've loaded X\" or \"please send Y again\".\n\n" +
      "RECOVERY: if a required named tool is absent from the live tool list, or a call returns \"Tool not found\", call `tools_load({ tools: ['<name>'] })` ONCE to classify and recover it. Loading auto-continues when the tool can attach. Don't `tools_search`, don't `exec` to diagnose, and don't `save_memory`. A result of `owner_only` or `unavailable_for_agent` is terminal for the current policy: do not retry or infer a registry, restart, or transport fault. For `owner_only`, achieve the goal another way or hand the work to the owner/operator agent. For `unavailable_for_agent`, only the operator agent may widen its policy when genuinely needed. Trust the result over this rule.",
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

        // ── Per-agent availability ───────────────────────────────────────
        // getTool()/getToolset() above check the GLOBAL registry; the agent's
        // dispatch registry is further clamped by its tool policy. Loading
        // (and advertising) a policy-denied tool produces "Tool X not found"
        // at call time with no way for the model to tell why -- filter here
        // and say so instead.
        const allowlist = await readAgentToolAllowlist(agentId);
        // canSelfGrant: the agent holds `site_admin`, i.e. it is the operator
        // (main) agent and can widen tool policy itself. Drives the remedy
        // wording below (single source of truth: policyDeniedRemedy).
        const canSelfGrant = allowlist?.has("site_admin") ?? false;
        let toLoad = Array.from(new Set([...acceptedTools, ...expandedFromToolsets]));
        let unavailableTools: string[] = [];
        if (allowlist) {
          unavailableTools = toLoad.filter((name) => !allowlist.has(name));
          toLoad = toLoad.filter((name) => allowlist.has(name));
          if (toLoad.length === 0 && unavailableTools.length > 0) {
            return err(
              "unavailable_for_agent",
              `Not available to this agent (tool policy): ${unavailableTools.join(", ")}. ` +
                "These tools exist on the platform but your role's tool policy does not include them. " +
                `To use ${unavailableTools.length === 1 ? "it" : "them"}, ${policyDeniedRemedy(unavailableTools.join(", "), canSelfGrant)}.`,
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
        // status:ok. Mirrors the dispatch gate exactly (senderIsOwner !== true =>
        // stripped). See planning/tool-loading-move-to-easyclaw.md.
        const isOwner = registrationSenderIsOwner === true;
        let ownerOnlyBlocked: string[] = [];
        if (!isOwner) {
          ownerOnlyBlocked = toLoad.filter((name) => isOwnerOnlyTool(name));
          if (ownerOnlyBlocked.length > 0) {
            toLoad = toLoad.filter((name) => !isOwnerOnlyTool(name));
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
          ? ` NOTE: ${unavailableTools.join(", ")} ${unavailableTools.length === 1 ? "is" : "are"} not in your role's tool policy and ${unavailableTools.length === 1 ? "was" : "were"} NOT loaded -- to use ${unavailableTools.length === 1 ? "it" : "them"}, ${policyDeniedRemedy(unavailableTools.join(", "), canSelfGrant)}.`
          : "";

        // No-op: nothing new. Skip the auto-bump so we don't burn a bump
        // and don't render a duplicate "Tools Loaded" card.
        if (diff.added.length === 0) {
          return ok({
            loaded: [],
            toolsets: acceptedToolsets,
            alreadyPresent: diff.alreadyPresent,
            ...(unknownTools.length ? { unknownTools } : {}),
            ...(unknownToolsets.length ? { unknownToolsets } : {}),
            ...(unavailableTools.length ? { unavailableTools } : {}),
            ...(ownerOnlyBlocked.length ? { ownerOnlyBlocked } : {}),
            autoBump: { scheduled: false, remaining: bumpsRemaining(sessionKey), batched: false, skipped: "noop" },
            message:
              "Already loaded earlier in this session -- the schemas are already attached. No action needed; just continue with the user's request." +
              unavailNote +
              ownerOnlyNote,
          });
        }

        const bump = deliverToSession
          ? scheduleAutoBump(
              sessionKey,
              deliverToSession,
              {
                toolsets: acceptedToolsets,
                tools: diff.added,
              },
              deliveryContext,
            )
          : { scheduled: false, remaining: bumpsRemaining(sessionKey), batched: false };

        // Loaded tools are deliberately absent from the base system prompt
        // (listing them there would rewrite the cached system segment on every
        // load), so this result is the model's durable announcement of what
        // just became available.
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
          autoBump: bump,
          message:
            `Now available:\n${nowAvailableLines.join("\n")}\n\n` +
            bumpMessage(bump) +
            unavailNote +
            ownerOnlyNote,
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
  return sentence.length > 140 ? `${sentence.slice(0, 137)}...` : sentence;
}

function bumpMessage(bump: { scheduled: boolean; remaining: number; batched: boolean }): string {
  if (bump.scheduled) {
    const batchedNote = bump.batched
      ? "Batched into the existing continuation for this turn -- multiple parallel loads share one. "
      : "";
    return (
      `Loaded silently. ${batchedNote}Continuing automatically with the new tools attached (${bump.remaining} continuation${bump.remaining === 1 ? "" : "s"} remaining) -- no action needed from you. ` +
      `Do NOT \`exec\` to simulate the tool you just loaded; do not start another agent chat or call another tool to "yield"; do not tell the user to send "continue". ` +
      `(If your turn does not end on its own, reply with exactly \`NO_REPLY\` and nothing else.)`
    );
  }
  return (
    `Loaded -- but auto-continue is exhausted: tools_load has self-continued ${MAX_AUTO_BUMPS_PER_SESSION} times this session, far beyond normal. That almost always means you are stuck loading tools without using them. ` +
    `The tool you just loaded IS attached and usable. STOP calling tools_load: do the work with the tools you now have, and if you are genuinely blocked, stop and tell the user exactly what is blocking you (do not silently keep looping).`
  );
}
