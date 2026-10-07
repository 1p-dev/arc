import { fireEvent, render, screen } from "@testing-library/react";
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
