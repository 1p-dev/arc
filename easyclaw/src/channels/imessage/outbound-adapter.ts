// Outbound adapter for the imessage channel id. The mac-only bundled
// extension was removed from the fork; this adapter survives because the
// test suite uses imessage as its canonical fixture channel and injects a
// mock sender via OutboundSendDeps. Without an injected sender it falls
// back to the runtime stub, which fails with a clear "removed" error.
import {
  createDirectTextMediaOutbound,
  createScopedChannelMediaMaxBytesResolver,
} from "../../plugin-sdk/media-runtime.js";
import {
  resolveOutboundSendDep,
  type OutboundSendDeps,
} from "../../plugin-sdk/outbound-runtime.js";
import { sendMessageIMessage } from "./runtime-stubs.js";

function resolveIMessageSender(deps: OutboundSendDeps | undefined) {
  return (
    resolveOutboundSendDep<typeof sendMessageIMessage>(deps, "imessage") ?? sendMessageIMessage
  );
}

export const imessageOutbound = createDirectTextMediaOutbound({
  channel: "imessage",
  resolveSender: resolveIMessageSender,
  resolveMaxBytes: createScopedChannelMediaMaxBytesResolver("imessage"),
  buildTextOptions: ({ cfg, maxBytes, accountId, replyToId }) => ({
    config: cfg,
    maxBytes,
    accountId: accountId ?? undefined,
    replyToId: replyToId ?? undefined,
  }),
  buildMediaOptions: ({ cfg, mediaUrl, maxBytes, accountId, replyToId, mediaLocalRoots }) => ({
    config: cfg,
    mediaUrl,
    maxBytes,
    accountId: accountId ?? undefined,
    replyToId: replyToId ?? undefined,
    mediaLocalRoots,
  }),
});
