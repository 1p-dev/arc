/** @vitest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import { SubagentInlineTranscript } from "@/components/chat/SubagentInline";
import { GatewayContext } from "@/gateway/store";

vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "helper", name: "Helper" }] }));

const COMMAND = "rm -rf build";
const REASON = "This is a recursive forced delete, so it did not run and nobody was asked.";
const HELD = `${REASON} Check the facts below.\n${JSON.stringify(
  { status: "confirm-required", classLabel: "recursive forced delete", command: COMMAND, confirm: { token: "confirm-sample" } },
  null,
  2,
)}`;

const call = (name: string, args: Record<string, unknown>) => ({
  role: "assistant",
  content: [{ type: "toolCall", name, arguments: args }],
});
const answer = (...texts: string[]) => ({ role: "toolResult", content: texts.map((text) => ({ type: "text", text })) });

function renderHelper(messages: unknown[]) {
  const gateway = {
    request: vi.fn(async () => ({ ok: true, payload: { messages } })),
    on: vi.fn(() => () => {}),
  };
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <GatewayContext.Provider value={gateway as never}>
        <SubagentInlineTranscript sessionKey="agent:helper:subagent:1" agentId="helper" />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
}

describe("a command held for confirmation in a helper's inline transcript", () => {
  it.each([
    ["called by itself", call("exec", { command: COMMAND })],
    ["carried by the load of its tool", call("tools_load", { tools: ["exec"], call: { command: COMMAND } })],
  ])("needs confirmation, with the reason, and opens to the command alone, %s", async (_how, held) => {
    const { container } = renderHelper([held, answer(HELD)]);

    const step = await screen.findByRole("button", { name: /Run command/ });
    expect(step).toHaveTextContent("needs confirmation");
    expect(step.querySelector(".lucide-check")).toBeNull();
    expect(screen.getByText(REASON)).toBeInTheDocument();

    fireEvent.click(step);
    expect(screen.getByText("Arguments")).toBeInTheDocument();
    expect(screen.queryByText("Result")).not.toBeInTheDocument();
    expect(container).not.toHaveTextContent("confirm-sample");
  });

  it("is an ordinary step once confirmed, without the token it sent back", async () => {
    const { container } = renderHelper([
      call("exec", { command: COMMAND, confirm: "confirm-sample", reason: "old build" }),
      answer("(no output)"),
    ]);

    const step = await screen.findByRole("button", { name: /Run command/ });
    expect(step).not.toHaveTextContent("needs confirmation");
    fireEvent.click(step);
    expect(screen.getByText("(no output)")).toBeInTheDocument();
    expect(container).toHaveTextContent("old build");
    expect(container).not.toHaveTextContent("confirm-sample");
  });

  it("keeps each step beside its own result when one has several texts and one has none", async () => {
    renderHelper([
      call("read", { path: "a.md" }),
      answer("first file", "a note under it"),
      call("read", { path: "b.md" }),
      answer(),
      call("read", { path: "c.md" }),
      answer("third file"),
    ]);

    fireEvent.click(await screen.findByRole("button", { name: /c\.md/ }));
    expect(screen.getByText("third file")).toBeInTheDocument();
    expect(screen.queryByText(/first file|a note under it/)).not.toBeInTheDocument();
  });
});

describe("a key in a step's closed row in a helper's inline transcript", () => {
  const KEY = ["ghp", "a1B2c3D4e5F6".repeat(3)].join("_");

  it.each([
    ["at the start of a command", "exec", { command: `deploy ${KEY} now` }, `deploy ${KEY} now`],
    ["cut by the row's 80 characters", "exec", { command: `deploy ${"x ".repeat(30)}${KEY}` }, KEY.slice(0, 13)],
    ["cut in a search", "context_search", { brief: `find ${"x ".repeat(30)}${KEY}` }, `${KEY.slice(0, 14)}…`],
    ["in a tool the row has no words for", "sample_tool", { note: `use ${KEY}` }, `use ${KEY}`],
  ])("is shown as it is %s", async (_where, name, args, shown) => {
    renderHelper([call(name, args), answer("ok")]);

    const step = await screen.findByRole("button", { name: (words) => words.includes(shown) });
    expect(step).toHaveAttribute("aria-expanded", "false");
  });
});
