/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import type { ModelChoice } from "@/monitors/hooks";

/**
 * Agent Models' default order, a rule's chain and an agent's chain are drawn
 * with the routing list (no line). What the editor hands to `onChange`, and so
 * what Agent Models saves, is the same flat list of entries as before: the same
 * order after every move, each entry's own level carried with it.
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

describe("a chain on the routing list", () => {
  beforeEach(() => {
    window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => true);
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const raw = this.getAttribute("data-reorder-item");
      if (raw !== null) {
        const top = Number(raw) * 40;
        return { top, bottom: top + 40, left: 0, right: 100, width: 100, height: 40, x: 0, y: top, toJSON() {} } as DOMRect;
      }
      const slots = [...this.querySelectorAll("[data-reorder-item]")].map((el) => Number(el.getAttribute("data-reorder-item")));
      const top = slots.length ? Math.min(...slots) * 40 : 0;
      const bottom = slots.length ? Math.max(...slots) * 40 + 40 : 0;
      return { top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON() {} } as DOMRect;
    };
  });

  it("is one list with no line, no lower list and no button across", () => {
    renderChain();
    expect(document.querySelector('[data-list="notRoutable"]')).toBeNull();
    expect(screen.queryByRole("button", { name: /Only when I pick it|Use automatically/ })).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("has no arrow buttons", () => {
    renderChain();
    expect(screen.queryByTitle(/Move (up|down)/)).toBeNull();
    expect(screen.queryByRole("button", { name: /arrow|move up|move down/i })).toBeNull();
  });

  it("a drag writes the order the splice always wrote, each entry's level riding with it", () => {
    const onChange = renderChain();
    const handle = screen.getByLabelText("Reorder Claude Fable, or press for options");
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 5, pointerType: "touch" });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 115, pointerType: "touch" });
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 115, pointerType: "touch" });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith([
      "openai-codex/gpt-5.6-terra",
      "openai/gpt-x",
      "anthropic/claude-fable-5[low]",
    ]);
  });

  it("the keyboard reorders and stops at the edges", () => {
    const onChange = renderChain();
    fireEvent.keyDown(screen.getByLabelText("Reorder GPT X, or press for options"), { key: "ArrowUp", altKey: true });
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5[low]",
      "openai/gpt-x",
      "openai-codex/gpt-5.6-terra",
    ]);
    onChange.mockClear();
    fireEvent.keyDown(screen.getByLabelText("Reorder GPT X, or press for options"), { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(screen.getByLabelText("Reorder Claude Fable, or press for options"), { key: "ArrowUp", altKey: true });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("remove drops one entry and keeps the rest in order, levels and all", () => {
    const onChange = renderChain();
    fireEvent.click(screen.getByRole("button", { name: "Remove from order: GPT Terra" }));
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5[low]", "openai/gpt-x"]);
  });

  it("draws its own card, and none in a page's card (`flushListClassName`)", () => {
    const { unmount } = render(<ModelRoutingEditor modelList={CHAIN} onChange={vi.fn()} connectedModels={MODELS} />);
    expect(screen.getByRole("list")).toHaveClass("bg-card", "shadow-surface");
    unmount();

    render(<ModelRoutingEditor modelList={CHAIN} onChange={vi.fn()} connectedModels={MODELS} flushListClassName="-mx-4" />);
    const list = screen.getByRole("list");
    expect(list).toHaveClass("border-y");
    expect(list).not.toHaveClass("shadow-surface");
    const fitted = list.closest('[class~="-mx-4"]');
    expect(fitted).not.toBeNull();
    // On a phone a row's controls wrap, so a state badge beside them never runs out of the card.
    expect(fitted).toHaveClass("[&_[data-row-controls]]:flex-wrap");
    expect(fitted?.querySelectorAll("[data-row-controls]")).toHaveLength(3);
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("an empty chain still offers to add the first model", () => {
    render(<ModelRoutingEditor modelList={[]} onChange={vi.fn()} connectedModels={MODELS} label="Default order" addLabel="Add a model" />);
    expect(screen.getByText("No models yet.")).toBeInTheDocument();
    // The list's one add button, under it.
    expect(screen.getAllByRole("button", { name: "Add a model" })).toHaveLength(1);
  });
});
