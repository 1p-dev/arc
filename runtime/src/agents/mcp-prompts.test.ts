import type { GetPromptResult, Prompt } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import {
  createMcpPromptTool,
  MCP_PROMPT_MAX_CHARS,
  MCP_PROMPT_TOOL_NAME,
  type McpPromptSource,
} from "./mcp-prompts.js";

function source(prompts: Prompt[], result: GetPromptResult = { messages: [] }): McpPromptSource {
  return { serverName: "meme", prompts, getPrompt: vi.fn(async () => result) };
}

async function read(tool: NonNullable<ReturnType<typeof createMcpPromptTool>>, input: Record<string, unknown>) {
  const answer = await tool.execute("read", input, undefined, undefined);
  return (answer.content[0] as { text: string }).text;
}

describe("the server_prompt tool", () => {
  it("has a name Anthropic's Claude sign-in and Gemini both accept", () => {
    // A lowercase `mcp_` prefix gets every request with this tool refused on the Claude sign-in as a third-party app.
    const tool = createMcpPromptTool([source([{ name: "create_meme" }])])!;
    expect(tool.name).toBe(MCP_PROMPT_TOOL_NAME);
    expect(tool.name).not.toMatch(/^mcp_/);
    expect(tool.name).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
  });

  it("is not offered when no server offers a prompt", () => {
    expect(createMcpPromptTool([])).toBeNull();
    expect(createMcpPromptTool([source([])])).toBeNull();
  });

  it("names each prompt on one line, its description flattened and cut", () => {
    const tool = createMcpPromptTool([
      source([
        { name: "publish_meme", description: "Publish.\n\n  Then   poll." },
        { name: "long", description: "x".repeat(400), arguments: [{ name: "slug", required: true }, { name: "note" }] },
      ]),
    ])!;
    expect(tool.description).toContain('- server "meme", prompt "publish_meme": Publish. Then poll.');
    expect(tool.description).toContain(
      `- server "meme", prompt "long", arguments: slug (required), note: ${"x".repeat(299)}…`,
    );
  });

  it("reads a prompt's text parts and text resources, names anything else, and passes arguments as strings", async () => {
    const getPrompt = vi.fn(
      async (): Promise<GetPromptResult> => ({
        messages: [
          { role: "user", content: { type: "text", text: "Step one." } },
          { role: "user", content: { type: "resource", resource: { uri: "meme://layout", text: "Layout." } } },
          { role: "user", content: { type: "image", data: "AAAA", mimeType: "image/png" } },
        ],
      }),
    );
    const tool = createMcpPromptTool([{ serverName: "meme", prompts: [{ name: "create_meme" }], getPrompt }])!;
    const text = await read(tool, { server: "meme", prompt: "create_meme", arguments: { slug: "ask-meme", count: 2 } });
    expect(text).toBe("Step one.\n\nLayout.\n\n[image content omitted]");
    expect(getPrompt).toHaveBeenCalledWith("create_meme", { slug: "ask-meme", count: "2" });
  });

  it("cuts a very long prompt and says so", async () => {
    const long = "y".repeat(MCP_PROMPT_MAX_CHARS + 10);
    const tool = createMcpPromptTool([
      source([{ name: "big" }], { messages: [{ role: "user", content: { type: "text", text: long } }] }),
    ])!;
    const text = await read(tool, { server: "meme", prompt: "big" });
    expect(text.startsWith("y".repeat(MCP_PROMPT_MAX_CHARS))).toBe(true);
    expect(text).toContain(`[cut at ${MCP_PROMPT_MAX_CHARS} characters]`);
  });

  it("answers a prompt it does not offer with the list, without asking any server", async () => {
    const offered = source([{ name: "publish_meme" }]);
    const tool = createMcpPromptTool([offered])!;
    expect(await read(tool, { server: "meme", prompt: "toString" })).toContain("No such prompt");
    expect(await read(tool, { server: "other", prompt: "publish_meme" })).toContain('prompt "publish_meme"');
    expect(offered.getPrompt).not.toHaveBeenCalled();
  });
});
