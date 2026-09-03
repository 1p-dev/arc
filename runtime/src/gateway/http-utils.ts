import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  AGENT_HEADER,
  AGENT_ID_HEADER,
  MESSAGE_CHANNEL_HEADER,
  SESSION_KEY_HEADER,
  readWireHeader,
} from "../canon/wire-headers.js";
import { buildAgentMainSessionKey, normalizeAgentId } from "../routing/session-key.js";
import { normalizeMessageChannel } from "../utils/message-channel.js";

/**
 * Agent an agent-less HTTP request falls back to. NEVER the main agent: a bare
 * completion (no `agent:<id>` / `easy:<id>` model and no agent-id
 * header) must not inherit main's system prompt, tools, and memory. The
 * passthrough agent runs the runtime's default model with none of that
 * overhead -- the correct home for, e.g., Fold's blank-model "defer to the
 * runtime" indexing calls. main is reached only when it is explicitly named.
 */
export const FALLBACK_AGENT_ID = "passthrough";

export function getHeader(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (typeof raw === "string") {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw[0];
  }
  return undefined;
}

export function getBearerToken(req: IncomingMessage): string | undefined {
  const raw = getHeader(req, "authorization")?.trim() ?? "";
  if (!raw.toLowerCase().startsWith("bearer ")) {
    return undefined;
  }
  const token = raw.slice(7).trim();
  return token || undefined;
}

/** A `canon/wire-headers` reader over an incoming request. */
export function wireHeaderReader(req: IncomingMessage): (name: string) => string | undefined {
  return (name) => getHeader(req, name);
}

export function resolveAgentIdFromHeader(req: IncomingMessage): string | undefined {
  // Both spellings of both names, from `canon/wire-headers`. The precedence is
  // the one this endpoint has always had and is deliberately by SPELLING, not
  // by name: the whole Easy family before the whole legacy family, so a caller
  // that has migrated is never overruled by a stale legacy header it forgot to
  // stop sending.
  const read = wireHeaderReader(req);
  const raw =
    read(AGENT_ID_HEADER.easy)?.trim() ||
    read(AGENT_HEADER.easy)?.trim() ||
    read(AGENT_ID_HEADER.legacy)?.trim() ||
    read(AGENT_HEADER.legacy)?.trim() ||
    "";
  if (!raw) {
    return undefined;
  }
  return normalizeAgentId(raw);
}

export function resolveAgentIdFromModel(model: string | undefined): string | undefined {
  const raw = model?.trim();
  if (!raw) {
    return undefined;
  }

  // Three spellings, one meaning. `easy:<id>` is what `GET /v1/models`
  // advertises; `openclaw:<id>` is accepted for good, because this string lives
  // in third-party client configuration that nobody is going to migrate, and
  // `agent:<id>` is the internal form. The slash variants come with the colon
  // ones deliberately -- see `resolveQualifiedModelOverride` below, which must
  // never see `easy/beta` and read it as provider "easy".
  const m =
    raw.match(/^(?:easy|openclaw)[:/](?<agentId>[a-z0-9][a-z0-9_-]{0,63})$/i) ??
    raw.match(/^agent:(?<agentId>[a-z0-9][a-z0-9_-]{0,63})$/i);
  const agentId = m?.groups?.agentId;
  if (!agentId) {
    return undefined;
  }
  return normalizeAgentId(agentId);
}

/**
 * The `provider/model` a caller asked for, when that is what they wrote.
 *
 * One derivation for both OpenAI-compatible surfaces. `/v1/chat/completions`
 * grew its own inline version and `/v1/responses` never had one, which is how
 * that surface came to accept a `model` field and drop it: a caller asking for
 * a real, served model got the default agent's model instead, with a 200 and no
 * signal (#562).
 *
 * An agent selector wins, and that is the whole reason this is a function rather
 * than a slash split at each call site. `resolveAgentIdFromModel` accepts
 * `easy:beta` AND `easy/beta` (and the `openclaw` spellings it has always
 * taken), so the slash form names an AGENT while looking exactly like a
 * qualified model to anything that only reads the shape. Splitting first would
 * route agent beta to a provider called "easy".
 *
 * A bare name with no slash is not an override either. `gpt-4` names no provider,
 * so it keeps falling through to the default agent as it always has, which is
 * what stops this change reaching callers who send an unqualified model.
 */
export function resolveQualifiedModelOverride(
  model: string | undefined,
): { provider: string; model: string } | undefined {
  const raw = model?.trim();
  if (!raw || resolveAgentIdFromModel(raw)) {
    return undefined;
  }
  const slash = raw.indexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  const provider = raw.slice(0, slash).trim();
  const qualified = raw.slice(slash + 1).trim();
  return provider && qualified ? { provider, model: qualified } : undefined;
}

export function resolveAgentIdForRequest(params: {
  req: IncomingMessage;
  model: string | undefined;
}): string {
  const fromHeader = resolveAgentIdFromHeader(params.req);
  if (fromHeader) {
    return fromHeader;
  }

  const fromModel = resolveAgentIdFromModel(params.model);
  return fromModel ?? FALLBACK_AGENT_ID;
}

export function resolveSessionKey(params: {
  req: IncomingMessage;
  agentId: string;
  user?: string | undefined;
  prefix: string;
}): string {
  const explicit = readWireHeader(wireHeaderReader(params.req), SESSION_KEY_HEADER);
  if (explicit) {
    return explicit;
  }

  const user = params.user?.trim();
  const mainKey = user ? `${params.prefix}-user:${user}` : `${params.prefix}:${randomUUID()}`;
  return buildAgentMainSessionKey({ agentId: params.agentId, mainKey });
}

export function resolveGatewayRequestContext(params: {
  req: IncomingMessage;
  model: string | undefined;
  user?: string | undefined;
  sessionPrefix: string;
  defaultMessageChannel: string;
  useMessageChannelHeader?: boolean;
}): { agentId: string; sessionKey: string; messageChannel: string } {
  const agentId = resolveAgentIdForRequest({ req: params.req, model: params.model });
  const sessionKey = resolveSessionKey({
    req: params.req,
    agentId,
    user: params.user,
    prefix: params.sessionPrefix,
  });

  const messageChannel = params.useMessageChannelHeader
    ? (normalizeMessageChannel(
        readWireHeader(wireHeaderReader(params.req), MESSAGE_CHANNEL_HEADER),
      ) ?? params.defaultMessageChannel)
    : params.defaultMessageChannel;

  return { agentId, sessionKey, messageChannel };
}
