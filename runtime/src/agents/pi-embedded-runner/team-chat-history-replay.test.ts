import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import { buildTeamChatTranscriptMessage, type TeamChatRecord } from "../../sessions/team-chat.js";
import { validateAnthropicTurns, validateGeminiTurns } from "../pi-embedded-helpers.js";
import { sanitizeToolUseResultPairing } from "../session-transcript-repair.js";
import { resolveTranscriptPolicy } from "../transcript-policy.js";
import { sanitizeSessionHistory } from "./google.js";
import { limitHistoryTurns } from "./history.js";
import { annotateIncomingTeamChatMessagesForModel } from "./team-chat-model-context.js";

/**
 * Attribution on a replayed teammate turn rests on one fact about the pipeline
 * between the transcript and the payload: the message's own `teamChat` record
 * has to survive it. `run/attempt.ts` does not hand pi what the session file
 * holds -- it hands pi `sanitizeSessionHistory`'s output, turn-validated, DM
 * limited and tool-pairing repaired -- and any of those rebuilding a user
 * message field by field would drop the record silently, leaving the annotator
 * with nothing to read and every later run bare again (the 0.3.194 shakedown's
 * N1, in a second guise).
 *
 * The real-pi harness cannot see this: it drives `createAgentSession` and never
 * runs the runtime's own history pipeline. So this pins the pipeline directly,
 * on the two transcript policies that rewrite the most.
 */

const incoming: TeamChatRecord = {
  threadId: "thread-319d606a",
  fromAgentId: "sysadmin",
  fromSessionKey: "agent:sysadmin:subagent:a2a-e5b23466",
  toAgentId: "main",
  toSessionKey: "agent:main:dashboard:23ddf091",
  deliveryMode: "wake",
  direction: "incoming",
  runId: "run-c06df44e",
};

const MARKER = '[Team chat: message from agent "sysadmin", not the operator]';
const BODY = "Heads up: job 703e15c2 was cancelled mid-flight.";

function textOf(message: AgentMessage | undefined): string {
  const content = (message as unknown as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => {
      const text = (block as { text?: unknown }).text;
      return (block as { type?: unknown }).type === "text" && typeof text === "string" ? text : "";
    })
    .join("\n");
}

/** Everything `run/attempt.ts` puts between the session file and pi's state. */
async function replayThroughRuntimePipeline(
  messages: AgentMessage[],
  model: { modelApi: string; provider: string; modelId: string },
): Promise<AgentMessage[]> {
  const policy = resolveTranscriptPolicy(model);
  const prior = await sanitizeSessionHistory({
    messages,
    modelApi: model.modelApi,
    modelId: model.modelId,
    provider: model.provider,
    sessionManager: SessionManager.inMemory(),
    sessionId: "team-chat-history-replay",
    policy,
  });
  const validatedGemini = policy.validateGeminiTurns ? validateGeminiTurns(prior) : prior;
  const validated = policy.validateAnthropicTurns ? validateAnthropicTurns(validatedGemini) : validatedGemini;
  const truncated = limitHistoryTurns(validated, 8);
  return policy.repairToolUseResultPairing ? sanitizeToolUseResultPairing(truncated) : truncated;
}

function transcript(): AgentMessage[] {
  return [
    buildTeamChatTranscriptMessage({ message: BODY, teamChat: incoming }, 1_000),
    {
      role: "assistant",
      content: [{ type: "text", text: "noted" }],
      timestamp: 2_000,
    } as unknown as AgentMessage,
    { role: "user", content: [{ type: "text", text: "what did you make of that?" }], timestamp: 3_000 } as AgentMessage,
  ];
}

describe("a replayed teammate turn keeps the record attribution reads", () => {
  for (const model of [
    { modelApi: "anthropic-messages", provider: "anthropic", modelId: "claude-opus-5" },
    { modelApi: "google-generative-ai", provider: "google", modelId: "gemini-3-pro" },
  ]) {
    it(`survives the ${model.provider} history pipeline and is attributed`, async () => {
      const replayed = await replayThroughRuntimePipeline(transcript(), model);

      const teammate = replayed.find((message) => textOf(message).includes(BODY));
      expect((teammate as unknown as Record<string, unknown> | undefined)?.teamChat).toEqual(incoming);

      const annotated = annotateIncomingTeamChatMessagesForModel(replayed);
      const marked = annotated.filter((message) => textOf(message).includes(MARKER));
      expect(marked).toHaveLength(1);
      expect(textOf(marked[0])).toBe(`${MARKER}\n\n${BODY}`);
      // The operator's own turn in the same history is not teammate speech.
      expect(annotated.map(textOf)).toContain("what did you make of that?");
    });

    // The control that the assertion above is about the RECORD and not about
    // the message's position or its text: the same transcript with the record
    // removed goes through the same pipeline and is attributed nothing.
    it(`attributes nothing on the ${model.provider} pipeline once the record is gone`, async () => {
      const withoutRecord = transcript().map((message) => {
        const { teamChat: _teamChat, ...rest } = message as unknown as Record<string, unknown>;
        return rest as unknown as AgentMessage;
      });

      const replayed = await replayThroughRuntimePipeline(withoutRecord, model);
      expect(replayed.map(textOf).join("\n")).toContain(BODY);

      const annotated = annotateIncomingTeamChatMessagesForModel(replayed);
      expect(annotated).toBe(replayed);
      expect(annotated.map(textOf).join("\n")).not.toContain("not the operator]");
    });
  }
});
