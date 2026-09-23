/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { TimezonePicker } from "@/components/TimezonePicker";
import { Label } from "@/components/ui/label";
import {
  filterTimeZones,
  formatUtcOffset,
  parseOffsetQuery,
  timeZoneOffsetMinutes,
  timeZoneOptions,
} from "@/lib/timezones";

/**
 * The common timezone picker: search by city, region or offset, the browser's
 * zone first and marked Detected, and a keyboard path through a labelled
 * combobox. The list is read by attribute rather than by role and name: a role
 * sweep over some 420 options is seconds per query (`project-selector.test.tsx`
 * measured the same cost).
 */

beforeAll(() => {
  // cmdk scrolls the highlighted option into view; jsdom has no layout.
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// Mid-January: no daylight saving in the north, so offsets are the winter ones.
const JANUARY = new Date("2026-01-15T12:00:00Z");

function ids(query: string): string[] {
  return filterTimeZones(timeZoneOptions(JANUARY), query).map((option) => option.id);
}

describe("timezone search", () => {
  it("finds a zone by its city, with or without the underscore or accents", () => {
    expect(ids("malta")).toEqual(["Europe/Malta"]);
    expect(ids("new york")).toContain("America/New_York");
    expect(ids("New_York")).toContain("America/New_York");
    expect(ids("são paulo")).toContain("America/Sao_Paulo");
  });

  it("finds zones by region, and every word must match", () => {
    const europe = ids("europe");
    expect(europe).toContain("Europe/Malta");
    expect(europe).not.toContain("America/New_York");
    expect(ids("europe malta")).toEqual(["Europe/Malta"]);
  });

  it("finds zones by their offset now, in the forms people type", () => {
    expect(parseOffsetQuery("+2")).toBe(120);
    expect(parseOffsetQuery("UTC-5")).toBe(-300);
    expect(parseOffsetQuery("gmt+05:30")).toBe(330);
    expect(parseOffsetQuery("+0530")).toBe(330);
    expect(parseOffsetQuery("utc")).toBe(0);
    // A bare number is a place search, and an impossible offset is not one.
    expect(parseOffsetQuery("2")).toBeNull();
    expect(parseOffsetQuery("+15")).toBeNull();

    const plusOne = ids("+1");
    expect(plusOne).toContain("Europe/Malta");
    expect(plusOne).not.toContain("America/New_York");
    const minusFive = ids("UTC-5");
    expect(minusFive).toContain("America/New_York");
    expect(minusFive).not.toContain("Europe/Malta");
    expect(ids("+5:30").length).toBeGreaterThan(0);
    expect(ids("+5:30").every((zone) => timeZoneOffsetMinutes(zone, JANUARY) === 330)).toBe(true);
  });

  it("writes offsets as UTC with hours and minutes", () => {
    expect(formatUtcOffset(120)).toBe("UTC+02:00");
    expect(formatUtcOffset(-210)).toBe("UTC-03:30");
    expect(formatUtcOffset(0)).toBe("UTC+00:00");
  });

  it("lists zones by offset, west to east", () => {
    const offsets = timeZoneOptions(JANUARY).map((option) => option.offsetMinutes);
    expect(offsets.length).toBeGreaterThan(300);
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets);
  });
});

function Harness({ initial, detectedZone, onChange }: {
  initial?: string;
  detectedZone?: string | null;
  onChange?: (zone: string) => void;
}) {
  const [value, setValue] = useState<string | undefined>(initial);
  return (
    <div>
      <Label id="tz-label" htmlFor="tz">Timezone</Label>
      <TimezonePicker
        id="tz"
        aria-labelledby="tz-label"
        value={value}
        detectedZone={detectedZone}
        onChange={(zone) => {
          setValue(zone);
          onChange?.(zone);
        }}
      />
    </div>
  );
}

function listedZones(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-timezone]")).map((el) => el.dataset.timezone ?? "");
}

function searchBox(): HTMLElement {
  return screen.getByRole("combobox", { name: "Search timezones" });
}

describe("TimezonePicker", () => {
  it("is labelled, and names the zone it shows", () => {
    render(<Harness initial="Europe/Malta" detectedZone={null} />);
    const trigger = screen.getByRole("button", { name: /^Timezone Malta, Europe \(UTC\+0[12]:00\)$/ });
    expect(trigger).toHaveAttribute("id", "tz");
  });

  it("puts the browser's own zone first, marked Detected", () => {
    const real = Intl.DateTimeFormat.prototype.resolvedOptions;
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...real.call(this), timeZone: "Pacific/Auckland" };
    });
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /Timezone/ }));

    const zones = listedZones();
    expect(zones[0]).toBe("Pacific/Auckland");
    // Once: it is not repeated in its place further down.
    expect(zones.filter((zone) => zone === "Pacific/Auckland")).toHaveLength(1);
    const first = document.querySelector<HTMLElement>('[data-timezone="Pacific/Auckland"]')!;
    expect(first).toHaveTextContent("Detected");
    expect(first).toHaveTextContent(/UTC\+1[23]:00/);
    expect(document.querySelectorAll("[data-timezone]")[1]).not.toHaveTextContent("Detected");
  });

  it("keeps the detected zone first while a search still matches it", () => {
    render(<Harness detectedZone="Europe/Malta" />);
    fireEvent.click(screen.getByRole("button", { name: /Timezone/ }));
    fireEvent.change(searchBox(), { target: { value: "europe" } });
    const zones = listedZones();
    expect(zones[0]).toBe("Europe/Malta");
    expect(zones.slice(1).every((zone) => zone.startsWith("Europe/"))).toBe(true);
  });

  it("searches by city and by offset, and shows each zone's offset and time", () => {
    render(<Harness detectedZone={null} />);
    fireEvent.click(screen.getByRole("button", { name: /Timezone/ }));

    fireEvent.change(searchBox(), { target: { value: "tokyo" } });
    expect(listedZones()).toEqual(["Asia/Tokyo"]);
    const tokyo = document.querySelector<HTMLElement>('[data-timezone="Asia/Tokyo"]')!;
    expect(tokyo).toHaveTextContent("UTC+09:00");
    expect(tokyo).toHaveTextContent(/\d{1,2}:\d{2}/);

    fireEvent.change(searchBox(), { target: { value: "+9" } });
    const nine = listedZones();
    expect(nine).toContain("Asia/Tokyo");
    expect(nine).toContain("Asia/Seoul");
    expect(nine).not.toContain("Europe/Malta");

    fireEvent.change(searchBox(), { target: { value: "nowhere-at-all" } });
    expect(listedZones()).toEqual([]);
    expect(screen.getByText("No timezone matches that.")).toBeInTheDocument();
  });

  it("chooses from the keyboard, then closes and shows the choice", () => {
    const onChange = vi.fn();
    render(<Harness detectedZone={null} onChange={onChange} />);
    const trigger = screen.getByRole("button", { name: /Timezone/ });
    fireEvent.click(trigger);
    const box = searchBox();
    fireEvent.change(box, { target: { value: "lisbon" } });
    const root = box.closest("[cmdk-root]")!;
    fireEvent.keyDown(root, { key: "ArrowDown" });
    fireEvent.keyDown(root, { key: "Enter" });

    expect(onChange).toHaveBeenCalledWith("Europe/Lisbon");
    expect(screen.queryByRole("combobox", { name: "Search timezones" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Timezone Lisbon, Europe/ })).toBeInTheDocument();
  });

  it("marks the chosen zone in the list for a screen reader", () => {
    render(<Harness initial="Asia/Tokyo" detectedZone={null} />);
    fireEvent.click(screen.getByRole("button", { name: /Timezone/ }));
    fireEvent.change(searchBox(), { target: { value: "tokyo" } });
    const list = screen.getByRole("listbox", { name: "Timezones" });
    expect(within(list).getByRole("option")).toHaveTextContent("(chosen)");
  });
});
