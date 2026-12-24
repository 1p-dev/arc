/**
 * Prompts an MCP server offers, made readable to the agent.
 *
 * A server's prompts (MCP `prompts/list`, `prompts/get`) are written guidance
 * for a task with its tools: Meme's `publish_meme` says to poll
 * `version_status` until an activation settles, which no tool description
 * says. They are listed when a server connects, kept with its session, and
 * offered through one `server_prompt` tool whose description names every prompt
 * of every server loaded for the run, as the skills list names skills. The
 * agent reads one with the tool; the text is fetched from the server each
 * time, so a server that changes its guidance is read as it is now.
 *
 * A prompt is there to be followed: the operator added the server, so its
 * prompts reach the agent without the untrusted label that the server's tool
 * results get. It reaches only the runs that the server's tools reach.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { GetPromptResult, Prompt } from "@modelcontextprotocol/sdk/types.js";
import { logDebug } from "../logger.js";
import type { AnyAgentTool } from "./tools/common.js";

// Never a lowercase `mcp_` prefix: Anthropic's Claude sign-in route answers any request carrying a tool so named
// with 400 "Third-party apps now draw from your extra usage" (bisected on mai, 2026-11-02). Never a leading digit
// either: Gemini wants a function name to start with a letter or an underscore.
export const MCP_PROMPT_TOOL_NAME = "server_prompt";

/** The most of a prompt's text one read returns. */
export const MCP_PROMPT_MAX_CHARS = 100_000;

/** How much of a prompt's own description the tool's description carries; the rest is in the prompt. */
const DESCRIPTION_CHARS = 300;

export type McpPromptSource = {
  serverName: string;
  prompts: Prompt[];
  getPrompt: (name: string, args: Record<string, string>) => Promise<GetPromptResult>;
};

/** Every prompt the server offers, or none when it offers none or listing them fails. */
export async function listAllPrompts(client: Client, serverName: string): Promise<Prompt[]> {
  if (!client.getServerCapabilities()?.prompts) {
    return [];
  }
  const prompts: Prompt[] = [];
  try {
    let cursor: string | undefined;
    do {
      const page = await client.listPrompts(cursor ? { cursor } : undefined);
      prompts.push(...page.prompts);
      cursor = page.nextCursor;
    } while (cursor);
  } catch (error) {
    // A server whose prompts cannot be listed still offers its tools.
    logDebug(
      `bundle-mcp: could not list prompts of server "${serverName}": ${error instanceof Error ? error.name : "unknown"}`,
    );
    return [];
  }
  return prompts;
}

function oneLine(text: string | undefined, limit: number): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function describePrompt(serverName: string, prompt: Prompt): string {
  const args = (prompt.arguments ?? []).map((arg) => (arg.required ? `${arg.name} (required)` : arg.name));
  const about = oneLine(prompt.description ?? prompt.title, DESCRIPTION_CHARS);
  return `- server "${serverName}", prompt "${prompt.name}"${args.length > 0 ? `, arguments: ${args.join(", ")}` : ""}${about ? `: ${about}` : ""}`;
}

/** A prompt's messages as one text: text parts as they are, embedded text resources by their text, anything else named. */
function promptText(result: GetPromptResult): string {
  const parts = result.messages.map((message) => {
    const content = message.content;
    if (content.type === "text") {
      return content.text;
    }
    if (content.type === "resource" && "text" in content.resource && typeof content.resource.text === "string") {
      return content.resource.text;
    }
    return `[${content.type} content omitted]`;
  });
  const text = parts.join("\n\n");
  return text.length > MCP_PROMPT_MAX_CHARS
    ? `${text.slice(0, MCP_PROMPT_MAX_CHARS)}\n\n[cut at ${MCP_PROMPT_MAX_CHARS} characters]`
    : text;
}

function textResult(text: string, details: Record<string, unknown>): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details };
}

function stringArguments(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(raw).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value]] : value === undefined || value === null ? [] : [[key, String(value)]],
    ),
  );
}

/** The `server_prompt` tool for this run's servers, or null when none of them offers a prompt. */
export function createMcpPromptTool(sources: McpPromptSource[]): AnyAgentTool | null {
  const offered = sources.filter((source) => source.prompts.length > 0);
  if (offered.length === 0) {
    return null;
  }
  const listing = offered.flatMap((source) =>
    source.prompts.map((prompt) => describePrompt(source.serverName, prompt)),
  );
  return {
    name: MCP_PROMPT_TOOL_NAME,
    label: "MCP prompt",
    description: [
      "Read a prompt that a connected MCP server offers: the server's own written guidance for a task with its tools, such as the steps to follow and what to check first.",
      "Before a task one of these prompts covers, read it and follow it.",
      "",
      "Prompts offered:",
      ...listing,
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        server: { type: "string", description: "The server's name, as listed." },
        prompt: { type: "string", description: "The prompt's name, as listed." },
        arguments: {
          type: "object",
          description: "The prompt's arguments, if it lists any, as strings.",
          additionalProperties: { type: "string" },
        },
      },
      required: ["server", "prompt"],
    },
    execute: async (_toolCallId, input) => {
      const params = (input ?? {}) as { server?: unknown; prompt?: unknown; arguments?: unknown };
      const source = offered.find((candidate) => candidate.serverName === params.server);
      const prompt = source?.prompts.find((candidate) => candidate.name === params.prompt);
      if (!source || !prompt) {
        return textResult(`No such prompt. Prompts offered:\n${listing.join("\n")}`, { status: "unknown_prompt" });
      }
      const result = await source.getPrompt(prompt.name, stringArguments(params.arguments));
      return textResult(promptText(result), { mcpServer: source.serverName, mcpPrompt: prompt.name });
    },
  };
}
