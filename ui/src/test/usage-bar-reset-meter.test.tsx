/** @vitest-environment jsdom */

/**
 * The usage meter's "Resets in ..." label -- the third of four duration
 * formatters the operator caught, and the one they were still seeing "1d" from
 * after the other two were fixed.
 *
 * It also carries the hover the operator asked for: "the hover should be on the
 * whole bar and title of the section - not just the date".
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { UsageBar, formatResetTime } from "@/components/UsageBar";
import { formatLocalDayTime, formatLocalInstant } from "@/lib/duration";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = 1_700_000_000_000;

afterEach(cleanup);

describe("formatResetTime", () => {
  // What the operator was looking at: a weekly window reading "Resets in 1d"
  // for twenty-three more hours.
  it("keeps hours inside two days", () => {
    expect(formatResetTime(NOW + 32 * HOUR, NOW)).toBe("Resets in 1d 8h");
    expect(formatResetTime(NOW + DAY, NOW)).toBe("Resets in 1d 0h");
  });

  it("collapses to days beyond two", () => {
    expect(formatResetTime(NOW + 5 * DAY + 19 * HOUR, NOW)).toBe("Resets in 5d");
  });

  it("shows hours and minutes close in", () => {
    expect(formatResetTime(NOW + 23 * HOUR, NOW)).toBe("Resets in 23h");
    expect(formatResetTime(NOW + 90 * 60_000, NOW)).toBe("Resets in 1h 30m");
  });

  // A window that has rolled over says so, rather than counting backwards.
  it("says Now once the window has rolled", () => {
    expect(formatResetTime(NOW - 1, NOW)).toBe("Now");
  });
});

describe("the hover reaches the whole meter", () => {
  it("puts the absolute local time on the bar and on its label, not only the date line", () => {
    // A LIVE instant, not the fixed NOW the pure-function tests use: the
    // component reads the real clock through the shared tick, so a 2023-based
    // fixture is simply in the past and the label renders "Now". The pure
    // formatter is tested against a fixed pair above; this one has to live in
    // the same time as the component.
    const resetAt = Date.now() + 32 * HOUR;
    const expected = formatLocalInstant(resetAt);

    render(<UsageBar label="Week" percent={40} resetAt={resetAt} />);

    // The bar itself -- the thing the eye is already on.
    expect(screen.getByRole("meter")).toHaveAttribute("title", expected);
    // The section's label, which is what the operator called the title.
    expect(screen.getByText("Week")).toHaveAttribute("title", expected);
    // ...and still the relative line, so no hover target lost one it had.
    expect(screen.getByText(/Resets in/)).toHaveAttribute("title", expected);
  });

  it("offers no title when the payload carries no reset instant", () => {
    render(<UsageBar label="Week" percent={40} />);

    expect(screen.getByRole("meter")).not.toHaveAttribute("title");
  });
});

describe("the reset line says when, and never moves the layout", () => {
  it("puts the renewal day and time after the countdown", () => {
    // Operator, 2026-09-18: "where it says the time till expire also put
    // (Thu 8.00am) etc after it ... the day/time when it renews".
    const resetAt = Date.now() + 32 * HOUR;
    const { container } = render(<UsageBar label="Week" percent={40} resetAt={resetAt} />);
    const line = container.querySelector("[data-usage-reset-line]") as HTMLElement;
    expect(line.textContent).toMatch(/^Resets in 1d 8h \(/);
    expect(line.textContent).toContain(`(${formatLocalDayTime(resetAt)})`);
  });

  it("says Now without a day once the window has rolled", () => {
    const { container } = render(<UsageBar label="Week" percent={40} resetAt={Date.now() - 1000} />);
    expect((container.querySelector("[data-usage-reset-line]") as HTMLElement).textContent).toBe("Now");
  });

  it("keeps the line's height when there is nothing to put on it", () => {
    // A meter with no reset instant used to be a line shorter than its
    // neighbours, so the rows below it jumped when the payload filled in.
    const { container } = render(<UsageBar label="Week" percent={40} />);
    const line = container.querySelector("[data-usage-reset-line]") as HTMLElement;
    expect(line).not.toBeNull();
    expect(line.textContent).toBe("");
    expect(line.className).toContain("min-h-4");
    expect(line).not.toHaveAttribute("title");
  });
});

describe("a usage bar that reads what is left", () => {
  // Frank, 26 Nov 2026, on the Google Antigravity account: "99%" on its Gemini week means 99% left, so the figure,
  // the fill and what a screen reader hears all say "left"; the colour still warns by what is used.
  it("says and fills what is left, coloured by what is used", () => {
    render(<UsageBar label="Week" percent={1} reads="left" />);
    const meter = screen.getByRole("meter");
    expect(screen.getByText("99% left")).toBeInTheDocument();
    expect(meter).toHaveAttribute("aria-label", "Week: 99% left");
    expect(meter).toHaveAttribute("aria-valuenow", "99");
    const fill = meter.firstElementChild as HTMLElement;
    expect(fill.style.width).toBe("99%");
    expect(fill.className).toContain("bg-primary");
  });

  it("is red when little is left", () => {
    render(<UsageBar label="Week" percent={95} reads="left" />);
    const fill = screen.getByRole("meter").firstElementChild as HTMLElement;
    expect(screen.getByText("5% left")).toBeInTheDocument();
    expect(fill.style.width).toBe("5%");
    expect(fill.className).toContain("bg-destructive");
  });

  it("leaves the other bars reading what is used", () => {
    render(<UsageBar label="Week" percent={41} />);
    expect(screen.getByText("41%")).toBeInTheDocument();
    expect(screen.getByRole("meter")).toHaveAttribute("aria-label", "Week: 41% used");
  });
});
