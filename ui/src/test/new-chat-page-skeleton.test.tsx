/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { NewChatPageSkeleton } from "@/components/chat-home/NewChatPageSkeleton";

afterEach(cleanup);

describe("new chat page skeleton", () => {
  it("matches the landing components while leaving the hero copy blank", () => {
    const { container } = render(<NewChatPageSkeleton />);

    expect(screen.getByRole("status", { name: "Loading new chat" })).toBeInTheDocument();
    // The quick-switch agent row is parked, so the skeleton must not reserve
    // for it either -- a strip here would hand off to an empty band.
    expect(container.querySelector('[data-skeleton="agent-strip"]')).not.toBeInTheDocument();
    expect(container.querySelectorAll('[data-skeleton="agent-card"]')).toHaveLength(0);
    expect(container.querySelector('[data-skeleton="composer"]')).toBeInTheDocument();
    expect(container.querySelectorAll('[data-skeleton="prompt-card"]')).toHaveLength(3);
    expect(container.querySelector('[data-skeleton="mobile-quick-actions"]')).toHaveClass("md:hidden");
    // The phone's quick-action row belongs under the greeting, in the block
    // the hero reservation sits in -- not down against the composer. If the
    // landing moves it, this has to move with it.
    const heroBlock = container
      .querySelector('[data-layout-reservation="hero-copy"]')!
      .parentElement!.parentElement!;
    const quickActions = container.querySelector('[data-skeleton="mobile-quick-actions"]')!;
    expect(heroBlock.contains(quickActions)).toBe(true);
    expect(quickActions.nextElementSibling).toBeNull();
    expect(quickActions).not.toHaveClass("mb-9");
    expect(container.querySelector('[data-skeleton="prompt-carousel"]')).toHaveClass("hidden", "md:block");

    const heroReservation = container.querySelector('[data-layout-reservation="hero-copy"]');
    expect(heroReservation).toBeInTheDocument();
    expect(heroReservation).not.toHaveClass("animate-pulse");
    expect(container.querySelector('[data-skeleton="hero-copy"]')).not.toBeInTheDocument();
  });

  it("preserves the main first-paint geometry", () => {
    const { container } = render(<NewChatPageSkeleton />);

    // The hero h1 alone, now that the tagline beneath it is parked: the old
    // reservation carried a 16px gap and a 20px line the page no longer draws.
    expect(container.querySelector('[data-layout-reservation="hero-copy"]')).toHaveClass(
      "h-[31px]",
      "sm:h-[42px]",
    );
    expect(container.querySelector('[data-skeleton="composer"]')).toHaveClass("md:max-w-[795px]");
    const composerShell = container.querySelector('[data-skeleton="composer-shell"]');
    expect(composerShell).toHaveClass(
      "md:min-h-[118px]",
      "md:rounded-[40px]",
    );
    expect(composerShell?.querySelector('[data-skeleton="composer-avatar"]')).toBeInTheDocument();
    expect(composerShell?.querySelectorAll('[data-skeleton="composer-action"]')).toHaveLength(2);
    expect(container.querySelector('[data-skeleton="composer-model"]')).not.toBeInTheDocument();
    expect(container.querySelector('[data-skeleton="composer-effort"]')).not.toBeInTheDocument();
    expect(container.querySelector('[data-skeleton="prompt-carousel"]')?.firstElementChild?.firstElementChild).toHaveClass(
      "h-[58px]",
    );
  });
});
