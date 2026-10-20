/**
 * suggestion_record -- a sandboxed agent's one-way note to its owner.
 *
 * Each call stores one row (agents/sandbox/suggestions/store.ts): the agent
 * and the chat come from the run, the kind and topic are checked, and the text
 * is plain text, capped, with no structure a visitor could forge. The agent
 * cannot read its suggestions back through any tool, so a payload a customer
 * talked it into writing cannot steer a later turn or a later customer's
 * conversation. The owner reads them, fenced as a visitor's words, with
 * `agent_suggestions`.
 *
 * Until 2026-10-20 this appended to the agent's SUGGESTIONS.md (operator
 * ruling, item A6 of the public sandbox audit); a copy left in a workspace was
 * imported once and stays hidden from the jail until it is gone.
 */
import { recordSandboxSuggestion } from "../sandbox/suggestions/record.js";
import {
  plainSuggestionText,
  SUGGESTION_KINDS,
  SUGGESTION_TEXT_MAX_CHARS,
  SUGGESTION_TEXT_MIN_CHARS,
  SUGGESTION_TOPIC_RE,
  SUGGESTIONS_PENDING_PER_AGENT_MAX,
  SUGGESTIONS_PER_SESSION_MAX,
  type SuggestionKind,
} from "../sandbox/suggestions/store.js";

export const SUGGESTION_RECORD_TOOL_NAME = "suggestion_record";

function err(code: string, message: string) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message }) }] };
}

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

export function createSuggestionRecordTool(
  callerAgentId: string,
  callerSessionKey?: string,
  deps: { nowMs?: () => number } = {},
) {
  const nowMs = deps.nowMs ?? (() => Date.now());
  return {
    name: SUGGESTION_RECORD_TOOL_NAME,
    label: "Record a suggestion for review",
    description: `Leave a note for your owner to review. Use it when you notice a pattern worth escalating, a request you cannot fulfil, a missing tool or missing knowledge, or a tool that behaves unexpectedly. It is one-way: you cannot read your notes back, and they do not appear to your other tools. One conversation can leave at most ${SUGGESTIONS_PER_SESSION_MAX}. Do not include customer PII, ticket numbers, emails, or any user-identifying data unless strictly necessary to describe the pattern.`,
    parameters: {
      type: "object",
      required: ["topic", "kind", "observation"],
      properties: {
        topic: {
          type: "string",
          description:
            "Short slug describing the area (e.g. 'customer_patterns', 'missing_tool', 'knowledge_gap', 'tool_error'). Lowercase, snake- or kebab-case.",
        },
        kind: {
          type: "string",
          enum: [...SUGGESTION_KINDS],
          description:
            "observation = 'I noticed X'; request = 'please add/change Y'; question = 'I was unsure about Z'.",
        },
        observation: {
          type: "string",
          description: `One to three sentences of specific, actionable detail, at most ${SUGGESTION_TEXT_MAX_CHARS} characters. No PII. No verbatim transcripts.`,
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      // A note belongs to the agent whose run wrote it. A run that resolved no
      // agent is refused rather than read as anybody's (review of the jail
      // floor trim follow-ups, 2026-10-20, note 3).
      if (!callerAgentId.trim()) {
        return err("no_agent", "this conversation has no agent to record a note for");
      }
      const topic = typeof params.topic === "string" ? params.topic : "";
      const kind = typeof params.kind === "string" ? params.kind : "";
      const observation = typeof params.observation === "string" ? plainSuggestionText(params.observation) : "";

      if (!SUGGESTION_TOPIC_RE.test(topic)) {
        return err("invalid_topic", "topic must match /^[a-z][a-z0-9_-]{1,63}$/");
      }
      if (!(SUGGESTION_KINDS as readonly string[]).includes(kind)) {
        return err("invalid_kind", "kind must be 'observation', 'request', or 'question'");
      }
      if (observation.length < SUGGESTION_TEXT_MIN_CHARS) {
        return err(
          "invalid_observation",
          `observation must be at least ${SUGGESTION_TEXT_MIN_CHARS} characters of specific detail`,
        );
      }
      if (observation.length > SUGGESTION_TEXT_MAX_CHARS) {
        return err(
          "observation_too_long",
          `observation exceeds ${SUGGESTION_TEXT_MAX_CHARS} characters; keep it to the pattern, not the transcript`,
        );
      }

      const stored = await recordSandboxSuggestion({
        agentId: callerAgentId,
        sessionKey: callerSessionKey?.trim() || null,
        kind: kind as SuggestionKind,
        topic,
        text: observation,
        nowMs: nowMs(),
      });
      if (!stored.ok) {
        return err(
          "suggestion_limit_reached",
          stored.reason === "session_limit_reached"
            ? `this conversation has left its ${SUGGESTIONS_PER_SESSION_MAX} notes; nothing more is recorded from it`
            : `your owner has ${SUGGESTIONS_PENDING_PER_AGENT_MAX} notes still to review; nothing more is recorded from this conversation until they do`,
        );
      }
      return ok({ ok: true, topic, kind, message: "Noted. Your owner will review." });
    },
  };
}
