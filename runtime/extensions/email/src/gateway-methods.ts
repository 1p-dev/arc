// Gateway methods the email plugin owns.
//
// `channels.email.filters.test` is the operator's dry run. It lives here, on
// the email side, because the filter gate lives here: a copy of it in the
// runtime would be a second implementation to keep in step, and the first time
// the two disagreed the dry run would start lying about the live filter.

import type { EasyPluginApi } from "easy/plugin-sdk/core";
import { resolveAccount } from "./accounts.js";
import { dryRunFilters, type DryRunMessageInput } from "./inbound/dry-run.js";
import type { EmailChannelConfig } from "./types.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readEmailChannelConfig(cfg: unknown): EmailChannelConfig {
  const channels = isPlainObject(cfg) && isPlainObject(cfg.channels) ? cfg.channels : {};
  const email = isPlainObject(channels.email) ? channels.email : null;
  if (!email) {
    throw new Error("no email channel is configured");
  }
  return email as unknown as EmailChannelConfig;
}

export function registerEmailGatewayMethods(api: EasyPluginApi): void {
  api.registerGatewayMethod("channels.email.filters.test", async ({ params, respond }) => {
    try {
      const input = params ?? {};
      const cfg = await api.runtime.config.loadConfig();
      const channelConfig = readEmailChannelConfig(cfg);
      const accountId = optionalString(input.accountId) ?? channelConfig.defaultAccount ?? "default";
      const account = await resolveAccount(channelConfig, accountId);
      const messageInput = isPlainObject(input.message) ? input.message : input;
      const message: DryRunMessageInput = {
        from: requiredString(messageInput.from, "from"),
        fromName: optionalString(messageInput.fromName),
        to: optionalString(messageInput.to) ?? account.address,
        subject: typeof messageInput.subject === "string" ? messageInput.subject : "",
        body: typeof messageInput.body === "string" ? messageInput.body : "",
        headers: isPlainObject(messageInput.headers) ? (messageInput.headers as Record<string, string>) : undefined,
        attachments: Array.isArray(messageInput.attachments)
          ? (messageInput.attachments as DryRunMessageInput["attachments"])
          : undefined,
        spf: messageInput.spf as DryRunMessageInput["spf"],
        dkim: messageInput.dkim as DryRunMessageInput["dkim"],
        dmarc: messageInput.dmarc as DryRunMessageInput["dmarc"],
      };
      respond(true, dryRunFilters({ accountId, filters: account.filters, message }));
    } catch (err) {
      respond(false, {
        error: "email_filters_test_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
