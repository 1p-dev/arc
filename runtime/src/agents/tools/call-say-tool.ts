/**
 * `call_say`: how an agent answers the person on the phone.
 *
 * It is the sandbox's voice reply, and it is deliberately one verb with no
 * targets. `phone_line control` is the primitive underneath: it resolves the
 * live telephony session registered on THIS chat and posts through that line's
 * stored recipe, so nothing here knows about providers, numbers or lines. This
 * module builds that tool with the run's own options and calls it, rather than
 * resolving the session a second time, so there is one control path, one
 * refusal wording, and no way for a second implementation to drift.
 *
 * The authority is the chat's, inherited: `agentId`, `sessionKey` and
 * `senderIsOwner` are the run's own and there is no parameter that names
 * another chat, another line or another call. That is what makes the name safe
 * on the sandbox jail floor -- see the entry in `policy/agent-groups-access.ts`.
 *
 * The answer is narrower than `phone_line`'s: a jailed agent is a public-facing
 * surface, so it gets `ok` and, when something refused, the reason -- never the
 * provider's own response bytes.
 */
import { Type } from "@sinclair/typebox";
import { type AnyAgentTool, jsonResult, readStringParam } from "./common.js";
import { createPhoneLineTool, type PhoneLineToolDependencies, type PhoneLineToolOptions } from "./phone-line-tool.js";

export const CALL_SAY_TOOL_NAME = "call_say";

const CallSayToolSchema = Type.Object({
  text: Type.String({
    description:
      "What the person on the call hears. Spoken aloud, so write it as speech: plain sentences, no markdown, no lists.",
  }),
  end: Type.Optional(
    Type.Boolean({
      description: "Say this and then hang up. Nothing said after it is heard, so put the goodbye in this text.",
    }),
  ),
});

export type CallSayToolOptions = PhoneLineToolOptions;

/**
 * The outcome shape `phone_line control` returns on its details. Read
 * structurally rather than imported, because only these two fields cross into
 * the agent's answer.
 */
type ControlDetails = { ok?: unknown; error?: unknown };

export function createCallSayTool(
  options: CallSayToolOptions = {},
  dependencyOverrides: Partial<PhoneLineToolDependencies> = {},
): AnyAgentTool {
  const phoneLine = createPhoneLineTool(options, dependencyOverrides);
  return {
    label: "Call say",
    name: CALL_SAY_TOOL_NAME,
    description:
      "Speak on the live telephone call in this chat. The text is said out loud to the caller, so write plain speech and keep it short; set end to say it and then hang up. Nothing to set up and nothing to name: it always means the call on this chat, and it says so plainly when there is no call on it.",
    parameters: CallSayToolSchema,
    execute: async (toolCallId, rawArgs) => {
      const params = (rawArgs ?? {}) as Record<string, unknown>;
      const text = readStringParam(params, "text", { required: true, label: "text" });
      const endsCall = params.end === true;
      // A refusal from the control action -- no live call, no recipe, no such
      // action in it -- is thrown or returned by phone_line, in its words.
      const result = await phoneLine.execute(toolCallId, {
        action: "control",
        controlAction: endsCall ? "say-and-end" : "say",
        message: text,
      });
      const outcome = (result as { details?: ControlDetails }).details;
      if (outcome?.ok === true) {
        return jsonResult({ ok: true, endsCall });
      }
      return jsonResult({
        ok: false,
        endsCall: false,
        error: typeof outcome?.error === "string" ? outcome.error : "The call did not take those words.",
      });
    },
  };
}
