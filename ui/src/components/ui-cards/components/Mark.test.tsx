import { fireEvent, render, screen } from "@testing-library/react";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION, readMarkCode } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import Mark from "./Mark";
import { host } from "./test-host";

const LOGO = "https://logos.example.com/lh.png";

describe("Mark (DECISIONS 67)", () => {
  it("draws the code in a square that reads as the code, in its tone", () => {
    const { container } = render(<Mark {...host()} code="LH" tone="info" />);
    const mark = screen.getByRole("img", { name: "LH" });
    expect(mark).toBe(container.querySelector(".uc-mark"));
    expect(mark).toHaveAttribute("data-tone", "info");
    expect(mark.querySelector(".uc-mark-code")).toHaveTextContent("LH");
    expect(mark.querySelector(".uc-mark-code")).toHaveAttribute("aria-hidden", "true");
    expect(mark.querySelector("img")).toBeNull();
  });

  it("cuts a bound code to three characters through the canon, counting what a reader counts, on one line", () => {
    const { container } = render(<Mark {...host()} code="Lufthansa" />);
    expect(container.querySelector(".uc-mark-code")).toHaveTextContent(/^Luf$/);
    expect(readMarkCode("  J d\nV ")).toBe("J d");
    // A decomposed accent and a flag are one character each, never cut in half.
    expect(readMarkCode("e\u0301e\u0301e\u0301e\u0301")).toBe("e\u0301e\u0301e\u0301");
    expect(readMarkCode("🇲🇹🇩🇪🇬🇧🇫🇷")).toBe("🇲🇹🇩🇪🇬🇧");
    expect(readMarkCode(7)).toBe("7");
    expect(readMarkCode("AB ")).toBe("AB");
    expect(readMarkCode("A B C")).toBe("A B");
    expect(readMarkCode(undefined)).toBe("");
    expect(readMarkCode({})).toBe("");
  });

  it("draws nothing for an empty code with no logo, and drops a tone the canon does not know", () => {
    const { container, rerender } = render(<Mark {...host()} code="   " />);
    expect(container.innerHTML).toBe("");
    rerender(<Mark {...host()} code="KL" tone={"blue" as never} />);
    expect(container.querySelector(".uc-mark")).not.toHaveAttribute("data-tone");
  });

  it("keeps the letters until the logo has loaded, then shows the logo in their place", () => {
    const { container } = render(<Mark {...host()} code="LH" image={LOGO} />);
    const mark = container.querySelector(".uc-mark") as HTMLElement;
    const logo = mark.querySelector("img") as HTMLImageElement;
    expect(logo).toHaveAttribute("src", LOGO);
    expect(logo).toHaveAttribute("alt", "");
    expect(logo).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(mark).not.toHaveAttribute("data-logo");
    fireEvent.load(logo);
    expect(mark).toHaveAttribute("data-logo", "true");
    // The square still reads as its code: the logo is decoration over it.
    expect(screen.getByRole("img", { name: "LH" })).toBe(mark);
  });

  it("keeps the letters when the logo fails, and when a new logo arrives until that one has loaded", () => {
    const { container, rerender } = render(<Mark {...host()} code="LH" image={LOGO} />);
    const mark = () => container.querySelector(".uc-mark") as HTMLElement;
    fireEvent.error(mark().querySelector("img") as HTMLImageElement);
    expect(mark()).not.toHaveAttribute("data-logo");
    fireEvent.load(mark().querySelector("img") as HTMLImageElement);
    expect(mark()).toHaveAttribute("data-logo", "true");
    rerender(<Mark {...host()} code="LH" image="https://logos.example.com/lh-2.png" />);
    expect(mark()).not.toHaveAttribute("data-logo");
  });

  it("never loads a logo that is not https, or is an SVG", () => {
    for (const image of ["http://logos.example.com/a.png", "https://logos.example.com/a.svg", "javascript:alert(1)", "data:image/png;base64,AAAA"]) {
      const { container, unmount } = render(<Mark {...host()} code="LH" image={image} />);
      expect(container.querySelector("img"), image).toBeNull();
      expect(container.querySelector(".uc-mark-code")).toHaveTextContent("LH");
      unmount();
    }
  });

  it("takes the card's accessible name when it gives one, and a flex weight", () => {
    const { container } = render(<Mark {...host()} code="LH" weight={1} accessibility={{ label: "Lufthansa" }} />);
    expect(screen.getByRole("img", { name: "Lufthansa" })).toBe(container.querySelector(".uc-mark"));
    expect((container.querySelector(".uc-mark") as HTMLElement).style.flex).toBe("1 1 0%");
  });
});

describe("Mark through the real surface", () => {
  it("binds each item's code and tone, and a bound logo only when the binding allows it", async () => {
    const spec = {
      version: A2UI_VERSION,
      root: "root",
      components: [
        { id: "root", component: "List", children: { componentId: "row", path: "/flights" } },
        { id: "row", component: "Mark", code: { path: "carrier" }, tone: { path: "tone" }, image: { path: "logo" } },
      ],
    } as CardSpec;
    const record: CardRecord = {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: "ui_mark00000000000000001",
      sessionKey: "agent:main:aa:test",
      projectId: null,
      title: "Flights",
      spec,
      data: {
        flights: [
          { carrier: "LH", tone: "brand", logo: LOGO },
          { carrier: "KL", tone: "info", logo: "http://logos.example.com/kl.png" },
          { carrier: "Northwind", tone: "nope" },
        ],
      },
      finalActions: [],
      wait: false,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-09T00:00:00.000Z",
      updatedAt: "2026-10-09T00:00:00.000Z",
      answeredEntryId: null,
    };
    const { container } = render(<UiSurface card={record} onAction={() => {}} live />);
    await screen.findByRole("img", { name: "LH" });
    const marks = [...container.querySelectorAll('[data-view="Mark"]')];
    expect(marks.map((mark) => [mark.textContent, mark.getAttribute("data-tone")])).toEqual([
      ["LH", "brand"],
      ["KL", "info"],
      ["Nor", null],
    ]);
    expect(marks.map((mark) => mark.querySelector("img")?.getAttribute("src") ?? null)).toEqual([LOGO, null, null]);
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
  });
});
