// ask_human + notify_human verbs.
//
// `rt.ask_human` is the "stop the flow until a human gives me a typed
// answer" primitive. SURFACE.md § 3. The runtime:
//
//   1. Resolves the target via targetResolver (Pattern A only for now —
//      either an existing session, or a channel binding that points at
//      one).
//   2. Creates the pending_asks row with mediatorSessionKey bound; the
//      before_prompt_build hook will render it as PENDING_FLOW_ASKS for
//      the bound session.
//   3. Optionally sends a greeting on the resolved destination so the
//      operator knows there's a new ask waiting.
//   4. Returns { correlationId } immediately. The owning artifact
//      consumes ask.completed / ask.timeout / ask.failed via rt.await.
//
// `rt.notify_human` is one-way: it sends a message and returns. No
// pending_asks row, no correlationId.

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { randomUUID } from "node:crypto";
import { createAsk } from "./pendingAsks.js";
import { resolveAskTarget } from "./targetResolver.js";
import { sendRuntimeChannelMessage } from "../flowRuntimeGateway.js";
import { getRun } from "../flowRegistry.js";
import { DEFAULT_CONTACTS_WORKSPACE_ID } from "./contacts.js";
import type { AskHumanTarget } from "./types.js";

type GatewayHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

const DEFAULT_IDLE_MS = 5 * 60_000;
const DEFAULT_HARD_MS = 24 * 3600_000;

export function registerAskHumanVerbs(api: OpenClawPluginApi): void {
  api.registerGatewayMethod("flow.runtime.askHuman", wrap(async (params) => {
    return askHuman(api, params);
  }));

  api.registerGatewayMethod("flow.runtime.notifyHuman", wrap(async (params) => {
    return notifyHuman(api, params);
  }));
}

// ---------------------------------------------------------------------------
// ask_human
// ---------------------------------------------------------------------------

async function askHuman(
  api: OpenClawPluginApi,
  params: Record<string, unknown>,
): Promise<{ correlationId: string } | { error: string; message: string }> {
  const ownerRunId = requiredString(params.runId, "runId");
  const goal = requiredString(params.goal, "goal");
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

  // Carry urgency into metadata so the prompt renderer can sort/style.
  const askMetadata = {
    ...(metadata ?? {}),
    urgency,
  };

  const correlationId = idempotencyKey ?? `cor_${randomUUID().replace(/-/g, "")}`;

  const ask = createAsk({
    correlationId,
    kind: "human",
    ownerRunId,
    ownerStep,
    mediatorSessionKey: resolution.mediatorSessionKey,
    target: {
      original: target,
      resolved: resolution.resolved,
      pattern: resolution.pattern,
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
  // fires when we have a real channel + address (kind="channel"). For
  // kind="session" we deliberately stay silent: the session is already
  // owned by an agent, and the PENDING_FLOW_ASKS block will appear on
  // its next turn naturally.
  if (greeting && resolution.resolved.channel !== "session") {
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

  // notify_human is one-shot, no pending ask row. We only support
  // channel-side delivery for now (the kind="session" case still goes
  // through channel_send — sessions are bound to channels, so we
  // require a concrete channel/address to deliver to). If the target
  // resolved to channel="session" (i.e. the caller passed a sessionKey
  // we can't translate into an outbound), surface that clearly.
  if (resolution.resolved.channel === "session") {
    return {
      error: "notify_session_target",
      message:
        "notify_human cannot push to a target.kind='session' target — sessionKey is opaque, " +
        "we need a (channel, address) tuple to send. Pass target.kind='channel' instead.",
    };
  }

  try {
    const send = await sendRuntimeChannelMessage(api, {
      channel: resolution.resolved.channel,
      to: resolution.resolved.address,
      text: message,
      accountId: resolution.resolved.accountId,
      idempotencyKey: typeof params.idempotencyKey === "string" && params.idempotencyKey
        ? params.idempotencyKey
        : `notify_${randomUUID().replace(/-/g, "")}`,
    });
    if (!send.ok) {
      return { delivered: [{ channel: resolution.resolved.channel, ok: false, error: send.error }] };
    }
    return { delivered: [{ channel: resolution.resolved.channel, ok: true }] };
  } catch (err) {
    return {
      delivered: [
        {
          channel: resolution.resolved.channel,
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
