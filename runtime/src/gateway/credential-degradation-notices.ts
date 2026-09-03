import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  onCredentialDegradation,
  type CredentialDegradationEvent,
  type DegradedCredentialConsumer,
} from "../secrets/degradation-events.js";
import { appendBootSystemEntry, type appendSystemEntry } from "./system-entry.js";

const log = createSubsystemLogger("secrets");

// Turns credential degradation events (#442) into durable `connection-status`
// system entries on the main session, so the operator's own timeline shows the
// moment a configured channel or provider could not start, with the reason.
// The UI already renders that entry type as a "<Provider> connection failed"
// card; the agent sees the entry on replay. The operator notification (inbox
// plus external channels) is the plugin's job, subscribed to the same event.
//
// Lives runtime-side so secrets/ stays free of runtime imports; wired from
// server.impl.ts next to the resource-pressure notices.

function titleCase(segment: string): string {
  return segment
    .replace(/[-_]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

const CHANNEL_LABELS: Record<string, string> = {
  telegram: "Telegram",
  slack: "Slack",
  discord: "Discord",
  whatsapp: "WhatsApp",
  signal: "Signal",
  imessage: "iMessage",
  matrix: "Matrix",
  msteams: "Microsoft Teams",
  googlechat: "Google Chat",
  email: "Email",
  feishu: "Feishu",
  irc: "IRC",
  mattermost: "Mattermost",
  line: "LINE",
  zalo: "Zalo",
  nostr: "Nostr",
  twitch: "Twitch",
};

/**
 * A short human label for the consumer at a config path, used as the card's
 * provider name: `channels.telegram.accounts.main.botToken` becomes
 * "Telegram (main)", `channels.slack.botToken` becomes "Slack",
 * `gateway.auth.token` becomes "Runtime auth", `models.providers.openai.apiKey`
 * becomes "OpenAI" style provider names. Unknown shapes fall back to the path
 * minus its credential field, which is still readable.
 */
export function describeCredentialConsumer(path: string): string {
  const parts = path.split(".").filter(Boolean);
  if (parts.length === 0) {
    return "Credential";
  }
  if (parts[0] === "channels" && parts[1]) {
    const channel = CHANNEL_LABELS[parts[1]] ?? titleCase(parts[1]);
    if (parts[2] === "accounts" && parts[3]) {
      return `${channel} (${parts[3]})`;
    }
    return channel;
  }
  if (parts[0] === "models" && parts[1] === "providers" && parts[2]) {
    return `${titleCase(parts[2])} provider`;
  }
  if (parts[0] === "gateway" && parts[1] === "auth") {
    return "Gateway auth";
  }
  if (parts[0] === "plugins" && parts[1] === "entries" && parts[2]) {
    return `${titleCase(parts[2])} plugin`;
  }
  if (parts[0] === "skills" && parts[1] === "entries" && parts[2]) {
    return `${titleCase(parts[2])} skill`;
  }
  // Drop the trailing credential field when there is a parent to name.
  const head = parts.length > 1 ? parts.slice(0, -1) : parts;
  return head.map(titleCase).join(" ");
}

/** The secrets warning message begins with its own path; drop it, the notice names the path once. */
export function stripLeadingPath(message: string, path: string): string {
  const trimmed = message.trim();
  const prefix = `${path}:`;
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length).trim() : trimmed;
}

export function formatCredentialDegradationNotice(
  consumer: DegradedCredentialConsumer,
  reason: CredentialDegradationEvent["reason"],
): string {
  const when = reason === "startup" ? "at start-up" : "after a configuration reload";
  const label = describeCredentialConsumer(consumer.path);
  const detail = stripLeadingPath(consumer.message, consumer.path);
  return (
    `${label} is configured but could not start ${when}: its credential at ` +
    `${consumer.path} did not resolve (${detail}). ` +
    "It stays disabled until the credential is restored."
  );
}

/**
 * Subscribe credential degradation events to main-session transcript notices.
 * Returns the unsubscribe disposer (heartbeatUnsub pattern in server.impl.ts).
 */
export function installCredentialDegradationNotices(deps?: {
  append?: typeof appendBootSystemEntry;
  resolveSessionKey?: () => string;
}): () => void {
  const append = deps?.append ?? appendBootSystemEntry;
  const resolveSessionKey = deps?.resolveSessionKey ?? resolveMainSessionKeyFromConfig;
  // replayStartup: the startup activation fires before this installer runs,
  // so the retained startup event is delivered here on subscribe.
  return onCredentialDegradation(
    (event) => {
      for (const consumer of event.consumers) {
        try {
          void append({
            sessionKey: resolveSessionKey(),
            type: "connection-status",
            severity: "error",
            text: formatCredentialDegradationNotice(consumer, event.reason),
            rollupKey: `credential:${consumer.path}`,
            // Salted with the activation time: the main transcript outlives the
            // process, so a path-only key would dedupe a NEW incident against a
            // previous boot's card.
            idempotencyKey: `credential-degraded:${event.atMs}:${consumer.path}`,
            data: {
              source: "credentials",
              status: "failed",
              provider: describeCredentialConsumer(consumer.path),
              path: consumer.path,
              code: consumer.code,
              reason: event.reason,
            },
          })
            .then((result) => {
              if (!result.ok) {
                log.warn(`credential degradation notice not written: ${result.error ?? "unknown"}`);
              }
            })
            .catch((err: unknown) => {
              log.warn(`credential degradation notice not written: ${String(err)}`);
            });
        } catch (err) {
          // Fail open: a notice failure must never affect secrets activation.
          log.warn(`credential degradation notice failed: ${String(err)}`);
        }
      }
    },
    { replayStartup: true },
  );
}
