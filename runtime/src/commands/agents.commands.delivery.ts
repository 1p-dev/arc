import { listDeliveryBindings } from "../config/bindings.js";
import { isConfigWriteConflictError, readConfigFileSnapshotForWrite } from "../config/config.js";
import type { PlayerOneConfig } from "../config/config.js";
import { logConfigUpdated } from "../config/logging.js";
import { mutateConfigFile } from "../config/mutate.js";
import type { AgentBinding, AgentDeliveryBinding } from "../config/types.js";
import { forgetMainChatUnlinks, recordMainChatUnlinks } from "../routing/main-chat-links.js";
import { planDeliveryRepin, unpinDelivery } from "../routing/main-chat-unlink.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { defaultRuntime } from "../runtime.js";
import { requireValidConfig } from "./agents.command-shared.js";

const PIN_DELIVERY_WRITER_LABEL = "cli/agents.pin-delivery";

async function requireValidConfigForDeliveryWrite(runtime: RuntimeEnv, json: boolean | undefined): Promise<boolean> {
  const { snapshot } = await readConfigFileSnapshotForWrite();
  if (!snapshot.valid) {
    failWith(runtime, json, "Config file is invalid; fix it before changing delivery bindings.");
    return false;
  }
  return true;
}

export type AgentsPinDeliveryOptions = {
  session?: string;
  channel?: string;
  to?: string;
  account?: string;
  thread?: string;
  json?: boolean;
};

export type AgentsUnpinDeliveryOptions = {
  session?: string;
  json?: boolean;
};

function normalizeSessionKey(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function describeDeliveryBinding(binding: AgentDeliveryBinding) {
  return {
    sessionKey: binding.sessionKey,
    channel: binding.destination.channel,
    to: binding.destination.to,
    ...(binding.destination.accountId ? { accountId: binding.destination.accountId } : {}),
    ...(binding.destination.threadId != null ? { threadId: binding.destination.threadId } : {}),
  };
}

function reportDeliveryConflict(runtime: RuntimeEnv, json?: boolean): void {
  const errorMessage = "Config changed while updating delivery bindings.";
  const retryHint = "Reload the config and retry.";
  if (json) {
    writeRuntimeJson(runtime, { ok: false, error: errorMessage, hints: [retryHint] });
  } else {
    runtime.error(errorMessage);
    runtime.error(retryHint);
  }
  runtime.exit(1);
}

function failWith(runtime: RuntimeEnv, json: boolean | undefined, message: string) {
  if (json) {
    writeRuntimeJson(runtime, { ok: false, error: message });
  } else {
    runtime.error(message);
  }
  runtime.exit(1);
}

export async function agentsPinDeliveryCommand(opts: AgentsPinDeliveryOptions, runtime: RuntimeEnv = defaultRuntime) {
  if (!(await requireValidConfigForDeliveryWrite(runtime, opts.json))) {
    return;
  }
  const sessionKey = normalizeSessionKey(opts.session);
  const channel = (opts.channel ?? "").trim().toLowerCase();
  const to = (opts.to ?? "").trim();
  if (!sessionKey || !channel || !to) {
    failWith(runtime, opts.json, "Provide --session <key>, --channel <id> and --to <recipient>.");
    return;
  }

  const accountId = opts.account?.trim() || undefined;
  const threadId = opts.thread?.trim() || undefined;
  const binding: AgentDeliveryBinding = {
    type: "delivery",
    sessionKey,
    destination: {
      channel,
      to,
      ...(accountId ? { accountId } : {}),
      ...(threadId ? { threadId } : {}),
    },
  };

  let replaced = false;
  let repin: ReturnType<typeof planDeliveryRepin> = { unlinks: [], relinks: [] };
  try {
    await mutateConfigFile(
      (config) => {
        const freshCfg = config as PlayerOneConfig;
        // One destination per session: a second binding for the same chat would make
        // the destination ambiguous, and resolution refuses to guess between them.
        const others = (freshCfg.bindings ?? []).filter(
          (existing: AgentBinding) =>
            existing.type !== "delivery" || normalizeSessionKey(existing.sessionKey) !== sessionKey,
        );
        replaced = (freshCfg.bindings ?? []).length !== others.length;
        // Pinning is explicit: on a main chat it links this sender again, and a binding it
        // replaces unlinks that one's sender (main-chat-links.ts).
        repin = planDeliveryRepin(freshCfg, binding);
        config.bindings = [...others, binding];
        return true;
      },
      { label: PIN_DELIVERY_WRITER_LABEL },
    );
  } catch (error) {
    if (isConfigWriteConflictError(error)) {
      reportDeliveryConflict(runtime, opts.json);
      return;
    }
    throw error;
  }
  try {
    forgetMainChatUnlinks(repin.relinks);
    recordMainChatUnlinks(repin.unlinks);
  } catch (error) {
    runtime.error(`Pinned, but the main chat's unlinks were not updated: ${String(error)}`);
  }
  if (opts.json) {
    writeRuntimeJson(runtime, {
      ok: true,
      action: replaced ? "replaced" : "added",
      binding: describeDeliveryBinding(binding),
    });
    return;
  }
  logConfigUpdated(runtime);
  runtime.log(
    `${replaced ? "Replaced" : "Pinned"} delivery for ${sessionKey} -> ${channel}:${to}${
      accountId ? ` (account ${accountId})` : ""
    }`,
  );
}

/**
 * The explicit unlink. On an agent's main chat it records the sender as unlinked, so
 * the legacy continuity that heals a binding dropped by a plain config write leaves
 * them in their own chat (main-chat-links.ts). With no binding it unlinks the sender
 * the main chat's last channel record names. The runtime clears that record on the
 * reload this write causes, or at its next boot.
 */
export async function agentsUnpinDeliveryCommand(
  opts: AgentsUnpinDeliveryOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const sessionKey = normalizeSessionKey(opts.session);
  if (!sessionKey) {
    failWith(runtime, opts.json, "Provide --session <key>.");
    return;
  }
  const outcome = await unpinDelivery({ sessionKey });
  if (outcome.status === "invalid-config") {
    failWith(runtime, opts.json, "Config file is invalid; fix it before changing delivery bindings.");
    return;
  }
  if (outcome.status === "conflict") {
    const errorMessage = "Config changed while updating delivery bindings.";
    const retryHint = "Reload the config and retry.";
    if (opts.json) {
      writeRuntimeJson(runtime, { ok: false, error: errorMessage, hints: [retryHint] });
    } else {
      runtime.error(errorMessage);
      runtime.error(retryHint);
    }
    runtime.exit(1);
    return;
  }
  if (outcome.status === "none") {
    if (opts.json) {
      writeRuntimeJson(runtime, { ok: true, action: "none", sessionKey });
    } else {
      runtime.log(`No delivery binding for ${sessionKey}.`);
    }
    return;
  }
  const unlinked = outcome.unlinked.map(({ channel, accountId, peerId }) => ({ channel, accountId, to: peerId }));
  if (opts.json) {
    writeRuntimeJson(runtime, {
      ok: true,
      action: outcome.removed.length > 0 ? "removed" : "unlinked",
      sessionKey,
      unlinked,
    });
    return;
  }
  if (outcome.removed.length > 0) {
    logConfigUpdated(runtime);
    runtime.log(`Removed delivery binding for ${sessionKey}.`);
  }
  for (const link of unlinked) {
    runtime.log(`Unlinked ${link.channel}:${link.to} from ${sessionKey}; their next message starts their own chat.`);
  }
}

export async function agentsListDeliveryCommand(opts: { json?: boolean }, runtime: RuntimeEnv = defaultRuntime) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }
  const bindings = listDeliveryBindings(cfg).map(describeDeliveryBinding);
  if (opts.json) {
    writeRuntimeJson(runtime, { ok: true, bindings });
    return;
  }
  if (bindings.length === 0) {
    runtime.log("No delivery bindings configured.");
    return;
  }
  for (const binding of bindings) {
    runtime.log(
      `${binding.sessionKey} -> ${binding.channel}:${binding.to}${
        binding.accountId ? ` (account ${binding.accountId})` : ""
      }`,
    );
  }
}
