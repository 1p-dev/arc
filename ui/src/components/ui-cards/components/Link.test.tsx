import { fireEvent, render, screen } from "@testing-library/react";
import Link from "./Link";
import { isAllowedLinkHref } from "./link-policy";
import { host } from "./test-host";

describe("Link", () => {
  it("renders an https href as a link in a new tab with noopener", () => {
    render(<Link {...host()} href="https://example.com/menu" label="Open site" />);
    const link = screen.getByRole("link", { name: "Open site" });
    expect(link).toHaveAttribute("href", "https://example.com/menu");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("renders a mailto href as a link and falls back to the address as the label", () => {
    render(<Link {...host()} href="mailto:hello@example.com" />);
    expect(screen.getByRole("link", { name: "mailto:hello@example.com" })).toBeInTheDocument();
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,hi",
    "vbscript:x",
    "http://example.com",
    "ftp://x",
    "//evil",
    "example.com",
    "https:evil.example",
    "https:../../settings",
    "https:/settings",
    "https:\\\\evil.example",
  ])(
    "renders %s as text, never as a link",
    (href) => {
      render(<Link {...host()} href={href} label="Click" />);
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.getByText("Click").tagName).toBe("SPAN");
    },
  );

  it("draws nothing without an address, whatever its words: a bound link the item does not carry is not dead words", () => {
    // The rows-that-open recipe's Menu and Call for a hotel with no menu or phone (lane cards-recipe-fixes).
    for (const href of [undefined, "", "   "]) {
      const { container, unmount } = render(<Link {...host()} href={href as unknown as string} label="Menu" icon="utensils" />);
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  it("opens a page in Player One in the same tab, with no external icon", () => {
    render(<Link {...host()} href="/chat/agent/main/aa/0ec54be2" label="Open chat" />);
    const link = screen.getByRole("link", { name: "Open chat" });
    expect(link).toHaveAttribute("href", "/chat/agent/main/aa/0ec54be2");
    expect(link).not.toHaveAttribute("target");
    expect(link.querySelector("svg")).toBeNull();
  });

  it("lets the anchor navigate itself when the host gives no opener", () => {
    render(<Link {...host()} href="https://example.com/x" label="Go" openLink={undefined} />);
    const event = fireEvent.click(screen.getByRole("link", { name: "Go" }));
    expect(event).toBe(true);
  });

  it("hands the navigation to the host's opener when it provides one", () => {
    const openLink = vi.fn();
    render(<Link {...host()} href="https://example.com/x" label="Go" openLink={openLink} />);
    const link = screen.getByRole("link", { name: "Go" });
    const event = fireEvent.click(link);
    expect(openLink).toHaveBeenCalledWith("https://example.com/x");
    expect(event).toBe(false);
  });

  it("renders a call to a phone number as a link, and a tel: that is not a number as text (DECISIONS 67)", () => {
    const { unmount } = render(<Link {...host()} href="tel:+44 20 7946 0000" label="Call" icon="phone" />);
    expect(screen.getByRole("link", { name: "Call" })).toHaveAttribute("href", "tel:+44 20 7946 0000");
    unmount();
    render(<Link {...host()} href="tel:javascript:alert(1)" label="Call" />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("Call")).toBeInTheDocument();
    expect(isAllowedLinkHref("tel:+1 555 0100")).toBe(true);
    expect(isAllowedLinkHref("tel:")).toBe(false);
  });

  it("holds the allow-list to https and mailto with a parsable URL", () => {
    expect(isAllowedLinkHref("https://example.com")).toBe(true);
    expect(isAllowedLinkHref("HTTPS://EXAMPLE.COM/a?b=c")).toBe(true);
    expect(isAllowedLinkHref("mailto:a@b.c")).toBe(true);
    expect(isAllowedLinkHref("https://")).toBe(false);
    expect(isAllowedLinkHref("javascript:void(0)")).toBe(false);
    expect(isAllowedLinkHref(" https://example.com ")).toBe(true);
    expect(isAllowedLinkHref(42)).toBe(false);
    expect(isAllowedLinkHref("https://" + "a".repeat(2048))).toBe(false);
  });
});
