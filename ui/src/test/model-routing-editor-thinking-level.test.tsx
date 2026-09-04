/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import type { ModelChoice } from "@/monitors/hooks";

/**
 * Each chain entry carries its own thinking level (`provider/model[level]`,
 * lib/chainEntry.ts): the row's select offers Default and the model's own
 * levels, writes the level back into the entry string, and a level the model
 * cannot express stays selected with a chip naming what it will run at.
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

describe("ModelRoutingEditor thinking level per entry", () => {
  it("offers Default and the model's own levels, and reads the entry's level", () => {
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5[low]", "openai-codex/gpt-5.6-terra"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
      />,
    );

    // One select per row, in chain order; the accessible name carries the model.
    const [fable, terra] = screen.getAllByRole("combobox") as HTMLSelectElement[];
    expect(fable).toHaveAccessibleName("Thinking level for Claude Fable");
    expect(terra).toHaveAccessibleName(/Thinking level for .*Terra/);
    expect(fable.value).toBe("low");
    expect(Array.from(fable.options).map((o) => o.textContent)).toEqual(["Default", "Off", "Low", "Medium", "High"]);

    expect(terra.value).toBe("");
    expect(Array.from(terra.options).map((o) => o.textContent)).toEqual(["Default", "Medium", "High", "Extra high"]);
  });

  it("writes the chosen level into the entry and Default strips it", () => {
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5[low]", "openai-codex/gpt-5.6-terra"]}
        onChange={onChange}
        connectedModels={MODELS}
      />,
    );

    const [fable, terra] = screen.getAllByRole("combobox");
    fireEvent.change(terra, { target: { value: "medium" } });
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5[low]", "openai-codex/gpt-5.6-terra[medium]"]);

    fireEvent.change(fable, { target: { value: "" } });
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5", "openai-codex/gpt-5.6-terra"]);
  });

  it("keeps an unsupported level selected and names what the model will run at", () => {
    render(
      <ModelRoutingEditor
        modelList={["openai-codex/gpt-5.6-terra[off]"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
      />,
    );

    const terra = screen.getByRole("combobox") as HTMLSelectElement;
    expect(terra.value).toBe("off");
    expect(screen.getByText(/runs at/)).toBeInTheDocument();
  });

  it("gives every row's control the same width, so the rows line up", () => {
    // The selects are sized to their own text otherwise, which leaves the
    // labels beside them ragged down a chain (operator, 2026-09-04).
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5[medium]", "openai-codex/gpt-5.6-terra", "anthropic/claude-fable-5[off]"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
      />,
    );
    const widths = new Set(
      screen.getAllByRole("combobox").map((select) => {
        const width = Array.from(select.classList).find((name) => name.startsWith("w-"));
        if (!width) throw new Error("the level control has no width class");
        return width;
      }),
    );
    expect(widths.size).toBe(1);
  });

  it("names the control, so an off level is not read as the model being switched off", () => {
    // The availability chip on the same row uses the word "Off" for the
    // operator switching a model off; the level control must not present a
    // bare second "Off" beside it.
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5[off]"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
      />,
    );
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("off");
    expect(select.previousElementSibling).toHaveTextContent("effort");
  });

  it("still resolves the model behind an entry that carries a level", () => {
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5[high]"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
      />,
    );

    // The label comes from the catalogue row, so the level did not hide it.
    expect(screen.getByRole("button", { name: /Claude Fable — model information/ })).toBeInTheDocument();
  });
});
