// The two LINE message builders the plugin runtime offers synchronously
// (`runtime.channel.line`, `plugins/runtime/runtime-line.ts`), from the extension's
// light modules. `line-runtime.ts` carries them too, but loading it loads the LINE
// SDK client and the webhook monitor, which the gateway's eager import graph must not.
export { createQuickReplyItems } from "../../extensions/line/src/quick-replies.js";
export { buildTemplateMessageFromPayload } from "../../extensions/line/src/template-messages.js";
