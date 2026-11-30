/**
 * The one outbound path from server-side callers -- operator alerts, flow
 * artifacts, `askHuman` -- to a real channel. Conversational channels go
 * through the gateway's session-aware runtime so the send lands in the
 * channel's canonical agent session; email alone keeps its native runtime
 * because older email bundles are not registered chat-channel transports.
 *
 * Moved from the plugin in plugin-migration chunk 16 (`src/runtime/channelSend.ts`);
 * the bodies are the plugin's. It still takes the plugin api handle as its
 * first argument because the outbound sender it uses hangs off
 * `api.runtime.channel.outbound` -- changing that is a separate decision.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolvePlayerOneConfigPath } from "../canon/paths.js";
import type { InteractiveReply } from "../interactive/payload.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";

// `getConfigPath` is the name the `player-one-paths` seam gave the canon resolver;
// it is `() => resolvePlayerOneConfigPath()`, so the alias keeps the body unchanged.
const getConfigPath = (): string => resolvePlayerOneConfigPath();

type RuntimeChannelSendParams = {
  channel: string;
  to: string;
  text: string;
  /** Buttons for a channel that renders them; the caller decides whether it does. */
  interactive?: InteractiveReply;
  accountId?: string;
  subject?: string;
  idempotencyKey: string;
  sessionKeyPrefix?: string;
};

type RuntimeChannelSendResult =
  | {
      ok: true;
      channel: string;
      to: string;
      accountId: string | null;
      conversationId: string;
      messageId?: string;
      sessionKey?: string;
    }
  | { ok: false; error: string };

type GatewayOutboundSender = (params: {
  channel: string;
  to: string;
  content: string;
  interactive?: InteractiveReply;
  accountId?: string;
  subject?: string;
  idempotencyKey: string;
}) => Promise<unknown>;

function readStringField(value: unknown, field: string): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const candidate = (value as Record<string, unknown>)[field];
  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim();
  }
  if (typeof candidate === "number" && Number.isFinite(candidate)) {
    return String(candidate);
  }
  return undefined;
}

function extractSendMetadata(value: unknown): {
  messageId?: string;
  accountId?: string;
  sessionKey?: string;
} {
  const nested = value && typeof value === "object" ? (value as Record<string, unknown>).result : undefined;
  return {
    messageId: readStringField(value, "messageId") ?? readStringField(nested, "messageId"),
    accountId: readStringField(value, "accountId"),
    sessionKey: readStringField(value, "sessionKey"),
  };
}

type EmailSendInput = {
  sessionKey: string;
  to: Array<{ address: string; name?: string }>;
  subject: string;
  body: string;
};

/** Resolve the configured default email account without importing the email extension. */
export function resolveDefaultEmailAccountId(): string | null {
  try {
    const cfgPath = getConfigPath();
    if (!existsSync(cfgPath)) {
      return null;
    }
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      channels?: { email?: { defaultAccount?: string; accounts?: Record<string, unknown> } };
    };
    const email = cfg.channels?.email;
    const accounts = email?.accounts && typeof email.accounts === "object" ? Object.keys(email.accounts) : [];
    if (email?.defaultAccount && accounts.includes(email.defaultAccount)) {
      return email.defaultAccount;
    }
    return accounts.length === 1 ? accounts[0] : null;
  } catch {
    return null;
  }
}

/** Derive a short, readable subject when the caller supplies only a body. */
export function deriveEmailSubject(body: string): string {
  const firstLine = (body ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const cleaned = (firstLine ?? "")
    .replace(/^[#>\-*+\s]+/, "")
    .replace(/^\d+[.)]\s+/, "")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return "Message from your assistant";
  }
  const maxLength = 78;
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1).trimEnd()}…` : cleaned;
}

function getGatewayOutboundSender(api: PlayerOnePluginApi): GatewayOutboundSender | null {
  const runtime = (
    api as unknown as {
      runtime?: { channel?: { outbound?: { sendMessage?: unknown } } };
    }
  ).runtime;
  const sendMessage = runtime?.channel?.outbound?.sendMessage;
  return typeof sendMessage === "function" ? (sendMessage as GatewayOutboundSender) : null;
}

function getEmailChannelRuntimeFromGlobal(): {
  send: (accountId: string, msg: EmailSendInput) => Promise<unknown>;
} | null {
  const globalKey = "__playerOneEmailChannelGlobals__";
  const globalRecord = globalThis as unknown as Record<string, { runtimeSingleton?: unknown } | undefined>;
  const runtime = globalRecord[globalKey]?.runtimeSingleton;
  if (!runtime || typeof runtime !== "object") {
    return null;
  }
  return typeof (runtime as { send?: unknown }).send === "function"
    ? (runtime as { send: (accountId: string, msg: EmailSendInput) => Promise<unknown> })
    : null;
}

function isMissingEmailTransportError(message: string): boolean {
  return (
    /Outbound not configured for channel:\s*email/i.test(message) ||
    /Channel ["']email["'] is not loaded/i.test(message) ||
    /email channel runtime not initialised/i.test(message)
  );
}

async function sendViaLegacyEmailRuntime(params: {
  to: string;
  text: string;
  subject?: string;
  accountId: string | null;
  idempotencyKey: string;
  sessionKeyPrefix: string;
}): Promise<RuntimeChannelSendResult> {
  if (!params.accountId) {
    return {
      ok: false,
      error: "email send requires accountId (none given and no single default email account is configured)",
    };
  }
  const runtime = getEmailChannelRuntimeFromGlobal();
  if (!runtime) {
    return {
      ok: false,
      error: "email channel runtime not initialised — is the email plugin loaded and an account configured?",
    };
  }
  try {
    const outcome = await runtime.send(params.accountId, {
      sessionKey: `${params.sessionKeyPrefix}:${params.idempotencyKey}`,
      to: [{ address: params.to }],
      subject: params.subject?.trim() || deriveEmailSubject(params.text),
      body: params.text,
    });
    if (outcome && typeof outcome === "object" && (outcome as { ok?: unknown }).ok === false) {
      return {
        ok: false,
        error: `email send failed: ${(outcome as { error?: string }).error ?? "unknown"}`,
      };
    }
    const metadata = extractSendMetadata(outcome);
    return {
      ok: true,
      channel: "email",
      to: params.to,
      accountId: params.accountId,
      conversationId: params.to,
      ...(metadata.messageId ? { messageId: metadata.messageId } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      error: `email send threw: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Send conversational channels through the session-aware gateway runtime.
 * Email alone retains its native runtime because older email bundles are not
 * registered as ordinary chat-channel transports.
 */
export async function sendRuntimeChannelMessage(
  api: PlayerOnePluginApi,
  params: RuntimeChannelSendParams,
): Promise<RuntimeChannelSendResult> {
  const channel = params.channel.trim().toLowerCase();
  const to = params.to.trim();
  const accountId =
    channel === "email" ? params.accountId?.trim() || resolveDefaultEmailAccountId() : params.accountId?.trim() || null;

  if (process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1" || process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1") {
    return { ok: true, channel, to, accountId, conversationId: to };
  }

  const gatewaySend = getGatewayOutboundSender(api);
  if (gatewaySend) {
    try {
      const outcome = await gatewaySend({
        channel,
        to,
        content: params.text,
        ...(params.interactive ? { interactive: params.interactive } : {}),
        accountId: accountId ?? undefined,
        subject: channel === "email" ? params.subject?.trim() || deriveEmailSubject(params.text) : params.subject,
        idempotencyKey: params.idempotencyKey,
      });
      const metadata = extractSendMetadata(outcome);
      return {
        ok: true,
        channel,
        to,
        accountId: metadata.accountId ?? accountId,
        conversationId: to,
        messageId: metadata.messageId,
        sessionKey: metadata.sessionKey,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (channel !== "email" || !isMissingEmailTransportError(message)) {
        return { ok: false, error: message };
      }
    }
  }

  if (channel === "email") {
    return sendViaLegacyEmailRuntime({
      to,
      text: params.text,
      subject: params.subject,
      accountId,
      idempotencyKey: params.idempotencyKey,
      sessionKeyPrefix: params.sessionKeyPrefix ?? "flow",
    });
  }

  return {
    ok: false,
    error: `session-aware outbound runtime unavailable for channel '${channel}'`,
  };
}
