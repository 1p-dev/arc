/**
 * suggestion_record -- append-only notebook for sandboxed agents.
 *
 * The agent records observations and requests here. The file is written
 * by this tool only (workspace_write_file refuses direct writes to it),
 * it is NOT re-injected into the agent's prompt on subsequent turns, and
 * since 2026-09-20 a jailed agent cannot read it back through any tool
 * either: the sandbox fs bridge hides it (agents/sandbox/write-only-files.ts).
 * So a prompt-injection payload written via this tool cannot become
 * persistent self-instruction, nor be quoted back in a later customer's
 * conversation. Humans review the file manually.
 */
import * as fs from "fs/promises";
import * as path from "path";
import { AGENT_SUGGESTIONS_FILE } from "../../canon/agent-write-only-workspace-files.js";
import { resolveAgentWorkspaceDirSync } from "../registry/agent-workspace.js";

const VALID_KINDS = new Set(["observation", "request", "question"]);
const TOPIC_RE = /^[a-z][a-z0-9_-]{1,63}$/;

function err(code: string, message: string) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message }) }] };
}

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

export function createSuggestionRecordTool(callerAgentId: string, callerWorkspaceDir?: string, config?: unknown) {
  return {
    name: "suggestion_record",
    label: "Record a suggestion for review",
    description:
      "Append a timestamped note to your SUGGESTIONS.md. Use this when you notice a pattern worth escalating, a request you cannot fulfil, a missing tool or missing knowledge, or a tool that behaves unexpectedly. You cannot read SUGGESTIONS.md back -- it is a one-way channel to your owner for human review, and it does not appear to your other tools. Do not include customer PII, ticket numbers, emails, or any user-identifying data unless strictly necessary to describe the pattern.",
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
          enum: ["observation", "request", "question"],
          description:
            "observation = 'I noticed X'; request = 'please add/change Y'; question = 'I was unsure about Z'.",
        },
        observation: {
          type: "string",
          description: "One to three sentences of specific, actionable detail. No PII. No verbatim transcripts.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const topic = typeof params.topic === "string" ? params.topic : "";
      const kind = typeof params.kind === "string" ? params.kind : "";
      const observation = typeof params.observation === "string" ? params.observation.trim() : "";

      if (!TOPIC_RE.test(topic)) {
        return err("invalid_topic", "topic must match /^[a-z][a-z0-9_-]{1,63}$/");
      }
      if (!VALID_KINDS.has(kind)) {
        return err("invalid_kind", "kind must be 'observation', 'request', or 'question'");
      }
      if (!observation || observation.length < 10) {
        return err("invalid_observation", "observation must be at least 10 characters of specific detail");
      }
      if (observation.length > 2000) {
        return err("observation_too_long", "observation exceeds 2000 characters; split into multiple entries");
      }

      const workspace = resolveAgentWorkspaceDirSync(callerAgentId, {
        runtimeWorkspaceDir: callerWorkspaceDir,
        config,
      });
      const filePath = path.join(workspace, AGENT_SUGGESTIONS_FILE);

      const timestamp = new Date().toISOString().replace("T", " ").slice(0, 16);
      const entry = ["", `## ${timestamp} -- ${callerAgentId} -- ${kind} -- topic:${topic}`, "", observation, ""].join(
        "\n",
      );

      try {
        await fs.mkdir(workspace, { recursive: true });
        // Append-only: create with header if missing, then append entry.
        let existing: string;
        try {
          existing = await fs.readFile(filePath, "utf-8");
        } catch {
          existing =
            "# Suggestions for review\n\nAppend-only log written by the agent via `suggestion_record`. Humans review manually and promote items to KNOWLEDGE/ or to new tools.\n";
          await fs.writeFile(filePath, existing, "utf-8");
        }
        await fs.appendFile(filePath, entry, "utf-8");
      } catch (e) {
        return err("write_failed", e instanceof Error ? e.message : String(e));
      }

      return ok({
        ok: true,
        topic,
        kind,
        message: "Noted. Your owner will review.",
      });
    },
  };
}
