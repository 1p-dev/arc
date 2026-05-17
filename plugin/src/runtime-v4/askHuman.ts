// ask_human + notify_human verbs.
//
// `rt.ask_human` is the "stop the flow until a human gives me a typed
// answer" primitive. SURFACE.md § 3. The runtime:
//
//   1. Resolves the target via targetResolver — either Pattern A
//      (sessionKey already exists, inject) or spawn_fresh (no live
//      session, mediator subagent must be spawned).
//   2. For spawn_fresh: calls spawnFreshMediator to mint a sessionKey
//      and spawn the mediator subagent (system `mediator` agent for
//      Pattern B, named agent for Pattern C).
//   3. Creates the pending_asks row with mediatorSessionKey bound; the
//      before_prompt_build hook renders it as PENDING_FLOW_ASKS for
//      that session (whether pre-existing or freshly spawned).
//   4. Optionally sends a greeting on the resolved destination (for
//      Pattern A on a real channel — spawn-fresh sends its own brief
//      via subagent.run, no extra greeting needed).
//   5. Returns { correlationId } immediately. The owning artifact
//      consumes ask.completed / ask.timeout / ask.failed via rt.await.
//
// `rt.notify_human` is one-way: it sends a message and returns. No
// pending_asks row, no correlationId.

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { randomUUID } from "node:crypto";
import { createAsk } from "./pendingAsks.js";
import { resolveAskTarget } from "./targetResolver.js";
import { spawnFreshMediator } from "./spawnFreshMediator.js";
import { sendRuntimeChannelMessage } from "../flowRuntimeGateway.js";
import { getRun } from "../flowRegistry.js";
import { DEFAULT_CONTACTS_WORKSPACE_ID } from "./contacts.js";
import { registerRuntimeMethod } from "./registerRuntimeMethod.js";
import type { AskHumanTarget } from "./types.js";
import {
  parseSkillNames,
  resolveSkillsForRun,
  buildSkillsPreamble,
} from "./skills-injection.js";

type GatewayHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

const DEFAULT_IDLE_MS = 5 * 60_000;
const DEFAULT_HARD_MS = 24 * 3600_000;

export function registerAskHumanVerbs(api: OpenClawPluginApi): void {
  registerRuntimeMethod(api, "flow.runtime.askHuman", async (params) => {
    return askHuman(api, params);
  });

  registerRuntimeMethod(api, "flow.runtime.notifyHuman", async (params) => {
    return notifyHuman(api, params);
  });
}

// ---------------------------------------------------------------------------
// ask_human
// ---------------------------------------------------------------------------

async function askHuman(
  api: OpenClawPluginApi,
  params: Record<string, unknown>,
): Promise<{ correlationId: string } | { error: string; message: string }> {
  const ownerRunId = requiredString(params.runId, "runId");
  const goalText = requiredString(params.goal, "goal");
  // skills: optional list of skill names. We resolve bodies and prepend
  // them under an instructional preamble so the mediator (or any agent
  // the ask binds to) reads them BEFORE the goal. Replaces the v3
  // skillPreamble shape. See engram/2026-05-18-skills-as-runtime-injection.md.
  const skillNames = parseSkillNames(params.skills);
  const schema = requireObject(params.schema, "schema");
  const target = requireTarget(params.target);
  const ownerStep = typeof params.ownerStep === "string" ? params.ownerStep : null;
  const idleTimeoutMs = numberOrDefault(params.idleTimeoutMs, DEFAULT_IDLE_MS);
  const hardTimeoutMs = numberOrDefault(params.hardTimeoutMs, DEFAULT_HARD_MS);
  const metadata = isPlainObject(params.metadata) ? params.metadata : null;
  const greeting = typeof params.greeting === "string" && params.greeting.trim()
    ? params.greeting.trim()
    : null;
  const idempotencyKey = typeof params.idempotencyKey === "string" && params.idempotencyKey
    ? params.idempotencyKey
    : undefined;
  const urgency = parseUrgency(params.urgency ?? (metadata as { urgency?: unknown } | null)?.urgency);

  // Sanity check: ask_human is always called from inside a run.
  const run = getRun(ownerRunId);
  if (!run) {
    return { error: "run_not_found", message: `Owner run ${ownerRunId} not found` };
  }

  // Resolve skill bodies + prepend to goal, so the mediator (and
  // Pattern A's bound session, via the PENDING_FLOW_ASKS prompt hook)
  // sees the skill guidance ahead of the task framing. The mediator
  // does NOT need to call skills_load -- the body is already in the
  // goal text it reads.
  const resolvedSkills = skillNames.length > 0
    ? await resolveSkillsForRun(run, skillNames)
    : [];
  const goal = resolvedSkills.length > 0
    ? `${buildSkillsPreamble(resolvedSkills)}${goalText}`
    : goalText;

  // Contacts directory is single-tenant in v1 (see
  // DEFAULT_CONTACTS_WORKSPACE_ID). The run's workspaceId carries the
  // flow's own scoping, not the contacts partition — until multi-
  // tenancy ships, we look up against the constant.
  const resolution = await resolveAskTarget(api, target, {
    workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
    urgency,
  });
  if (!resolution.ok) {
    return { error: resolution.code, message: resolution.message };
  }

  // The mediator override controls Pattern B vs C when we have to
  // spawn fresh. Default (`undefined` or "mediator") spawns the system
  // mediator agent (B); `{agent: "<id>"}` spawns the named agent (C).
  // Ignored when pattern==="A" — the bound session's owning agent is
  // the mediator regardless.
  const mediatorOverride = parseMediatorOverride(params.mediator);

  // Carry urgency into metadata so the prompt renderer can sort/style.
  const askMetadata = {
    ...(metadata ?? {}),
    urgency,
  };

  const correlationId = idempotencyKey ?? `cor_${randomUUID().replace(/-/g, "")}`;

  // Decide the mediator sessionKey BEFORE creating the pending_asks
  // row — for Pattern A it's already known; for spawn_fresh we mint
  // it here so the row goes in with the right binding.
  let mediatorSessionKey: string;
  let resolvedPattern: "A" | "B" | "C";
  let spawnedRunId: string | null = null;

  if (resolution.pattern === "A") {
    mediatorSessionKey = resolution.mediatorSessionKey;
    resolvedPattern = "A";
  } else {
    // spawn_fresh — Pattern B (default mediator) or C (named agent).
    try {
      const spawn = await spawnFreshMediator(api, {
        correlationId,
        ownerRunId,
        goal,
        schema,
        metadata: askMetadata,
        mediator: mediatorOverride,
      });
      mediatorSessionKey = spawn.mediatorSessionKey;
      resolvedPattern = spawn.pattern;
      spawnedRunId = spawn.runId;
      api.logger?.info?.(
        `[runtime-v4 ask_human] spawned Pattern ${spawn.pattern} mediator (agent=${spawn.agentId}, session=${spawn.mediatorSessionKey}, reason="${resolution.reason}")`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { error: "spawn_failed", message: `Failed to spawn fresh mediator: ${message}` };
    }
  }

  const ask = createAsk({
    correlationId,
    kind: "human",
    ownerRunId,
    ownerStep,
    mediatorSessionKey,
    target: {
      original: target,
      resolved: resolution.pattern === "A" ? resolution.resolved : resolution.resolved ?? null,
      pattern: resolvedPattern,
      ...(spawnedRunId ? { spawnedMediatorRunId: spawnedRunId } : {}),
    },
    goal,
    schema,
    idleTimeoutMs,
    hardTimeoutMs,
    metadata: askMetadata,
  });

  // Optional greeting — pings the destination channel so the operator
  // is alerted there's a new ask waiting, rather than relying on them
  // to spontaneously send something to trigger their next turn. Only
  // applies for Pattern A on a real channel (kind="channel"). For
  // kind="session" the bound agent will see PENDING_FLOW_ASKS on its
  // next turn naturally; for spawn_fresh the brief delivered through
  // subagent.run already wakes the spawned subagent, no extra ping.
  if (
    greeting
    && resolution.pattern === "A"
    && resolution.resolved.channel !== "session"
  ) {
    try {
      const send = await sendRuntimeChannelMessage(api, {
        channel: resolution.resolved.channel,
        to: resolution.resolved.address,
        text: greeting,
        accountId: resolution.resolved.accountId,
        idempotencyKey: `ask_greeting_${ask.correlationId}`,
      });
      if (!send.ok) {
        api.logger?.warn?.(
          `[runtime-v4 ask_human] greeting send failed for ${ask.correlationId}: ${send.error}`,
        );
      }
    } catch (err) {
      api.logger?.warn?.(
        `[runtime-v4 ask_human] greeting threw for ${ask.correlationId}: ${(err as Error).message}`,
      );
    }
  }

  return { correlationId: ask.correlationId };
}

function parseMediatorOverride(value: unknown): "mediator" | { agent: string } | undefined {
  if (value == null) return undefined;
  if (value === "mediator") return "mediator";
  if (isPlainObject(value)) {
    const agent = (value as { agent?: unknown }).agent;
    if (typeof agent === "string" && agent.trim()) return { agent: agent.trim() };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// notify_human
// ---------------------------------------------------------------------------

async function notifyHuman(
  api: OpenClawPluginApi,
  params: Record<string, unknown>,
): Promise<{
  delivered: { channel: string; ok: boolean; error?: string }[];
} | { error: string; message: string }> {
  const message = requiredString(params.message, "message");
  const target = requireTarget(params.target);
  const urgency = parseUrgency(params.urgency);

  // Single-tenant v1: use the shared contacts partition.
  // (params.workspaceId / params.runId are accepted by callers for
  // API forward-compatibility but are currently ignored — multi-tenant
  // routing lands later.)
  const resolution = await resolveAskTarget(api, target, {
    workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
    urgency,
  });
  if (!resolution.ok) {
    return { error: resolution.code, message: resolution.message };
  }

  // notify_human is one-shot, no pending ask row, no mediator spawn.
  // It needs a concrete (channel, address) to push to. The
  // pseudo-channel "session" marker (from kind="session" targets) is
  // not pushable; spawn_fresh resolutions without a destination are
  // also not pushable.
  const dest = resolution.pattern === "A" ? resolution.resolved : resolution.resolved;
  if (!dest || dest.channel === "session") {
    return {
      error: "notify_no_destination",
      message:
        "notify_human requires a concrete (channel, address) destination — kind='session' targets and " +
        "contacts with no eligible channel row cannot be notified. Pass target.kind='channel' or wire a " +
        "channel row on the contact.",
    };
  }

  try {
    const send = await sendRuntimeChannelMessage(api, {
      channel: dest.channel,
      to: dest.address,
      text: message,
      accountId: dest.accountId,
      idempotencyKey: typeof params.idempotencyKey === "string" && params.idempotencyKey
        ? params.idempotencyKey
        : `notify_${randomUUID().replace(/-/g, "")}`,
    });
    if (!send.ok) {
      return { delivered: [{ channel: dest.channel, ok: false, error: send.error }] };
    }
    return { delivered: [{ channel: dest.channel, ok: true }] };
  } catch (err) {
    return {
      delivered: [
        {
          channel: dest.channel,
          ok: false,
          error: (err as Error).message,
        },
      ],
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function wrap(handler: (params: Record<string, unknown>) => Promise<unknown>): GatewayHandler {
  return async ({ params, respond }) => {
    try {
      const payload = await handler((params ?? {}) as Record<string, unknown>);
      // Detect the {error,message} error shape our handlers return so
      // we can surface it as a respond(false, ...) call. Genuine results
      // go through respond(true, ...).
      if (isErrorEnvelope(payload)) {
        respond(false, payload);
        return;
      }
      respond(true, payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      respond(false, { error: "flow_runtime_error", message });
    }
  };
}

function isErrorEnvelope(value: unknown): value is { error: string; message: string } {
  return isPlainObject(value)
    && typeof (value as { error?: unknown }).error === "string"
    && typeof (value as { message?: unknown }).message === "string"
    && !("correlationId" in value);
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required (string)`);
  }
  return value.trim();
}

function requireObject(value: unknown, name: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error(`${name} is required (object)`);
  return value;
}

function requireTarget(value: unknown): AskHumanTarget {
  if (!isPlainObject(value)) {
    throw new Error("target is required (object with `kind`)");
  }
  const kind = (value as { kind?: unknown }).kind;
  if (typeof kind !== "string") throw new Error("target.kind is required");
  if (kind === "operator") return { kind: "operator" };
  if (kind === "contact") {
    const id = (value as { id?: unknown }).id;
    if (typeof id !== "string" || !id.trim()) throw new Error("target.id is required when kind='contact'");
    return { kind: "contact", id: id.trim() };
  }
  if (kind === "channel") {
    const channel = (value as { channel?: unknown }).channel;
    const to = (value as { to?: unknown }).to;
    const account = (value as { account?: unknown }).account;
    if (typeof channel !== "string" || !channel.trim()) throw new Error("target.channel is required when kind='channel'");
    if (typeof to !== "string" || !to.trim()) throw new Error("target.to is required when kind='channel'");
    return {
      kind: "channel",
      channel: channel.trim(),
      to: to.trim(),
      ...(typeof account === "string" && account.trim() ? { account: account.trim() } : {}),
    };
  }
  if (kind === "session") {
    const sessionKey = (value as { sessionKey?: unknown }).sessionKey;
    if (typeof sessionKey !== "string" || !sessionKey.trim()) {
      throw new Error("target.sessionKey is required when kind='session'");
    }
    return { kind: "session", sessionKey: sessionKey.trim() };
  }
  throw new Error(`unknown target.kind: ${kind}`);
}

function numberOrDefault(value: unknown, fallback: number): number {
  if (value == null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("timeout must be a finite number");
  }
  return value;
}

function parseUrgency(value: unknown): "critical" | "normal" | "fyi" {
  return value === "critical" || value === "fyi" ? value : "normal";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
