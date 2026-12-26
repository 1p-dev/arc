import { recordContactFailure, withContactReplies } from "../../auto-reply/reply/failure-reply.js";
import { getChannelPlugin, normalizeChannelId } from "../../channels/plugins/index.js";
import { createOutboundSendDeps, type CliDeps } from "../../cli/outbound-send-deps.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { isCronTargetOwner } from "../../cron/creator-owner.js";
import { resolveAgentDeliveryPlan, resolveAgentOutboundTarget } from "../../infra/outbound/agent-delivery.js";
import { resolveMessageChannelSelection } from "../../infra/outbound/channel-selection.js";
import { deliverOutboundPayloads } from "../../infra/outbound/deliver.js";
import { buildOutboundResultEnvelope } from "../../infra/outbound/envelope.js";
import {
  formatOutboundPayloadLog,
  type NormalizedOutboundPayload,
  normalizeOutboundPayloads,
  normalizeOutboundPayloadsForJson,
} from "../../infra/outbound/payloads.js";
import type { OutboundSessionContext } from "../../infra/outbound/session-context.js";
import { generateSecureUuid } from "../../infra/secure-random.js";
import type { RuntimeEnv } from "../../runtime.js";
import { buildRepinNoticePayload } from "../../sessions/repin-notice-delivery.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { didAgentRunAnswerSuccessfully } from "../pi-embedded-helpers.js";
import { readTurnUseContextOfRun } from "../turn-use-context-of-run.js";
import type { AgentCommandOpts } from "./types.js";

type RunResult = Awaited<ReturnType<(typeof import("../pi-embedded.js"))["runEmbeddedPiAgent"]>>;

/**
 * Whether somebody other than the owner gets the reply: a channel it is sent to or spoken in for an outside turn, or an
 * outside caller it is returned to. A caller that states no owner verdict is the local one (`AgentCommandOpts.senderIsOwner`).
 */
function replyReaderIsOutside(opts: AgentCommandOpts, sessionKey: string | undefined): boolean {
  const senderIsOwner = opts.senderIsOwner !== false;
  if (senderIsOwner && opts.deliver !== true && opts.replyIsSpoken !== true) {
    return false;
  }
  try {
    return readTurnUseContextOfRun({
      sessionKey,
      inputProvenance: opts.inputProvenance,
      inputSystemEntry: opts.inputSystemEntry,
      inputSystemEntries: opts.inputSystemEntries,
      trigger: "user",
      senderIsOwner,
      ownerAuthoritySource: opts.ownerAuthoritySource ?? (senderIsOwner ? "connection" : "none"),
      messageChannel: opts.runContext?.messageChannel ?? opts.messageChannel,
    }).outside;
  } catch {
    return true;
  }
}

export async function deliverAgentCommandResult(params: {
  cfg: PlayerOneConfig;
  deps: CliDeps;
  runtime: RuntimeEnv;
  opts: AgentCommandOpts;
  outboundSession: OutboundSessionContext | undefined;
  sessionEntry: SessionEntry | undefined;
  result: RunResult;
  payloads: RunResult["payloads"];
  /** With `sessionKey`, lets a repin notice be marked as shown once the reply carrying it was sent. */
  storePath?: string;
  sessionKey?: string;
}) {
  const { cfg, deps, runtime, opts, outboundSession, sessionEntry, result } = params;
  const effectiveSessionKey = outboundSession?.key ?? opts.sessionKey;
  // A repinned chat says so once, ahead of the owner's next reply (`sessions/repin-notice-delivery.ts`).
  const pendingNotice =
    params.payloads && params.payloads.length > 0 && opts.replyIsSpoken !== true
      ? buildRepinNoticePayload({
          entry: sessionEntry,
          storePath: params.storePath,
          sessionKey: params.sessionKey,
        })
      : undefined;
  let repinNoticeSent = false;
  const deliver = opts.deliver === true;
  const bestEffortDeliver = opts.bestEffortDeliver === true;
  const turnSourceChannel = opts.runContext?.messageChannel ?? opts.messageChannel;
  const turnSourceTo = opts.runContext?.currentChannelId ?? opts.to;
  const turnSourceAccountId = opts.runContext?.accountId ?? opts.accountId;
  const turnSourceThreadId = opts.runContext?.currentThreadTs ?? opts.threadId;
  const deliveryPlan = resolveAgentDeliveryPlan({
    cfg,
    sessionKey: effectiveSessionKey,
    sessionEntry,
    requestedChannel: opts.replyChannel ?? opts.channel,
    explicitTo: opts.replyTo ?? opts.to,
    explicitThreadId: opts.threadId,
    accountId: opts.replyAccountId ?? opts.accountId,
    wantsDelivery: deliver,
    turnSourceChannel,
    turnSourceTo,
    turnSourceAccountId,
    turnSourceThreadId,
  });
  let deliveryChannel = deliveryPlan.resolvedChannel;
  const explicitChannelHint = (opts.replyChannel ?? opts.channel)?.trim();
  if (deliver && isInternalMessageChannel(deliveryChannel) && !explicitChannelHint) {
    try {
      const selection = await resolveMessageChannelSelection({ cfg });
      deliveryChannel = selection.channel;
    } catch {
      // Keep the internal channel marker; error handling below reports the failure.
    }
  }
  const effectiveDeliveryPlan =
    deliveryChannel === deliveryPlan.resolvedChannel
      ? deliveryPlan
      : {
          ...deliveryPlan,
          resolvedChannel: deliveryChannel,
        };
  // Channel docking: delivery channels are resolved via plugin registry.
  const deliveryPlugin = !isInternalMessageChannel(deliveryChannel)
    ? getChannelPlugin(normalizeChannelId(deliveryChannel) ?? deliveryChannel)
    : undefined;

  const isDeliveryChannelKnown = isInternalMessageChannel(deliveryChannel) || Boolean(deliveryPlugin);

  const targetMode =
    opts.deliveryTargetMode ?? effectiveDeliveryPlan.deliveryTargetMode ?? (opts.to ? "explicit" : "implicit");
  const resolvedAccountId = effectiveDeliveryPlan.resolvedAccountId;
  const resolved =
    deliver && isDeliveryChannelKnown && deliveryChannel
      ? resolveAgentOutboundTarget({
          cfg,
          plan: effectiveDeliveryPlan,
          targetMode,
          validateExplicitTarget: true,
        })
      : {
          resolvedTarget: null,
          resolvedTo: effectiveDeliveryPlan.resolvedTo,
          targetMode,
        };
  const resolvedTarget = resolved.resolvedTarget;
  const deliveryTarget = resolved.resolvedTo;
  const resolvedThreadId = deliveryPlan.resolvedThreadId ?? opts.threadId;
  const resolvedReplyToId =
    deliveryChannel === "slack" && resolvedThreadId != null ? String(resolvedThreadId) : undefined;
  const resolvedThreadTarget = deliveryChannel === "slack" ? undefined : resolvedThreadId;

  const logDeliveryError = (err: unknown) => {
    const message = `Delivery failed (${deliveryChannel}${deliveryTarget ? ` to ${deliveryTarget}` : ""}): ${String(err)}`;
    runtime.error?.(message);
    if (!runtime.error) {
      runtime.log(message);
    }
  };

  if (deliver) {
    if (isInternalMessageChannel(deliveryChannel)) {
      const err = new Error(
        "delivery channel is required: pass --channel/--reply-channel or use a main session with a previous channel",
      );
      if (!bestEffortDeliver) {
        throw err;
      }
      logDeliveryError(err);
    } else if (!isDeliveryChannelKnown) {
      const err = new Error(`Unknown channel: ${deliveryChannel}`);
      if (!bestEffortDeliver) {
        throw err;
      }
      logDeliveryError(err);
    } else if (resolvedTarget && !resolvedTarget.ok) {
      if (!bestEffortDeliver) {
        throw resolvedTarget.error;
      }
      logDeliveryError(resolvedTarget.error);
    }
  }

  const reachesChannel = deliver || opts.replyIsSpoken === true;
  const saysError = reachesChannel && params.payloads?.some((payload) => payload.isError) === true;
  const targetIsOutside =
    deliver &&
    Boolean(deliveryChannel) &&
    !isInternalMessageChannel(deliveryChannel) &&
    (!deliveryTarget ||
      !isCronTargetOwner(cfg, {
        channel: deliveryChannel,
        to: deliveryTarget,
        accountId: resolvedAccountId,
      }));
  const outside =
    (pendingNotice !== undefined || saysError) &&
    (replyReaderIsOutside(opts, params.sessionKey ?? effectiveSessionKey) || targetIsOutside);
  const repinNotice = outside ? undefined : pendingNotice;
  if (saysError && outside) {
    const rawReason =
      params.payloads?.find((payload) => payload.isError && payload.text?.trim())?.text?.trim() ?? "Agent run failed.";
    recordContactFailure({
      sessionKey: params.sessionKey ?? effectiveSessionKey,
      runId: opts.runId ?? generateSecureUuid(),
      error: result.meta?.error,
      message: rawReason,
    });
  }
  const replies =
    saysError && outside
      ? withContactReplies({ payloads: params.payloads }, didAgentRunAnswerSuccessfully(result)).payloads
      : params.payloads;
  const payloads = repinNotice ? [{ text: repinNotice.text }, ...(replies ?? [])] : replies;

  // The reply is printed only for a caller that asked to see it: the CLI's `agent` command. Every other
  // caller runs inside the gateway, whose stdout is the tenant log, so a reply printed there is chat text
  // in the log that admins and log tooling read (found on tenant-1a2b3c4e, v0.3.282 and v0.3.284). The
  // caller gets the payloads back either way.
  const printReply = opts.printReply === true;
  const normalizedPayloads = normalizeOutboundPayloadsForJson(payloads ?? []);
  if (printReply && opts.json) {
    runtime.log(
      JSON.stringify(
        buildOutboundResultEnvelope({
          payloads: normalizedPayloads,
          meta: result.meta,
        }),
        null,
        2,
      ),
    );
    if (!deliver) {
      await repinNotice?.onDelivered();
      return { payloads: normalizedPayloads, meta: result.meta };
    }
  }

  if (!payloads || payloads.length === 0) {
    if (printReply) {
      runtime.log("No reply from agent.");
    }
    return { payloads: [], meta: result.meta };
  }

  const deliveryPayloads = normalizeOutboundPayloads(payloads);
  const logPayload = (payload: NormalizedOutboundPayload) => {
    if (!printReply || opts.json) {
      return;
    }
    const output = formatOutboundPayloadLog(payload);
    if (output) {
      runtime.log(output);
    }
  };
  if (!deliver) {
    for (const payload of deliveryPayloads) {
      logPayload(payload);
    }
  }
  let deliveryFailed = false;
  if (deliver && deliveryChannel && !isInternalMessageChannel(deliveryChannel)) {
    if (deliveryTarget) {
      repinNoticeSent = true;
      await deliverOutboundPayloads({
        cfg,
        channel: deliveryChannel,
        to: deliveryTarget,
        accountId: resolvedAccountId,
        payloads: deliveryPayloads,
        session: outboundSession,
        replyToId: resolvedReplyToId ?? null,
        threadId: resolvedThreadTarget ?? null,
        bestEffort: bestEffortDeliver,
        onError: (err) => {
          deliveryFailed = true;
          logDeliveryError(err);
        },
        onPayload: logPayload,
        deps: createOutboundSendDeps(deps),
      });
    }
  }

  // Returned to the caller without a send (no `deliver`), or sent without a failed payload.
  if (repinNotice && (!deliver || (repinNoticeSent && !deliveryFailed))) {
    await repinNotice.onDelivered();
  }
  return { payloads: normalizedPayloads, meta: result.meta };
}
