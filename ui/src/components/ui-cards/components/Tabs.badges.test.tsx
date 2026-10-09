import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import Tabs from "./Tabs";
import { host } from "./test-host";

/**
 * A badge per tab (DECISIONS 67): the demo's week tiles, a status pill under each tab's title, drawn inside the
 * segmented track so its thumb and its labels behave as before.
 */

const WEEKS = [
  { title: "This week · Sep 21 to 27", badge: { label: "Scheduled", tone: "success" } },
  { title: "Next week · Sep 28 to Oct 4", badge: { label: "Ready for you", tone: "info" } },
  { title: "Week after · Oct 5 to 11", badge: { label: "Planning", tone: "neutral" } },
];

const pillsOf = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".uc-track-item .uc-badge")];

describe("Tabs with a badge per tab", () => {
  it("draws each pill under its tab's title inside the tab, in its tone, and marks the tabs as badged", () => {
    const { container } = render(
      <Tabs {...host()} tabs={WEEKS} accessibility={{ label: "Week" }}>
        <p>Plan one</p>
        <p>Plan two</p>
        <p>Plan three</p>
      </Tabs>,
    );
    expect(container.querySelector('[data-view="Tabs"]')).toHaveAttribute("data-badges", "true");
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => [...tab.children].map((part) => part.className.includes("uc-badge") ? `pill:${part.getAttribute("data-tone")}` : part.className))).toEqual([
      ["uc-track-label", "pill:success"],
      ["uc-track-label", "pill:info"],
      ["uc-track-label", "pill:neutral"],
    ]);
    // A tab is named by its title and its pill, so a screen reader hears the week's state with it.
    expect(tabs.map((tab) => tab.textContent)).toEqual(["This week · Sep 21 to 27Scheduled", "Next week · Sep 28 to Oct 4Ready for you", "Week after · Oct 5 to 11Planning"]);
    // The pills are inside the track's scrolling row, so they move and clip with it.
    expect(pillsOf(container).every((pill) => pill.closest(".uc-track-row") !== null)).toBe(true);
    // A pill is display only: it never pulses on a tab.
    expect(pillsOf(container).some((pill) => pill.hasAttribute("data-pulse") || pill.hasAttribute("data-busy"))).toBe(false);
  });

  it("keeps the track's thumb, its keyboard and its panels", async () => {
    const { container } = render(
      <Tabs {...host()} tabs={WEEKS}>
        <p>Plan one</p>
        <p>Plan two</p>
        <p>Plan three</p>
      </Tabs>,
    );
    expect(container.querySelector(".uc-track-row > .uc-track-thumb, .uc-track-row > span[aria-hidden]")).not.toBeNull();
    const tabs = screen.getAllByRole("tab");
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    await waitFor(() => expect(tabs[1]).toHaveFocus());
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(screen.getByRole("tabpanel")).toHaveTextContent("Plan two"));
  });

  it("reads a bare string as the pill's label, and draws no pill for an empty or missing one; tabs with none are not badged", () => {
    const { container, rerender } = render(<Tabs {...host()} tabs={[{ title: "A", badge: "Live" }, { title: "B", badge: { label: "  " } }, { title: "C", badge: null }, { title: "D" }]} />);
    expect(pillsOf(container).map((pill) => [pill.textContent, pill.getAttribute("data-tone")])).toEqual([["Live", "neutral"]]);
    rerender(<Tabs {...host()} tabs={[{ title: "A" }, { title: "B", badge: { label: "" } }]} />);
    expect(pillsOf(container)).toHaveLength(0);
    expect(container.querySelector('[data-view="Tabs"]')).not.toHaveAttribute("data-badges");
  });

  it("draws an unknown tone or odd label as words in the neutral tone, never as markup", () => {
    const { container } = render(<Tabs {...host()} tabs={[{ title: "A", badge: { label: "<b>Live</b>", tone: "glowing" } }, { title: "B", badge: { label: 42 } as never }]} />);
    const pills = pillsOf(container);
    expect(pills.map((pill) => [pill.textContent, pill.getAttribute("data-tone")])).toEqual([["<b>Live</b>", "neutral"]]);
    expect(container.querySelector("b")).toBeNull();
  });
});

describe("Tabs with a badge per tab through the real surface", () => {
  const spec = {
    version: A2UI_VERSION,
    root: "root",
    components: [
      {
        id: "root",
        component: "Tabs",
        tabs: [
          { title: "This week", child: "a", badge: { label: "Scheduled", tone: "success" } },
          { title: "Next week", child: "b", badge: { path: "/weeks/1/badge" } },
        ],
      },
      { id: "a", component: "Text", text: "Back to school bakes" },
      { id: "b", component: "Text", text: "Autumn on the counter" },
    ],
  } as CardSpec;
  const record = (data: Record<string, unknown>, revision: number): CardRecord => ({
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_tabsbadge000000000001",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "Autopilot",
    spec,
    data,
    finalActions: [],
    wait: false,
    round: 1,
    revision,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-09T00:00:00.000Z",
    updatedAt: "2026-10-09T00:00:00.000Z",
    answeredEntryId: null,
  });

  it("draws a literal pill and a bound one, and moves the bound one when the data does, as ui_update would", async () => {
    const { container, rerender } = render(<UiSurface card={record({ weeks: [{}, { badge: { label: "Ready for you", tone: "info" } }] }, 1)} onAction={() => {}} live />);
    await screen.findByText("Ready for you");
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
    expect(pillsOf(container).map((pill) => [pill.textContent, pill.getAttribute("data-tone")])).toEqual([
      ["Scheduled", "success"],
      ["Ready for you", "info"],
    ]);
    rerender(<UiSurface card={record({ weeks: [{}, { badge: { label: "Scheduled", tone: "success" } }] }, 2)} onAction={() => {}} live />);
    await waitFor(() =>
      expect(pillsOf(container).map((pill) => [pill.textContent, pill.getAttribute("data-tone")])).toEqual([
        ["Scheduled", "success"],
        ["Scheduled", "success"],
      ]),
    );
  });
});
