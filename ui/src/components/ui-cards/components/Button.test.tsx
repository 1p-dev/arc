import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import Button, { PlainButton } from "./Button";
import { host } from "./test-host";

const approve = { event: { name: "approve", context: { planId: "pro" } } };

describe("Button", () => {
  it("is a native button named by its label, so Enter and Space activate it once through the browser", () => {
    const h = host();
    render(<Button {...h} label="Approve" action={approve} />);
    const button = screen.getByRole("button", { name: "Approve" });
    expect(button.tagName).toBe("BUTTON");
    expect(button).toHaveAttribute("type", "button");
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.keyDown(button, { key: " " });
    expect(h.onAction).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(h.onAction).toHaveBeenCalledTimes(1);
  });

  it("sends the declared event object, context included, on press", () => {
    const h = host();
    render(<Button {...h} label="Approve" action={approve} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(h.onAction).toHaveBeenCalledWith({ name: "approve", context: { planId: "pro" } });
  });

  it("renders the compiled child when the host hands one over", () => {
    render(
      <Button {...host()} action={approve}>
        <span>Compiled label</span>
      </Button>,
    );
    expect(screen.getByRole("button", { name: "Compiled label" })).toBeInTheDocument();
  });

  it("draws the child the host renders under its own prop name", () => {
    render(<Button {...host()} action={approve} child={<span>Child prop</span>} />);
    expect(screen.getByRole("button", { name: "Child prop" })).toBeInTheDocument();
  });

  it("names an icon-only button from its icon", () => {
    render(<Button {...host()} icon="arrow-right" action={approve} />);
    expect(screen.getByRole("button", { name: "Arrow right" })).toBeInTheDocument();
  });

  it("is busy and disabled while busy, and sends nothing", () => {
    const h = host();
    render(<Button {...h} label="Connect" action={approve} busy />);
    const button = screen.getByRole("button", { name: "Connect" });
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(h.onAction).not.toHaveBeenCalled();
    expect(button.querySelector(".uc-spin")).not.toBeNull();
  });

  it("shows the spinner while the host sends its own press, and only its own", () => {
    render(
      <div>
        <Button {...host({ sending: "approve", readOnly: true })} label="Approve" action={approve} variant="primary" />
        <Button {...host({ sending: "approve", readOnly: true })} label="Suggest changes" action={{ event: { name: "revise" } }} />
      </div>,
    );
    expect(screen.getByRole("button", { name: "Approve" })).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Suggest changes" })).not.toHaveAttribute("aria-busy");
    expect(screen.getByRole("button", { name: "Suggest changes" })).toBeDisabled();
  });

  it("keeps the label and shows no spinner when a busy card is not live", () => {
    render(<Button {...host({ live: false })} label="Connect" action={approve} busy />);
    const button = screen.getByRole("button", { name: "Connect" });
    expect(button).toBeDisabled();
    expect(button).not.toHaveAttribute("aria-busy");
    expect(button.querySelector(".uc-spin")).toBeNull();
  });

  it("is disabled when the card is read only", () => {
    const h = host({ readOnly: true });
    render(<Button {...h} label="Approve" action={approve} />);
    const button = screen.getByRole("button", { name: "Approve" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(h.onAction).not.toHaveBeenCalled();
  });

  it("is disabled by a failing check and carries its message", () => {
    render(<Button {...host()} label="Send" action={approve} checks={[{ ok: true, message: "fine" }, { ok: false, message: "Pick a plan first" }]} />);
    const button = screen.getByRole("button", { name: "Send" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", "Pick a plan first");
  });

  it("carries variant, tone and the done state as data attributes", () => {
    render(<Button {...host()} label="Done" action={approve} variant="primary" tone="success" done />);
    const button = screen.getByRole("button", { name: "Done" });
    expect(button).toHaveAttribute("data-variant", "primary");
    expect(button).toHaveAttribute("data-tone", "success");
    expect(button).toHaveAttribute("data-done", "true");
    expect(button).toBeDisabled();
  });

  it("turns into Done when its action answered the card, and leaves when another one did", () => {
    const { rerender } = render(<Button {...host({ answered: "approve" })} label="Approve" action={approve} variant="primary" />);
    const done = screen.getByRole("button", { name: "Done" });
    expect(done).toHaveAttribute("data-done", "true");
    expect(done).toBeDisabled();
    expect(screen.queryByText("Approve")).toBeNull();
    rerender(<Button {...host({ answered: "revise" })} label="Approve" action={approve} variant="primary" />);
    return waitFor(() => expect(screen.queryByRole("button")).toBeNull());
  });

  it("turns into its doneLabel in place of Done when its action answered the card, and shows its own label until then", () => {
    const { rerender } = render(<Button {...host()} label="Send" doneLabel="Sent" action={approve} variant="primary" />);
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(screen.queryByText("Sent")).toBeNull();
    rerender(<Button {...host({ answered: "approve" })} label="Send" doneLabel="Sent" action={approve} variant="primary" />);
    const sent = screen.getByRole("button", { name: "Sent" });
    expect(sent).toHaveAttribute("data-done", "true");
    expect(sent).toBeDisabled();
    expect(screen.queryByText("Done")).toBeNull();
  });

  it("in a row of two, the answering one turns into Done and the other fades out", async () => {
    const revise = { event: { name: "revise" } };
    const pair = (answered?: string) => (
      <div>
        <Button {...host({ answered })} label="Suggest changes" action={revise} />
        <Button {...host({ answered })} label="Approve" action={approve} variant="primary" />
      </div>
    );
    const { rerender } = render(pair());
    expect(screen.getAllByRole("button")).toHaveLength(2);
    rerender(pair("approve"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Suggest changes" })).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "Done" })).toBeDisabled());
  });

  it("leaves no button behind when the answer cannot be named, and draws none on a card already answered at load", () => {
    render(<Button {...host({ answered: true })} label="Approve" action={approve} variant="primary" />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("falls back to the default variant for a value outside the enum", () => {
    render(<Button {...host()} label="X" action={approve} variant={"marquee" as never} />);
    expect(screen.getByRole("button", { name: "X" })).toHaveAttribute("data-variant", "default");
  });
});

describe("PlainButton", () => {
  it("is a plain native button that flows with its label and icons", () => {
    const onClick = vi.fn();
    render(<PlainButton label="Menu" icon="utensils" iconEnd="arrow-right" onClick={onClick} size="sm" />);
    const button = screen.getByRole("button", { name: "Menu" });
    expect(button).toHaveAttribute("type", "button");
    expect(button).toHaveAttribute("data-size", "sm");
    expect(button.querySelectorAll("svg")).toHaveLength(2);
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("names an icon-only plain button from the icon", () => {
    render(<PlainButton icon="x" />);
    expect(screen.getByRole("button", { name: "X" })).toBeInTheDocument();
  });
});
