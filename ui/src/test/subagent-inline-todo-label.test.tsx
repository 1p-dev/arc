/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import { SubagentInlineTranscript } from "@/components/chat/SubagentInline";
import { GatewayContext } from "@/gateway/store";

vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "helper", name: "Helper" }] }));

describe("a helper's to-do step in its inline transcript", () => {
  it("is labelled by what it did, not by the list's name, whichever argument comes first", async () => {
    const call = { type: "toolCall", name: "todo", arguments: { list: "Stall checks", action: "edit", items: [] } };
    const gateway = {
      request: vi.fn(async () => ({ ok: true, payload: { messages: [{ role: "assistant", content: [call] }] } })),
      on: vi.fn(() => () => {}),
    };
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <GatewayContext.Provider value={gateway as never}>
          <SubagentInlineTranscript sessionKey="agent:helper:subagent:1" agentId="helper" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    const step = await screen.findByRole("button", { name: /todo/ });
    expect(step).toHaveTextContent("· edit");
    expect(step).not.toHaveTextContent("Stall checks");
  });
});
