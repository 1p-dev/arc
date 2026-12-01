import { askOperator, cancelOperatorRequest } from "../../channels/operator/registry.js";
import type { OperatorRequestSource } from "../../channels/operator/registry.js";
// Credential degradation watcher (#442). The runtime announces consumers it
// had to disable because their credential did not resolve (a vault item that
// is unavailable, a channel or provider secret that does not resolve). Before
// this, the only trace was a runtime log line; the operator found out when
// their bots stopped answering (#441, 2026-08-19).
//
// This turns each announcement into one critical operator notification. The
// in-app row is inserted before any external channel is tried, and every
// external send is caught individually, so a Telegram account that is itself
// the broken consumer cannot block the web UI notification -- which is the
// operator's requirement for this alert.
//
// Fail-open: the SDK seam is imported dynamically and feature-detected, so a
// plugin deployed against an older runtime simply logs once and does nothing.
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import type { CredentialDegradationEvent } from "../../secrets/degradation-events.js";

const SOURCE: OperatorRequestSource = { kind: "agent", agentId: "system" };

export function formatCredentialDegradationAlert(event: CredentialDegradationEvent): string {
  const when = event.reason === "startup" ? "at start-up" : "after a configuration reload";
  const lines = event.consumers.map((consumer) => {
    // The secrets warning begins with its own path; name it once.
    const message = consumer.message.trim();
    const prefix = `${consumer.path}:`;
    const detail = message.startsWith(prefix) ? message.slice(prefix.length).trim() : message;
    return `- ${consumer.path}: ${detail}`;
  });
  const count = event.consumers.length;
  const lead =
    count === 1
      ? `A configured credential did not resolve ${when}, so its consumer is disabled and will not respond until it is restored.`
      : `${count} configured credentials did not resolve ${when}, so their consumers are disabled and will not respond until they are restored.`;
  return `🔑 ${lead}\n${lines.join("\n")}\nCheck the vault item or secret at each path, then reload the config or restart the gateway.`;
}

async function notifyOnly(question: string): Promise<void> {
  const result = await askOperator({
    question,
    source: SOURCE,
    urgency: "urgent",
    reason: "Configured credentials failed to resolve and their consumers were disabled.",
    expectReply: false,
  });
  await cancelOperatorRequest({ requestId: result.requestId, reason: "notify_only" });
}

export async function handleCredentialDegradation(
  api: PlayerOnePluginApi,
  event: CredentialDegradationEvent,
): Promise<void> {
  if (!event || !Array.isArray(event.consumers) || event.consumers.length === 0) {
    return;
  }
  try {
    await notifyOnly(formatCredentialDegradationAlert(event));
  } catch (err) {
    api.logger.warn(`credential degradation alert delivery failed: ${String(err)}`);
  }
}

export function startCredentialDegradationWatcher(api: PlayerOnePluginApi): void {
  const g = globalThis as Record<string, unknown>;
  if (g.__credentialDegradationWatcherStarted) {
    return;
  }
  g.__credentialDegradationWatcherStarted = true;
  void import("../../plugin-sdk/vault.js")
    .then((seam) => {
      const subscribe = (
        seam as {
          onCredentialDegradation?: (
            cb: (event: CredentialDegradationEvent) => void,
            opts?: { replayStartup?: boolean },
          ) => () => void;
        }
      ).onCredentialDegradation;
      if (typeof subscribe !== "function") {
        api.logger.warn("credential degradation seam unavailable (older gateway?): alerts disabled");
        return;
      }
      // replayStartup: plugins load after the startup secrets activation, so
      // the retained startup event is delivered here on subscribe.
      subscribe(
        (event) => {
          void handleCredentialDegradation(api, event);
        },
        { replayStartup: true },
      );
    })
    .catch((err: unknown) => {
      g.__credentialDegradationWatcherStarted = false;
      api.logger.warn(`credential degradation seam unavailable (older gateway?): alerts disabled: ${String(err)}`);
    });
}
