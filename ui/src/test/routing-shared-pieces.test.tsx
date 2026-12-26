/** @vitest-environment jsdom */

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { BillingChip } from "@/components/routing-list/BillingChip";
import { BillingConfirmDialog } from "@/components/routing-list/BillingConfirmDialog";
import { EffortButton } from "@/components/routing-list/EffortButton";
import { TestButton, TestResult } from "@/components/routing-list/TestControl";
import { testAnswered } from "@/components/routing-list/test-state";
import { BILLING_LABELS, BILLING_PHRASES, billingCanCost } from "@/lib/billingPhrase";
import type { ModelEffortSpec } from "@/monitors/hooks";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

const SPEC: ModelEffortSpec = { levels: ["low", "medium", "high"], native: "medium", default: "medium" };

describe("the billing phrase", () => {
  it("has the five phrases of section 05, and only per use and plan-but-extra can add to a bill", () => {
    expect(BILLING_PHRASES.map((p) => BILLING_LABELS[p])).toEqual([
      "In your plan",
      "Included",
      "Free",
      "Pay per use",
      "Plan, can cost extra",
    ]);
    expect(BILLING_PHRASES.filter((p) => billingCanCost(p))).toEqual(["pay_per_use", "plan_can_cost_extra"]);
  });

  it("the chip carries the phrase and says whether it can bill; with none it draws nothing", () => {
    const { container, rerender } = render(<BillingChip phrase="pay_per_use" />);
    expect(screen.getByText("Pay per use")).toHaveAttribute("data-billing", "pay_per_use");
    rerender(<BillingChip phrase={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("the dialog for anything that can bill", () => {
  it("names who bills and what it will be used for, in counts, and writes only on the yes", () => {
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <BillingConfirmDialog
        open
        onOpenChange={onOpenChange}
        biller="OpenAI"
        phrase="pay_per_use"
        uses={[{ label: "Spoken replies" }, { label: "models", count: 31 }]}
        onConfirm={onConfirm}
      />,
    );
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText(/OpenAI bills for this/)).toBeInTheDocument();
    expect(within(dialog).getByText("Spoken replies, 31 models")).toBeInTheDocument();
    expect(within(dialog).getByText("Pay per use")).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it for when I pick it" }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Use it automatically" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe("the dialog's words for a use of its own", () => {
  it("says what the caller gave in the title, the first and last paragraph and the No button, and keeps the rest", () => {
    const onConfirm = vi.fn();
    render(
      <BillingConfirmDialog
        open
        onOpenChange={() => {}}
        biller="OpenAI"
        phrase="pay_per_use"
        uses={[{ label: "Work key, in Codex's accounts" }]}
        confirmLabel="Add to Codex"
        copy={{ title: "Let Codex use this account by itself?", intro: "OpenAI bills for this. Arc may use it.", cancelLabel: "Not now" }}
        onConfirm={onConfirm}
      />,
    );
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("Let Codex use this account by itself?")).toBeInTheDocument();
    expect(within(dialog).getByText("OpenAI bills for this. Arc may use it.")).toBeInTheDocument();
    expect(within(dialog).queryByText(/Arc may use it without asking/)).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Not now" })).toBeInTheDocument();
    // The last paragraph was not given, so it keeps the default.
    expect(within(dialog).getByText(/What is already charged stays charged\./)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to Codex" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe("the Test control", () => {
  it("is one quiet button that shows busy while it runs, keeps its word, and announces the answer", () => {
    const onTest = vi.fn();
    const { rerender } = render(<TestButton label="Test Jev, TypeSafe" onTest={onTest} />);
    const button = screen.getByRole("button", { name: "Test Jev, TypeSafe" });
    expect(button).toHaveTextContent("Test");
    fireEvent.click(button);
    expect(onTest).toHaveBeenCalledTimes(1);
    rerender(<TestButton label="Test Jev, TypeSafe" state={{ status: "testing" }} onTest={onTest} />);
    expect(screen.getByRole("button", { name: "Test Jev, TypeSafe" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Test Jev, TypeSafe" })).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Test Jev, TypeSafe" })).toHaveTextContent("Test");
    rerender(<TestButton label="Test Jev, TypeSafe" state={{ status: "ok", model: "jev-1.13", latencyMs: 412 }} onTest={onTest} />);
    expect(screen.getByText("Test passed: jev-1.13, 412 ms")).toHaveClass("sr-only");
  });

  it("puts a pass and a failure on the status line, and nothing for a test that has not answered", () => {
    expect(testAnswered(undefined)).toBe(false);
    expect(testAnswered({ status: "testing" })).toBe(false);
    const { rerender } = render(<TestResult state={{ status: "ok", model: "jev-1.13", latencyMs: 412 }} />);
    expect(screen.getByText(/jev-1\.13/)).toHaveTextContent("jev-1.13 · 412ms");
    rerender(<TestResult state={{ status: "fail", title: "Key rejected", message: "401 from the provider" }} />);
    expect(screen.getByText("Key rejected")).toBeInTheDocument();
    expect(screen.getByText(/401 from the provider/)).toBeInTheDocument();
  });
});

describe("the effort button", () => {
  it("shows the level, opens the chat picker's control and applies a pick at once", async () => {
    const onChange = vi.fn();
    render(<EffortButton modelName="Claude Sonnet" spec={SPEC} level="medium" onChange={onChange} />);
    const button = screen.getByRole("button", { name: "Effort for Claude Sonnet: Medium" });
    fireEvent.click(button);
    const group = await screen.findByRole("radiogroup", { name: "Effort for Claude Sonnet" });
    fireEvent.click(within(group).getByRole("radio", { name: /^High/ }));
    expect(onChange).toHaveBeenCalledWith("high");
  });

  it("'Use the default' clears the level, and a row on the default says so", async () => {
    const onChange = vi.fn();
    const { rerender } = render(<EffortButton modelName="GPT-5" spec={SPEC} level="high" onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Effort for GPT-5: High" }));
    fireEvent.click(await screen.findByRole("button", { name: "Use the default" }));
    expect(onChange).toHaveBeenCalledWith(null);
    rerender(<EffortButton modelName="GPT-5" spec={SPEC} level={null} onChange={onChange} />);
    expect(screen.getByRole("button", { name: "Effort for GPT-5: Default" })).toBeInTheDocument();
  });

  it("shows a saved level the model does not offer as saved, never Default, with the level it runs at", async () => {
    const onChange = vi.fn();
    render(<EffortButton modelName="Mini" spec={{ levels: ["low", "high"], native: "low", default: "low" }} level="max" onChange={onChange} />);
    const button = screen.getByRole("button", { name: "Effort for Mini: Max, runs at High" });
    expect(screen.queryByRole("button", { name: /Effort for Mini: Default/ })).toBeNull();
    expect(screen.getByText("runs at High")).toBeInTheDocument();
    // The control opens on the level in force, and "Use the default" can take the saved level away.
    fireEvent.click(button);
    const group = await screen.findByRole("radiogroup", { name: "Effort for Mini" });
    expect(within(group).getByRole("radio", { name: /^High/ })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Use the default" }));
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("offers only the levels the model has, and has nothing to press for a model with none", async () => {
    const onChange = vi.fn();
    const { rerender } = render(<EffortButton modelName="Mini" spec={{ levels: ["low", "high"], native: "low", default: "low" }} level={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: /Effort for Mini/ }));
    const group = await screen.findByRole("radiogroup");
    expect(within(group).getAllByRole("radio").map((r) => r.getAttribute("data-level"))).toEqual(["low", "high"]);
    rerender(<EffortButton modelName="Plain" spec={{ levels: ["off"], native: "off", default: "off" }} level={null} onChange={onChange} />);
    expect(screen.getByRole("button", { name: "Effort for Plain: Default" })).toBeDisabled();
  });
});
