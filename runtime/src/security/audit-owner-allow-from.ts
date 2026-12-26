/**
 * The audit of `commands.ownerAllowFrom`, the list that names the operator on a messaging channel and so decides
 * which channel turns are inside (`auto-reply/owner-allow-from.ts`; T-inside-rule, item 21).
 */

import { configuredMessagingChannels, ownerEntryChannel } from "../auto-reply/owner-allow-from.js";
import { channelCanAnswerAsOperator } from "../channels/operator/inbound-authority.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SecurityAuditFinding } from "./audit.js";

/**
 * The findings for the owner list, given the messaging channels that are on. Whether an unprefixed entry names
 * anybody depends on the channels configured in `cfg` and `env` (`configuredMessagingChannels`), as at message time.
 */
export function collectOwnerAllowFromFindings(params: {
  cfg: PlayerOneConfig;
  enabledChannels: readonly string[];
  env?: NodeJS.ProcessEnv;
  channelOf?: (prefix: string) => string | null | undefined;
}): SecurityAuditFinding[] {
  if (params.enabledChannels.length === 0) {
    return [];
  }
  const raw = (params.cfg.commands?.ownerAllowFrom ?? []).map((entry) => String(entry ?? "").trim()).filter(Boolean);
  const findings: SecurityAuditFinding[] = [];
  if (raw.filter((entry) => entry !== "*").length === 0) {
    findings.push({
      checkId: "commands.ownerAllowFrom.missing",
      severity: "warn",
      title: "No owner is named for the messaging channels",
      detail:
        `Messaging channels are on (${params.enabledChannels.join(", ")}) but commands.ownerAllowFrom names nobody, so ` +
        "no channel message is the operator's: none may use owner-only tools, coding harnesses or the paired computer.",
      remediation: 'Add your own id for each channel, prefixed with it, e.g. "telegram:<your id>".',
    });
  }
  if (raw.includes("*")) {
    findings.push({
      checkId: "commands.ownerAllowFrom.wildcard",
      severity: "warn",
      title: 'commands.ownerAllowFrom contains "*"',
      detail: '"*" names nobody as the owner; it is ignored.',
      remediation: 'Remove "*" and name each owner id, prefixed with its channel.',
    });
  }
  const noOwnerChannels = new Set(
    raw
      .map((entry) => ownerEntryChannel(entry, params.channelOf)?.channel)
      .filter((channel): channel is string => channel !== undefined && !channelCanAnswerAsOperator(channel)),
  );
  if (noOwnerChannels.size > 0) {
    findings.push({
      checkId: "commands.ownerAllowFrom.channelHasNoOwner",
      severity: "warn",
      title: "commands.ownerAllowFrom names an owner on a channel that has none",
      detail:
        `Messages from ${[...noOwnerChannels].join(" and ")} are never the owner's, so the owner entries for it name ` +
        "nobody. The channel's own allow list still decides who may write there.",
      remediation: "Remove those entries, and use owner-only commands from the app or another channel.",
    });
  }
  const unprefixed = raw.filter((entry) => entry !== "*" && !ownerEntryChannel(entry, params.channelOf));
  if (unprefixed.length > 0 && configuredMessagingChannels(params.cfg, params.env ?? process.env).length !== 1) {
    findings.push({
      checkId: "commands.ownerAllowFrom.unprefixed",
      severity: "warn",
      title: "commands.ownerAllowFrom has entries with no channel prefix",
      detail:
        `${unprefixed.length} owner entr${unprefixed.length === 1 ? "y has" : "ies have"} no channel prefix while ` +
        "more than one messaging channel is configured, so they name nobody: the same id on another channel is " +
        "somebody else.",
      remediation: 'Prefix each entry with its channel, e.g. "telegram:<id>".',
    });
  }
  return findings;
}
