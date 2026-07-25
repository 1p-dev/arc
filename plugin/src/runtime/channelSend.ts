import { existsSync, readFileSync } from "node:fs";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { getConfigPath } from "../openclaw-paths.js";

const LEGACY_CHANNEL_SEND_FN: Record<string, string> = {
  telegram: "sendMessageTelegram",
  slack: "sendMessageSlack",
  discord: "sendMessageDiscord",
  signal: "sendMessageSignal",
  whatsapp: "sendMessageWhatsApp",
  imessage: "sendMessageIMessage",
  line: "sendMessageLine",
};

type RuntimeChannelSendParams = {
  channel: string;
  to: string;
  text: string;
  accountId?: string;
  subject?: string;
  idempotencyKey: string;
  sessionKeyPrefix?: string;
};

type RuntimeChannelSendResult =
  | { ok: true; channel: string; to: string; accountId: string | null }
  | { ok: false; error: string };

type GatewayOutboundSender = (params: {
  channel: string;
  to: string;
  content: string;
  accountId?: string;
  subject?: string;
  idempotencyKey: string;
}) => Promise<unknown>;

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
    if (!existsSync(cfgPath)) return null;
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      channels?: { email?: { defaultAccount?: string; accounts?: Record<string, unknown> } };
    };
    const email = cfg.channels?.email;
    const accounts =
      email?.accounts && typeof email.accounts === "object" ? Object.keys(email.accounts) : [];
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
  if (!cleaned) return "Message from your assistant";
  const maxLength = 78;
  return cleaned.length > maxLength
    ? `${cleaned.slice(0, maxLength - 1).trimEnd()}…`
    : cleaned;
}

function getGatewayOutboundSender(api: OpenClawPluginApi): GatewayOutboundSender | null {
  const runtime = (api as unknown as {
    runtime?: { channel?: { outbound?: { sendMessage?: unknown } } };
  }).runtime;
  const sendMessage = runtime?.channel?.outbound?.sendMessage;
  return typeof sendMessage === "function" ? (sendMessage as GatewayOutboundSender) : null;
}

function getEmailChannelRuntimeFromGlobal(): {
  send: (accountId: string, msg: EmailSendInput) => Promise<unknown>;
} | null {
  const globalKey = "__openclawEmailChannelGlobals__";
  const globalRecord = globalThis as unknown as Record<
    string,
    { runtimeSingleton?: unknown } | undefined
  >;
  const runtime = globalRecord[globalKey]?.runtimeSingleton;
  if (!runtime || typeof runtime !== "object") return null;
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
      error:
        "email send requires accountId (none given and no single default email account is configured)",
    };
  }
  const runtime = getEmailChannelRuntimeFromGlobal();
  if (!runtime) {
    return {
      ok: false,
      error:
        "email channel runtime not initialised — is the email plugin loaded and an account configured?",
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
    return { ok: true, channel: "email", to: params.to, accountId: params.accountId };
  } catch (error) {
    return {
      ok: false,
      error: `email send threw: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Send through the gateway's registered channel adapter. The legacy paths keep
 * a rolling upgrade compatible with older gateways and older email bundles.
 */
export async function sendRuntimeChannelMessage(
  api: OpenClawPluginApi,
  params: RuntimeChannelSendParams,
): Promise<RuntimeChannelSendResult> {
  const channel = params.channel.trim().toLowerCase();
  const to = params.to.trim();
  const accountId =
    channel === "email"
      ? params.accountId?.trim() || resolveDefaultEmailAccountId()
      : params.accountId?.trim() || null;

  if (
    process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1" ||
    process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1"
  ) {
    return { ok: true, channel, to, accountId };
  }

  const gatewaySend = getGatewayOutboundSender(api);
  if (gatewaySend) {
    try {
      await gatewaySend({
        channel,
        to,
        content: params.text,
        accountId: accountId ?? undefined,
        subject:
          channel === "email"
            ? params.subject?.trim() || deriveEmailSubject(params.text)
            : params.subject,
        idempotencyKey: params.idempotencyKey,
      });
      return { ok: true, channel, to, accountId };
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

  const functionName = LEGACY_CHANNEL_SEND_FN[channel];
  if (!functionName) {
    return { ok: false, error: `channel '${channel}' has no supported send function` };
  }
  const channelRuntime = (api as unknown as {
    runtime?: { channel?: Record<string, Record<string, unknown>> };
  }).runtime?.channel?.[channel];
  if (!channelRuntime) {
    return { ok: false, error: `channel '${channel}' not available on this gateway build` };
  }
  const send = channelRuntime[functionName];
  if (typeof send !== "function") {
    return { ok: false, error: `'${functionName}' not exposed on api.runtime.channel.${channel}` };
  }
  try {
    await (send as (to: string, text: string, options: Record<string, unknown>) => Promise<unknown>)(
      to,
      params.text,
      { accountId: accountId ?? undefined, idempotencyKey: params.idempotencyKey },
    );
    return { ok: true, channel, to, accountId };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
