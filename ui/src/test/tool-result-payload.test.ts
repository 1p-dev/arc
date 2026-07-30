import { describe, expect, it } from "vitest";

import { resolveToolInvocationPayload } from "@/components/chat-artifacts/tool-result-payload";

describe("resolveToolInvocationPayload", () => {
  it("recovers preview and panel fields from a content-only result", () => {
    const payload = resolveToolInvocationPayload({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            command: "panel.open",
            tool: "forge",
            url: "https://example.test/app",
            mode: "wide",
            workspaceId: "workspace-1",
          }),
        },
      ],
    });

    expect(payload).toMatchObject({
      command: "panel.open",
      tool: "forge",
      url: "https://example.test/app",
      mode: "wide",
      workspaceId: "workspace-1",
    });
  });

  it("merges start arguments and lets the executed result win", () => {
    const payload = resolveToolInvocationPayload(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({ command: "panel.close", mode: "standard" }),
          },
        ],
        details: { command: "panel.open", tool: "forge", mode: "wide" },
      },
      { mode: "standard" },
    );

    expect(payload).toMatchObject({
      command: "panel.open",
      tool: "forge",
      mode: "wide",
    });
  });

  it("accepts direct structured results", () => {
    expect(resolveToolInvocationPayload({ command: "panel.close" })).toEqual({
      command: "panel.close",
    });
  });
});
