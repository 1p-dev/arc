import { buildTemplateMessageFromPayload, createQuickReplyItems } from "../../plugin-sdk/line-message-builders.js";
import {
  listLineAccountIds,
  normalizeAccountId,
  resolveDefaultLineAccountId,
  resolveLineAccount,
} from "../../plugin-sdk/line.js";
import { createLazyRuntimeMethodBinder, createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import type { PluginRuntimeChannel } from "./types-channel.js";

// The LINE methods that talk to LINE load its SDK on their first call
// (`runtime-line.runtime.ts`): the plugin runtime is built on the gateway's eager
// import graph, and the SDK is about 0.15 s of module load for a channel most
// instances never configure. The account helpers and the two message builders are
// synchronous and light, so they stay direct.
const loadRuntimeLine = createLazyRuntimeModule(() => import("./runtime-line.runtime.js"));
const bindLineRuntimeMethod = createLazyRuntimeMethodBinder(loadRuntimeLine);

const probeLineBotLazy = bindLineRuntimeMethod((runtime) => runtime.probeLineBot);
const sendMessageLineLazy = bindLineRuntimeMethod((runtime) => runtime.sendMessageLine);
const pushMessageLineLazy = bindLineRuntimeMethod((runtime) => runtime.pushMessageLine);
const pushMessagesLineLazy = bindLineRuntimeMethod((runtime) => runtime.pushMessagesLine);
const pushFlexMessageLazy = bindLineRuntimeMethod((runtime) => runtime.pushFlexMessage);
const pushTemplateMessageLazy = bindLineRuntimeMethod((runtime) => runtime.pushTemplateMessage);
const pushLocationMessageLazy = bindLineRuntimeMethod((runtime) => runtime.pushLocationMessage);
const pushTextMessageWithQuickRepliesLazy = bindLineRuntimeMethod((runtime) => runtime.pushTextMessageWithQuickReplies);
const monitorLineProviderLazy = bindLineRuntimeMethod((runtime) => runtime.monitorLineProvider);

export function createRuntimeLine(): PluginRuntimeChannel["line"] {
  return {
    listLineAccountIds,
    resolveDefaultLineAccountId,
    resolveLineAccount,
    normalizeAccountId,
    probeLineBot: probeLineBotLazy,
    sendMessageLine: sendMessageLineLazy,
    pushMessageLine: pushMessageLineLazy,
    pushMessagesLine: pushMessagesLineLazy,
    pushFlexMessage: pushFlexMessageLazy,
    pushTemplateMessage: pushTemplateMessageLazy,
    pushLocationMessage: pushLocationMessageLazy,
    pushTextMessageWithQuickReplies: pushTextMessageWithQuickRepliesLazy,
    createQuickReplyItems,
    buildTemplateMessageFromPayload,
    monitorLineProvider: monitorLineProviderLazy,
  };
}
