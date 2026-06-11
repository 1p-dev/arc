// Stubs for the removed mac-only iMessage/BlueBubbles channel runtime.
// EasyClaw runs on Linux servers, so the bundled imessage/bluebubbles
// extensions were excised from the fork. The PluginRuntime and CLI send
// surfaces keep their shape (config typing, runtime wiring, send mapping),
// but any attempt to actually use the channel fails with a clear error.
import type { OpenClawConfig } from "../../config/config.js";
import type { BaseProbeResult } from "../plugins/types.core.js";

const IMESSAGE_REMOVED_MESSAGE =
  "iMessage support was removed from this build (mac-only channel; this gateway targets Linux)";

export type IMessageSendOpts = {
  cliPath?: string;
  dbPath?: string;
  service?: string;
  region?: string;
  accountId?: string;
  replyToId?: string;
  mediaUrl?: string;
  mediaLocalRoots?: readonly string[];
  maxBytes?: number;
  timeoutMs?: number;
  chatId?: number;
  config?: OpenClawConfig;
};

export type IMessageSendResult = {
  messageId: string;
};

export type IMessageProbe = BaseProbeResult & {
  fatal?: boolean;
};

export type IMessageProbeOptions = {
  cliPath?: string;
  dbPath?: string;
};

export type MonitorIMessageOpts = {
  abortSignal?: AbortSignal;
  cliPath?: string;
  dbPath?: string;
  accountId?: string;
  config?: OpenClawConfig;
  allowFrom?: Array<string | number>;
  groupAllowFrom?: Array<string | number>;
  includeAttachments?: boolean;
  mediaMaxMb?: number;
  requireMention?: boolean;
};

export async function sendMessageIMessage(
  to: string,
  text: string,
  opts: IMessageSendOpts = {},
): Promise<IMessageSendResult> {
  void to;
  void text;
  void opts;
  throw new Error(IMESSAGE_REMOVED_MESSAGE);
}

export async function probeIMessage(
  timeoutMs?: number,
  opts: IMessageProbeOptions = {},
): Promise<IMessageProbe> {
  void timeoutMs;
  void opts;
  return { ok: false, error: IMESSAGE_REMOVED_MESSAGE, fatal: true };
}

export async function monitorIMessageProvider(opts: MonitorIMessageOpts = {}): Promise<void> {
  void opts;
  throw new Error(IMESSAGE_REMOVED_MESSAGE);
}
