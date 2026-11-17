import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import type { ModelChoice } from "@/monitors/hooks";

const MODELS: ModelChoice[] = [
  { id: "claude-fable-5", name: "Claude Fable", provider: "anthropic" },
  { id: "gpt-5.6-terra", name: "GPT Terra", provider: "openai-codex" },
];

describe("ModelRoutingEditor single-model failover warning", () => {
  it("explains that a one-model route has no appended fallback chain", () => {
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("no automatic failover");
    expect(screen.getByRole("alert")).toHaveTextContent("No other model chain is appended");
  });

  it("removes the warning once the chain has a fallback", () => {
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5", "openai-codex/gpt-5.6-terra"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
      />,
    );

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("leaves the warning off for a page whose chain is not what fails over (a harness fails over between accounts)", () => {
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
        showNoFailoverNotice={false}
      />,
    );

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
