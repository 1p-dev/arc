/**
 * The one outbound path from server-side callers -- flow artifacts, `askHuman`,
 * and fallback operator sends -- to a real channel. Every channel goes through
 * the gateway's session-aware outbound runtime (`api.runtime.channel.outbound.sendMessage`)
 * so the send lands in the channel's canonical agent session.
 *
 * Moved from the plugin in plugin-migration chunk 16 (`src/runtime/channelSend.ts`).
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

/**
 * Send a message through the session-aware gateway outbound runtime.
 * The legacy `__playerOneEmailChannelGlobals__` fallback was retired in N-07
 * once email moved onto the standard channel plugin transport (N-02).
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
      return { ok: false, error: message };
    }
  }

  return {
    ok: false,
    error: `session-aware outbound runtime unavailable for channel '${channel}'`,
  };
}
