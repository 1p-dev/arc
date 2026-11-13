/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import type { ModelChoice } from "@/monitors/hooks";

/**
 * The default chain on Agent Models rides on the two-list component
 * (RoutableLists) with the lower list left out. What it hands to `onChange` --
 * and so what Agent Models saves -- is the same flat list of entries as before:
 * the same order after every move, each entry's own level carried with it.
 */
const MODELS: ModelChoice[] = [
  { id: "claude-fable-5", name: "Claude Fable", provider: "anthropic" },
  { id: "gpt-5.6-terra", name: "GPT Terra", provider: "openai-codex" },
  { id: "gpt-x", name: "GPT X", provider: "openai" },
];

const CHAIN = ["anthropic/claude-fable-5[low]", "openai-codex/gpt-5.6-terra", "openai/gpt-x"];

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  constructor(type: string, props: PointerEventInit = {}) {
    super(type, props);
    this.pointerId = props.pointerId ?? 1;
    this.pointerType = props.pointerType ?? "touch";
  }
}

function renderChain(onChange = vi.fn(), modelList = CHAIN) {
  render(<ModelRoutingEditor modelList={modelList} onChange={onChange} connectedModels={MODELS} label="" subtitle="" />);
  return onChange;
}

describe("ModelRoutingEditor on the two-list component", () => {
  beforeEach(() => {
    window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => true);
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const raw = this.getAttribute("data-reorder-item");
      const top = (raw === null ? 0 : Number(raw)) * 40;
      return { top, bottom: top + 40, left: 0, right: 100, width: 100, height: 40, x: 0, y: top, toJSON() {} } as DOMRect;
    };
  });

  it("shows one list: no not-routable list and no move between lists yet", () => {
    renderChain();
    expect(screen.queryByText("Routable")).toBeNull();
    expect(screen.queryByText("Not routable")).toBeNull();
    expect(screen.queryByTitle(/Make not routable/)).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("a drag writes the order the splice always wrote, each entry's level riding with it", () => {
    const onChange = renderChain();
    const handle = screen.getByLabelText("Reorder Claude Fable");
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 5, pointerType: "touch" });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 85, pointerType: "touch" });
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 85, pointerType: "touch" });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith([
      "openai-codex/gpt-5.6-terra",
      "openai/gpt-x",
      "anthropic/claude-fable-5[low]",
    ]);
  });

  it("the arrows swap neighbours and write the whole chain", () => {
    const onChange = renderChain();
    fireEvent.click(screen.getAllByTitle("Move down (lower priority)")[0]);
    expect(onChange).toHaveBeenLastCalledWith([
      "openai-codex/gpt-5.6-terra",
      "anthropic/claude-fable-5[low]",
      "openai/gpt-x",
    ]);
    fireEvent.click(screen.getAllByTitle("Move up (higher priority)")[2]);
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5[low]",
      "openai/gpt-x",
      "openai-codex/gpt-5.6-terra",
    ]);
  });

  it("the keyboard reorders and stops at the edges", () => {
    const onChange = renderChain();
    fireEvent.keyDown(screen.getByLabelText("Reorder GPT X"), { key: "ArrowUp", altKey: true });
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5[low]",
      "openai/gpt-x",
      "openai-codex/gpt-5.6-terra",
    ]);
    onChange.mockClear();
    fireEvent.keyDown(screen.getByLabelText("Reorder GPT X"), { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(screen.getByLabelText("Reorder Claude Fable"), { key: "ArrowUp", altKey: true });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("remove drops one entry and keeps the rest in order", () => {
    const onChange = renderChain();
    fireEvent.click(screen.getAllByTitle("Remove model")[1]);
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5[low]", "openai/gpt-x"]);
  });

  it("an empty chain still offers to add the first model", () => {
    renderChain(vi.fn(), []);
    expect(screen.getByText("No models configured.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add your first model" })).toBeInTheDocument();
  });
});
