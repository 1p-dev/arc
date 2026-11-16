/** @vitest-environment jsdom */

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import type { ModelChoice } from "@/monitors/hooks";

/**
 * Each chain entry carries its own thinking level (`provider/model[level]`,
 * lib/chainEntry.ts). The row shows the chat picker's own effort button: it
 * opens the picker's control with the model's own levels and nothing else,
 * writes the level back into the entry string, and "Use the default" strips
 * it. A level the model cannot express says what it will run at.
 */
const MODELS: ModelChoice[] = [
  {
    id: "claude-fable-5",
    name: "Claude Fable",
    provider: "anthropic",
    effort: { levels: ["off", "low", "medium", "high"], native: "off", default: "high" },
  },
  {
    id: "gpt-5.6-terra",
    name: "GPT Terra",
    provider: "openai-codex",
    effort: { levels: ["medium", "high", "xhigh"], native: "medium", default: "high" },
  },
];

const CHAIN = ["anthropic/claude-fable-5[low]", "openai-codex/gpt-5.6-terra"];

function radios(name: string): string[] {
  const group = screen.getByRole("radiogroup", { name: `Effort for ${name}` });
  return within(group)
    .getAllByRole("radio")
    .map((radio) => radio.getAttribute("aria-label") ?? "");
}

describe("a chain entry's effort", () => {
  it("shows the entry's level on the picker's button, and no dropdown", () => {
    render(<ModelRoutingEditor modelList={CHAIN} onChange={vi.fn()} connectedModels={MODELS} />);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByRole("button", { name: "Effort for Claude Fable: Low" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Effort for GPT Terra: Default" })).toBeInTheDocument();
  });

  it("offers only the levels the model has", () => {
    render(<ModelRoutingEditor modelList={CHAIN} onChange={vi.fn()} connectedModels={MODELS} />);
    fireEvent.click(screen.getByRole("button", { name: "Effort for GPT Terra: Default" }));
    expect(radios("GPT Terra").map((label) => label.split(" (")[0])).toEqual(["Medium", "High", "Extra"]);
  });

  it("writes the chosen level into the entry", () => {
    const onChange = vi.fn();
    render(<ModelRoutingEditor modelList={CHAIN} onChange={onChange} connectedModels={MODELS} />);
    fireEvent.click(screen.getByRole("button", { name: "Effort for GPT Terra: Default" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Effort for GPT Terra" })).getAllByRole("radio")[0]);
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5[low]", "openai-codex/gpt-5.6-terra[medium]"]);
  });

  it("Use the default strips the entry's level", () => {
    const onChange = vi.fn();
    render(<ModelRoutingEditor modelList={CHAIN} onChange={onChange} connectedModels={MODELS} />);
    fireEvent.click(screen.getByRole("button", { name: "Effort for Claude Fable: Low" }));
    fireEvent.click(screen.getByRole("button", { name: "Use the default" }));
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5", "openai-codex/gpt-5.6-terra"]);
  });

  it("a model with no levels to choose has a button that cannot be pressed", () => {
    render(
      <ModelRoutingEditor
        modelList={["anthropic/plain"]}
        onChange={vi.fn()}
        connectedModels={[{ id: "plain", name: "Plain", provider: "anthropic" }]}
      />,
    );
    expect(screen.getByRole("button", { name: "Effort for Plain: Default" })).toBeDisabled();
  });

  it("keeps an unsupported level in the entry and names what the model will run at", () => {
    const onChange = vi.fn();
    render(<ModelRoutingEditor modelList={["openai-codex/gpt-5.6-terra[off]"]} onChange={onChange} connectedModels={MODELS} />);
    expect(document.querySelector("[data-effort-clamped]")).toHaveTextContent(/runs at/);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("still resolves the model behind an entry that carries a level", () => {
    render(<ModelRoutingEditor modelList={["anthropic/claude-fable-5[high]"]} onChange={vi.fn()} connectedModels={MODELS} />);
    // The name comes from the catalogue row, so the level did not hide it.
    expect(screen.getByRole("button", { name: "Claude Fable: details" })).toBeInTheDocument();
  });
});
