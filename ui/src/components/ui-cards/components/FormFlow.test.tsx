import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import ConfirmField from "./ConfirmField";
import FormFlow from "./FormFlow";
import KeyValueField from "./KeyValueField";
import { host } from "./test-host-b";

const submit = { event: { name: "submit", context: { form: "stripe" } } };

describe("FormFlow", () => {
  it("keeps the footer in the third grid row across steps; only the body is measured", () => {
    const h = host("f");
    const { container } = render(
      <FormFlow {...h} action={submit} title="Connect Stripe">
        <div>Step one</div>
        <div>Step two</div>
        <div>Step three</div>
      </FormFlow>,
    );
    const grid = container.querySelector(".uc-form") as HTMLElement;
    expect(grid.children).toHaveLength(3);
    const footer = grid.children[2];
    const body = grid.children[1];
    expect(body.classList.contains("uc-measured")).toBe(true);
    expect(footer.classList.contains("uc-form-foot")).toBe(true);
    expect((footer as HTMLElement).style.height).toBe("");
    expect(screen.getByText("Step 1 of 3")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByText("Step 2 of 3")).toBeInTheDocument();
    expect(grid.children[2]).toBe(footer);
    expect(grid.children[1]).toBe(body);
    expect(grid.children).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText("Step 1 of 3")).toBeInTheDocument();
    expect(grid.children[2]).toBe(footer);
  });

  it("opens on its last step when drawn answered, and on the first while open", () => {
    const steps = [<div key="1">Step one</div>, <div key="2">Step two</div>, <div key="3">Step three</div>];
    const { unmount } = render(
      <FormFlow {...host("f")} action={submit} title="Connect Stripe" answered="submit">
        {steps}
      </FormFlow>,
    );
    expect(screen.getByText("Step 3 of 3")).toBeInTheDocument();
    expect(screen.getByText("Step three")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
    unmount();

    const { rerender } = render(
      <FormFlow {...host("f")} action={submit} title="Connect Stripe">
        {steps}
      </FormFlow>,
    );
    expect(screen.getByText("Step 1 of 3")).toBeInTheDocument();
    // Answered while open (the person submitted from the last step, or the agent closed it): it stays where it is.
    rerender(
      <FormFlow {...host("f")} action={submit} title="Connect Stripe" answered={true}>
        {steps}
      </FormFlow>,
    );
    expect(screen.getByText("Step 1 of 3")).toBeInTheDocument();
  });

  it("submit flushes the fields and emits every field's value in the action context", () => {
    const h = host("f");
    render(
      <FormFlow {...h} action={submit} submitLabel="Connect">
        <div>
          <ConfirmField {...host("ok")} label="Use the company card?" />
          <KeyValueField {...host("env")} label="Settings" keys={["HOST"]} />
        </div>
      </FormFlow>,
    );
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    fireEvent.change(screen.getByRole("textbox", { name: "HOST" }), { target: { value: "example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(h.onAction).toHaveBeenCalledTimes(1);
    expect(h.onAction).toHaveBeenCalledWith({ name: "submit", context: { form: "stripe", values: { ok: true, env: { HOST: "example.com" } } } });
  });

  // The submit stays pressable: a press held back by a field sends nothing and
  // takes the person to that field (a disabled button could not say which one,
  // nor reach a field on another step or in another tab).
  it("renders a field's failing checks and holds the submit while one fails", async () => {
    const h = host("f");
    const { rerender } = render(
      <FormFlow {...h} action={submit}>
        <ConfirmField {...host("ok")} label="Sure?" value={true} checks={[{ ok: false, message: "Tick the box first" }, { ok: true, message: "Fine" }]} />
      </FormFlow>,
    );
    expect(screen.getByText("Tick the box first")).toBeInTheDocument();
    expect(screen.queryByText("Fine")).toBeNull();
    const button = screen.getByRole("button", { name: "Send" });
    fireEvent.click(button);
    expect(h.onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("radio", { name: "Yes" })).toHaveFocus());
    rerender(
      <FormFlow {...h} action={submit}>
        <ConfirmField {...host("ok")} label="Sure?" value={true} checks={[{ ok: true, message: "Tick the box first" }]} />
      </FormFlow>,
    );
    expect(screen.queryByText("Tick the box first")).toBeNull();
    fireEvent.click(button);
    expect(h.onAction).toHaveBeenCalledWith({ name: "submit", context: { form: "stripe", values: { ok: true } } });
  });

  it("a required field with no value holds the submit until it is filled", async () => {
    const h = host("f");
    render(
      <FormFlow {...h} action={submit}>
        <ConfirmField {...host("ok")} label="Sure?" required />
      </FormFlow>,
    );
    const button = screen.getByRole("button", { name: "Send" });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(h.onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("radio", { name: "Yes" })).toHaveFocus());
    fireEvent.click(screen.getByRole("radio", { name: "No" }));
    fireEvent.click(button);
    expect(h.onAction).toHaveBeenCalledWith({ name: "submit", context: { form: "stripe", values: { ok: false } } });
  });

  it("keyboard: Enter pages then submits, Escape skips, arrows page outside a text input", async () => {
    const h = host("f");
    render(
      <FormFlow {...h} action={submit} allowSkip>
        <div>
          <input aria-label="Account" />
        </div>
        <div>
          <p tabIndex={0}>Review</p>
        </div>
      </FormFlow>,
    );
    const form = screen.getByRole("form");
    const input = screen.getByRole("textbox", { name: "Account" });
    fireEvent.keyDown(input, { key: "ArrowRight" });
    expect(form).toHaveAttribute("data-step", "0");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(form).toHaveAttribute("data-step", "1");
    const review = screen.getByText("Review");
    fireEvent.keyDown(review, { key: "ArrowLeft" });
    expect(form).toHaveAttribute("data-step", "0");
    await waitFor(() => expect(screen.getAllByRole("textbox", { name: "Account" })).toHaveLength(1));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Account" }), { key: "ArrowRight" });
    expect(form).toHaveAttribute("data-step", "0");
    fireEvent.keyDown(form, { key: "ArrowRight" });
    expect(form).toHaveAttribute("data-step", "1");
    await waitFor(() => expect(screen.getAllByText("Review")).toHaveLength(1));
    fireEvent.keyDown(screen.getByText("Review"), { key: "Enter" });
    expect(h.onAction).toHaveBeenLastCalledWith({ name: "submit", context: { form: "stripe", values: {} } });
    fireEvent.keyDown(form, { key: "Escape" });
    expect(h.onAction).toHaveBeenLastCalledWith({ name: "submit", context: { form: "stripe", skipped: true } });
  });

  it("Enter on a button inside the form leaves the button to act", () => {
    const h = host("f");
    const inner = vi.fn();
    render(
      <FormFlow {...h} action={submit}>
        <button type="button" onClick={inner}>
          Inner
        </button>
      </FormFlow>,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Inner" }), { key: "Enter" });
    expect(h.onAction).not.toHaveBeenCalled();
  });

  it("autoSubmit submits on the one single-click field's pick", async () => {
    const h = host("f");
    render(
      <FormFlow {...h} action={submit} autoSubmit>
        <ConfirmField {...host("ok")} label="Go ahead?" />
      </FormFlow>,
    );
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    await waitFor(() => expect(h.onAction).toHaveBeenCalledWith({ name: "submit", context: { form: "stripe", values: { ok: true } } }));
  });

  it("draws Back with a chevron and Continue with an arrow, as the demo", () => {
    render(
      <FormFlow {...host("f")} action={submit}>
        <KeyValueField {...host("env")} label="Settings" keys={["HOST"]} />
        <KeyValueField {...host("env2")} label="More" keys={["PORT"]} />
      </FormFlow>,
    );
    expect(screen.getByRole("button", { name: "Back" }).querySelector("svg.lucide-chevron-left")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Continue" }).querySelector(".uc-btn-end svg.lucide-arrow-right")).not.toBeNull();
  });

  it("answered locks the form: fields read back, Back and Skip gone, the primary Done, no submit", () => {
    const h = host("f", { answered: "submit" });
    render(
      <FormFlow {...h} action={submit} allowSkip>
        <KeyValueField {...host("env")} label="Settings" keys={["HOST"]} />
        <KeyValueField {...host("env2")} label="More" keys={["PORT"]} value={{ PORT: "8080" }} />
      </FormFlow>,
    );
    // Drawn answered, it opens on the step it was submitted from, its field reading back what was sent.
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("PORT: 8080")).toHaveClass("uc-field-answer");
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change answer" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("form"), { key: "Enter" });
    expect(h.onAction).not.toHaveBeenCalled();
  });
});

/**
 * The last step is the form's submit (planning/ui-cards/lanes/fixes-4.md, fault 4). The weekly report card in chat
 * 5029f8d8 on mai was a one-step form whose one button said "Continue": a person could not tell that pressing it sent
 * the form. On the last step, and so on a one-step form, the primary carries the submit label: the one the card gives,
 * or "Send" when it gives none; "Continue" is only ever the word for moving to a next step.
 */
describe("the last step is the form's submit", () => {
  it("a one-step form's button is the submit: it says Send, or the card's own submit label, and sends the form", () => {
    const h = host("report");
    const { unmount } = render(
      <FormFlow {...h} action={submit} title="Weekly report">
        <div>Who does the report go to?</div>
      </FormFlow>,
    );
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(h.onAction).toHaveBeenCalledWith({ name: "submit", context: { form: "stripe", values: {} } });
    unmount();

    render(
      <FormFlow {...host("report")} action={submit} title="Weekly report" submitLabel="Set up the report">
        <div>Who does the report go to?</div>
      </FormFlow>,
    );
    expect(screen.getByRole("button", { name: "Set up the report" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("a form in steps says Continue until its last step, and the submit label there", () => {
    const h = host("f");
    const { unmount } = render(
      <FormFlow {...h} action={submit} title="Connect Stripe">
        <div>Account</div>
        <div>Keys</div>
      </FormFlow>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByText("Step 2 of 2")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(h.onAction).toHaveBeenCalledTimes(1);
    expect(h.onAction.mock.calls[0][0]).toMatchObject({ name: "submit" });
    unmount();

    render(
      <FormFlow {...host("f")} action={submit} title="Connect Stripe" submitLabel="Connect">
        <div>Account</div>
        <div>Keys</div>
      </FormFlow>,
    );
    expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByRole("button", { name: "Connect" })).toBeInTheDocument();
  });
});
