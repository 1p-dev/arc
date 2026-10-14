/**
 * DECISIONS 90 (lane cards-clickable-rows): a row, tile or item of a List, a Grid, a strip or any repeated item that
 * carries exactly one link and is not a pick opens that link from anywhere on it, through the link itself (so the same
 * opener and the same rules as a Card's page: https in a new tab with no opener, a page in Player One in the same tab, the
 * link policy's allow-list). Everything active inside keeps its own press; a row with two links or none, and a row of
 * a choice, are as they were. The cards are drawn through the real surface from `ui/dev-cards/clickable-rows-cases.json`
 * (the operator's chess-engines card and the edge cases; the gallery draws the same file through the canon's own
 * validator, so a case the canon would refuse shows its errors there) and from the recipes' own samples.
 */
import fs from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import { PicturesOpen } from "./Image";
import Link from "./Link";
import List from "./List";
import { host } from "./test-host";

/** An option round its own control: the radio or the checkbox sits beside the option's words and links (lane cards-a11y). */
const optionOf = (control: Element | undefined) => control?.closest(".uc-choice") as HTMLElement;

type Data = Record<string, unknown>;
type Case = { id: string; title: string; components: CardSpec["components"]; data?: Data; finalActions?: string[] };

const UI = path.resolve(__dirname, "../../../..");
const CASES = (JSON.parse(fs.readFileSync(path.join(UI, "dev-cards/clickable-rows-cases.json"), "utf8")) as { cases: Case[] }).cases;
const recipe = (name: string) => JSON.parse(fs.readFileSync(path.join(UI, `../runtime/assets/ui-cards/recipes/${name}.json`), "utf8")) as Case;
const css = (file: string) => fs.readFileSync(path.join(UI, `src/components/ui-cards/styles/${file}`), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

let serial = 0;
/** The card record for a case: its components and its data as given. */
function record(c: Case, data: Data = c.data ?? {}): CardRecord {
  serial += 1;
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: `ui_rowlinks${String(serial).padStart(9, "0")}`,
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: c.title,
    spec: { components: c.components },
    data,
    finalActions: c.finalActions ?? [],
    wait: (c.finalActions ?? []).length > 0,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-11T00:00:00.000Z",
    updatedAt: "2026-10-11T00:00:00.000Z",
    answeredEntryId: null,
  };
}

const named = (id: string) => CASES.find((c) => c.id === id) as Case;

/** A card drawn through the real surface inside something that would hear a click the row let through. */
async function draw(c: Case, { data, opener = true, ready }: { data?: Data; opener?: boolean; ready?: string | RegExp } = {}) {
  const openLink = vi.fn();
  const onAction = vi.fn();
  const around = vi.fn();
  const view = render(
    <div onClick={around}>
      <UiSurface card={record(c, data)} onAction={onAction} openLink={opener ? openLink : undefined} readOnly={false} live />
    </div>,
  );
  if (ready) await screen.findByText(ready);
  else await screen.findAllByRole("link");
  return { openLink, onAction, around, ...view };
}

const rowsOf = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('[data-view="List"] > li')];
const ENGINES = ["https://stockfishchess.org/", "https://lczero.org/", "https://komodochess.com/", "https://github.com/AndyGrant/Ethereal"];

afterEach(() => {
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
});

describe("a row with one link opens it from anywhere on it (DECISIONS 90)", () => {
  it("the operator's card: each of four rows opens its own Official site from its name, its line, its sentence and its surface", async () => {
    const { openLink, around, container } = await draw(named("official-sites"));
    fireEvent.click(screen.getByText("Stockfish"));
    fireEvent.click(screen.getByText("Open source · neural network · GPU"));
    fireEvent.click(screen.getByText(/personalities and a skill setting/));
    fireEvent.click(container.querySelectorAll<HTMLElement>('[data-view="Card"]')[3] as HTMLElement);
    expect(openLink.mock.calls).toEqual(ENGINES.map((href) => [href]));
    // The row's press is its own: nothing around the card hears it, neither the click nor the one handed to the link.
    expect(around).not.toHaveBeenCalled();
  });

  it("opens through the row's own link: https in a new tab with no opener, a page in Player One in this tab", async () => {
    const { container } = await draw(named("mixed"), { opener: false });
    const clicked: Array<{ href: string | null; target: string | null; rel: string | null }> = [];
    for (const anchor of container.querySelectorAll("a")) {
      anchor.addEventListener("click", (event) => {
        clicked.push({ href: anchor.getAttribute("href"), target: anchor.getAttribute("target"), rel: anchor.getAttribute("rel") });
        event.preventDefault(); // jsdom does not navigate; the browser follows the link here
      });
    }
    fireEvent.click(screen.getByText("Our opening prep chat"));
    expect(clicked).toEqual([{ href: "/chat/agent/main/aa/0ec54be2", target: null, rel: null }]);

    const { container: engines } = await draw(named("official-sites"), { opener: false });
    const anchor = within(engines).getAllByRole("link")[0] as HTMLAnchorElement;
    let followed: MouseEvent | null = null;
    anchor.addEventListener("click", (event) => {
      followed = event;
      event.preventDefault();
    });
    fireEvent.click(within(engines).getByText(/strongest engine on most rating lists/));
    expect(followed).not.toBeNull();
    expect(anchor).toHaveAttribute("href", ENGINES[0]);
    expect(anchor).toHaveAttribute("target", "_blank");
    expect(anchor).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("is one link to a screen reader, named as the link, and the row adds no role, name or tab stop of its own", async () => {
    const { container } = await draw(named("official-sites"));
    const links = screen.getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual(["Official site", "Official site", "Official site", "Official site"]);
    for (const row of rowsOf(container)) {
      expect(row).not.toHaveAttribute("tabindex");
      expect(row).not.toHaveAttribute("role");
      expect(row).not.toHaveAttribute("aria-label");
      expect(row.querySelector('[data-view="Card"]')).not.toHaveAttribute("tabindex");
    }
    // The keyboard reaches the row through its link: focusing it marks the row, which the stylesheet rings.
    act(() => (links[1] as HTMLElement).focus());
    expect(rowsOf(container)[1]).toHaveAttribute("data-opens");
  });

  it("opens nothing on Space, or on a key pressed on the row; Enter is the link's own", async () => {
    const { openLink, container } = await draw(named("official-sites"));
    const link = screen.getAllByRole("link")[0] as HTMLElement;
    fireEvent.keyDown(link, { key: " " });
    fireEvent.keyUp(link, { key: " " });
    fireEvent.keyDown(rowsOf(container)[0] as HTMLElement, { key: "Enter" });
    fireEvent.keyDown(rowsOf(container)[0] as HTMLElement, { key: " " });
    expect(openLink).not.toHaveBeenCalled();
  });

  it("reads as clickable: under the pointer the row is marked, and a marked row wears the Card's cursor, lift and ring", async () => {
    const { container } = await draw(named("official-sites"));
    fireEvent.mouseOver(screen.getByText("Komodo Dragon"));
    expect(rowsOf(container).map((row) => row.hasAttribute("data-opens"))).toEqual([false, false, true, false]);
    const rule = (file: string, selector: RegExp, body: RegExp) =>
      [...css(file).matchAll(/([^{}]+)\{([^}]*)\}/g)].some(([, head, inner]) => selector.test(head as string) && body.test(inner as string));
    expect(rule("components.css", /\[data-opens\]/, /cursor:\s*pointer/)).toBe(true);
    expect(rule("surfaces.css", /\[data-opens\][^,{]*:hover/, /box-shadow:\s*var\(--uc-sh-raised\)/)).toBe(true);
    expect(rule("surfaces.css", /\[data-opens\][^,{]*:focus-visible/, /outline:\s*2px solid var\(--uc-focus\)/)).toBe(true);
    expect(rule("motion.css", /\[data-opens\]/, /transition-property:[^;]*box-shadow/)).toBe(true);
  });

  it("keeps every press inside to itself: the picture opens the viewer, the disclosure its facts, the button its ask, the link opens once", async () => {
    const { openLink, onAction, container } = await draw(named("controls"));
    const row = rowsOf(container)[0] as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "View picture: Kestrel EV" }));
    const viewer = await screen.findByRole("dialog");
    fireEvent.click(viewer);
    expect(openLink).not.toHaveBeenCalled();
    fireEvent.keyDown(viewer, { key: "Escape" });

    const details = within(row).getByRole("button", { name: "Details" });
    fireEvent.click(details);
    expect(details).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(within(row).getByText("10 to 80 % in 28 min"));
    fireEvent.click(within(row).getByRole("button", { name: "Ask about it" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(openLink).not.toHaveBeenCalled();

    fireEvent.click(within(row).getByRole("link", { name: /Official site/ }));
    expect(openLink.mock.calls).toEqual([["https://kestrel-ev.example/"]]);
    fireEvent.click(within(row).getByText("Electric · 410 km range"));
    expect(openLink.mock.calls).toEqual([["https://kestrel-ev.example/"], ["https://kestrel-ev.example/"]]);
  });

  it("leaves the field to the person typing and opens the link from the rest of the row", async () => {
    const { openLink } = await draw(named("input-row"));
    const field = screen.getByRole("textbox", { name: "When suits you" });
    fireEvent.click(field);
    fireEvent.change(field, { target: { value: "Saturday morning" } });
    expect(openLink).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Kestrel, Islington"));
    expect(openLink.mock.calls).toEqual([["https://kestrel-ev.example/islington"]]);
  });

  it("leaves a row with two links, none, or an address the link policy refuses as it was", async () => {
    const { openLink, around, container } = await draw(named("mixed"));
    for (const words of ["Two places to look", "Thursdays at seven, no link", "Plain http, which a card never opens"]) {
      fireEvent.mouseOver(screen.getByText(words));
      fireEvent.click(screen.getByText(words));
    }
    expect(openLink).not.toHaveBeenCalled();
    expect(around).toHaveBeenCalledTimes(3);
    expect(rowsOf(container).slice(1).map((row) => row.hasAttribute("data-opens"))).toEqual([false, false, false]);
    // The refused address is dropped before the view sees it, so that row carries no link at all.
    expect(screen.queryByText("Mirror")).toBeNull();
    expect(rowsOf(container)[3]?.querySelector("a")).toBeNull();
  });

  it("never opens an address the link policy refuses, however the row's link was written", async () => {
    const hostile = ["javascript:alert(1)", "http://evil.example/", "//evil.example/", "/\\evil.example", "/..//evil.example", "data:text/html,<b>x</b>", "file:///etc/passwd"];
    const plain = named("plain-rows");
    const data = { sites: hostile.map((href, index) => ({ name: `Site ${index}`, line: `Row ${index}`, href, link: `Link ${index}` })) };
    const { openLink, container } = await draw(plain, { data, ready: "Site 0" });
    for (const [index] of hostile.entries()) {
      fireEvent.mouseOver(screen.getByText(`Row ${index}`));
      fireEvent.click(screen.getByText(`Row ${index}`));
    }
    expect(openLink).not.toHaveBeenCalled();
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.querySelector("[data-opens]")).toBeNull();
  });

  it("counts a link in a row's words as a link: with the row's Link that is two, and alone it opens nothing", async () => {
    const card: Case = {
      id: "words",
      title: "Engines",
      components: [
        { id: "root", component: "List", children: ["both", "words-only"] },
        { id: "both", component: "Column", children: ["both-text", "both-link"] },
        { id: "both-text", component: "Text", text: "Stockfish, see [the forum](https://forum.example/) too" },
        { id: "both-link", component: "Link", href: "https://stockfishchess.org/", label: "Official site" },
        { id: "words-only", component: "Column", children: ["words-text"] },
        { id: "words-text", component: "Text", text: "Leela, at [lczero.org](https://lczero.org/)" },
      ] as CardSpec["components"],
    };
    const { openLink } = await draw(card, { ready: /see/ });
    expect(screen.getByText(/Stockfish, see/).closest("li")?.querySelectorAll("a[href]")).toHaveLength(2);
    expect(screen.getByText(/Leela, at/).closest("li")?.querySelectorAll("a[href]")).toHaveLength(1);
    fireEvent.click(screen.getByText(/Stockfish, see/));
    fireEvent.click(screen.getByText(/Leela, at/));
    expect(openLink).not.toHaveBeenCalled();
  });

  it("leaves a link the person cannot see to its own place: one under a closed or open disclosure is the disclosure's", async () => {
    const card: Case = {
      id: "hidden",
      title: "Cars",
      components: [
        { id: "root", component: "List", children: ["inside", "both"] },
        { id: "inside", component: "Column", children: ["inside-name", "inside-more"] },
        { id: "inside-name", component: "Text", text: "Kestrel EV" },
        { id: "inside-more", component: "Disclosure", summary: "Specs", child: "inside-link" },
        { id: "inside-link", component: "Link", href: "https://other.example/", label: "Elsewhere" },
        { id: "both", component: "Column", children: ["both-name", "both-link", "both-more"] },
        { id: "both-name", component: "Text", text: "Vela Sport" },
        { id: "both-link", component: "Link", href: "https://vela-sport.example/", label: "Official site" },
        { id: "both-more", component: "Disclosure", summary: "Dealers", child: "both-dealer" },
        { id: "both-dealer", component: "Link", href: "https://dealer.example/", label: "A dealer" },
      ] as CardSpec["components"],
    };
    const { openLink } = await draw(card, { ready: "Kestrel EV" });
    fireEvent.mouseOver(screen.getByText("Kestrel EV"));
    fireEvent.click(screen.getByText("Kestrel EV"));
    fireEvent.click(screen.getByRole("button", { name: "Specs" }));
    fireEvent.click(screen.getByText("Kestrel EV"));
    // A visible link and one under a disclosure are two links: the row is as it was.
    fireEvent.click(screen.getByText("Vela Sport"));
    expect(openLink).not.toHaveBeenCalled();
    expect(screen.getByText("Kestrel EV").closest("li")).not.toHaveAttribute("data-opens");
  });

  it("opens only a page: a row whose one link writes an email, calls a number or has no words is left to that link", async () => {
    const plain = named("plain-rows");
    const data = {
      sites: [
        { name: "Priya", line: "Writes the newsletter", href: "mailto:priya@example.com", link: "Email Priya" },
        { name: "The club", line: "Thursdays at seven", href: "tel:+442079460123", link: "Call" },
        { name: "Our chat", line: "In Player One", href: "/chat/agent/main/aa/0ec54be2", link: " " },
      ],
    };
    const { openLink } = await draw(plain, { data, ready: "Priya" });
    for (const words of ["Writes the newsletter", "Thursdays at seven", "In Player One"]) {
      fireEvent.mouseOver(screen.getByText(words));
      fireEvent.click(screen.getByText(words));
    }
    expect(openLink).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link", { name: "Email Priya" }));
    expect(openLink.mock.calls).toEqual([["mailto:priya@example.com"]]);
  });

  it("leaves a click with a modifier key to the browser", async () => {
    const { openLink } = await draw(named("official-sites"));
    for (const key of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) fireEvent.click(screen.getByText("Stockfish"), { [key]: true });
    expect(openLink).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Stockfish"));
    expect(openLink).toHaveBeenCalledTimes(1);
  });

  it("keeps a slider's press, track included, and opens nothing from a row inside a list to reorder", async () => {
    const slider: Case = {
      id: "slider",
      title: "Budget",
      components: [
        { id: "root", component: "List", children: ["row"] },
        { id: "row", component: "Column", children: ["row-name", "row-budget", "row-link"] },
        { id: "row-name", component: "Text", text: "Kestrel EV" },
        { id: "row-budget", component: "Slider", label: "Budget", max: 100, value: { path: "/budget" } },
        { id: "row-link", component: "Link", href: "https://kestrel-ev.example/", label: "Official site" },
      ] as CardSpec["components"],
      data: { budget: 40 },
    };
    const one = await draw(slider, { ready: "Kestrel EV" });
    const track = document.querySelector(".uc-slider > span") as HTMLElement;
    expect(track).not.toBeNull();
    fireEvent.click(track);
    expect(one.openLink).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Kestrel EV"));
    expect(one.openLink).toHaveBeenCalledTimes(1);
    one.unmount();

    const sortable: Case = {
      id: "sortable",
      title: "Rank them",
      components: [
        { id: "root", component: "SortableList", children: ["first", "second"], label: "Engines" },
        { id: "first", component: "List", children: ["first-row"] },
        { id: "first-row", component: "Column", children: ["first-name", "first-link"] },
        { id: "first-name", component: "Text", text: "Stockfish" },
        { id: "first-link", component: "Link", href: "https://stockfishchess.org/", label: "Official site" },
        { id: "second", component: "Text", text: "Leela Chess Zero" },
      ] as CardSpec["components"],
    };
    const two = await draw(sortable, { ready: "Stockfish" });
    fireEvent.mouseOver(screen.getByText("Stockfish"));
    fireEvent.click(screen.getByText("Stockfish"));
    expect(two.openLink).not.toHaveBeenCalled();
    expect(screen.getByText("Stockfish").closest("[data-opens]")).toBeNull();
  });

  it("opens rows written out one by one as it opens repeated ones", async () => {
    const { openLink } = await draw(named("written-rows"));
    fireEvent.click(screen.getByText("Plays the most human positional chess."));
    expect(openLink.mock.calls).toEqual([["https://lczero.org/"]]);
  });

  it("opens a Grid's tile, a plain row on hairlines and a strip's item; the tile's picture still opens the viewer", async () => {
    const tiles = await draw(named("tiles"));
    fireEvent.click(screen.getByText("From £27,450"));
    expect(tiles.openLink.mock.calls).toEqual([["https://vela-sport.example/"]]);
    fireEvent.click(screen.getByRole("button", { name: "View picture: Kestrel EV" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(tiles.openLink).toHaveBeenCalledTimes(1);
    tiles.unmount();

    const plain = await draw(named("plain-rows"));
    fireEvent.click(screen.getByText("The largest, with lessons"));
    expect(plain.openLink.mock.calls).toEqual([["https://www.chess.com/"]]);
    plain.unmount();

    const strip = await draw(named("strip"));
    fireEvent.click(screen.getByText("Arden Hybrid"));
    expect(strip.openLink.mock.calls).toEqual([["https://arden-hybrid.example/"]]);
  });

  it("opens a card repeated in a Column; the Column's own written children are no items", async () => {
    const { openLink, around } = await draw(named("repeated-column"));
    fireEvent.click(screen.getByText("Leela Chess Zero"));
    expect(openLink.mock.calls).toEqual([["https://lczero.org/"]]);
    fireEvent.click(screen.getByText("Rating lists change monthly."));
    fireEvent.click(screen.getByText("Engines"));
    expect(openLink).toHaveBeenCalledTimes(1);
    expect(around).toHaveBeenCalledTimes(2);
  });

  it("opens nothing when the click ends a selection of the row's words", async () => {
    const { openLink } = await draw(named("official-sites"));
    const words = screen.getByText(/Taught itself by playing/);
    const range = document.createRange();
    range.selectNodeContents(words);
    window.getSelection()?.addRange(range);
    fireEvent.click(words);
    expect(openLink).not.toHaveBeenCalled();
  });

  it("finds a link that arrives after the list was drawn, and lets a row whose link went open nothing", () => {
    const openLink = vi.fn();
    let setHref = (_href: string | null) => {};
    function Item({ children }: { children?: ReactNode }) {
      const [href, set] = useState<string | null>(null);
      setHref = set;
      return (
        <div className="uc-column">
          <p className="uc-text">Stockfish</p>
          {href ? <Link {...host({ id: "site", openLink })} href={href} label="Official site" /> : null}
          {children}
        </div>
      );
    }
    render(<List {...host({ id: "engines" })}>{[<Item key="a" />]}</List>);
    fireEvent.click(screen.getByText("Stockfish"));
    expect(openLink).not.toHaveBeenCalled();
    // The link comes with an update to the item alone: the list is not drawn again.
    act(() => setHref("https://stockfishchess.org/"));
    fireEvent.click(screen.getByText("Stockfish"));
    expect(openLink.mock.calls).toEqual([["https://stockfishchess.org/"]]);
    act(() => setHref(null));
    fireEvent.mouseOver(screen.getByText("Stockfish"));
    fireEvent.click(screen.getByText("Stockfish"));
    expect(openLink).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Stockfish").closest("li")).not.toHaveAttribute("data-opens");
  });

  it("keeps a Button's press when the rows are drawn inside it: the button is the press, not the row", async () => {
    const inButton: Case = {
      id: "in-button",
      title: "Pick an engine",
      finalActions: ["pick"],
      components: [
        { id: "root", component: "Button", child: "rows", action: { event: { name: "pick" } } },
        { id: "rows", component: "List", children: ["row"] },
        { id: "row", component: "Column", children: ["name", "site"] },
        { id: "name", component: "Text", text: "Stockfish" },
        { id: "site", component: "Link", href: "https://stockfishchess.org/", label: "Official site" },
      ] as CardSpec["components"],
    };
    const { openLink, onAction } = await draw(inButton, { ready: "Stockfish" });
    fireEvent.click(screen.getByText("Stockfish"));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(openLink).not.toHaveBeenCalled();
  });

  it("is no link where a control around the list owns the press (a choice's row, a closed deck)", () => {
    const openLink = vi.fn();
    for (const scope of ["pointer", "off"] as const) {
      const { unmount } = render(
        <PicturesOpen value={scope}>
          <List {...host({ id: "inside" })}>
            {[
              <div key="a" className="uc-column">
                <p className="uc-text">Stockfish</p>
                <Link {...host({ id: "site", openLink })} href="https://stockfishchess.org/" label="Official site" />
              </div>,
            ]}
          </List>
        </PicturesOpen>,
      );
      fireEvent.mouseOver(screen.getByText("Stockfish"));
      fireEvent.click(screen.getByText("Stockfish"));
      expect(screen.getByText("Stockfish").closest("li")).not.toHaveAttribute("data-opens");
      unmount();
    }
    expect(openLink).not.toHaveBeenCalled();
  });
});

describe("items written out one by one (DECISIONS 90, the coordinator's ruling on the lane's first open item)", () => {
  it("the operator's card as it was composed: four Cards written in a Column each open their own Official site", async () => {
    const { openLink, around, container } = await draw(named("written-column"));
    fireEvent.click(screen.getByText("Stockfish"));
    fireEvent.click(screen.getByText("Open source · neural network · GPU"));
    fireEvent.click(screen.getByText(/personalities and a skill setting/));
    fireEvent.click(container.querySelectorAll<HTMLElement>('[data-view="Card"]')[3] as HTMLElement);
    expect(openLink.mock.calls).toEqual(ENGINES.map((href) => [href]));
    expect(around).not.toHaveBeenCalled();
    fireEvent.mouseOver(screen.getByText("Komodo Dragon"));
    expect([...container.querySelectorAll('[data-view="Card"]')].map((card) => card.hasAttribute("data-opens"))).toEqual([false, false, true, false]);
    // Still one link per row for a screen reader, and nothing added to the cards.
    expect(screen.getAllByRole("link")).toHaveLength(4);
    for (const card of container.querySelectorAll('[data-view="Card"]')) expect(card).not.toHaveAttribute("tabindex");
  });

  it("opens rows of one shape written in a Column; the closing line beside them is no item", async () => {
    const { openLink, around } = await draw(named("written-lines"));
    fireEvent.click(screen.getByText("Chess.com, the largest, with lessons"));
    expect(openLink.mock.calls).toEqual([["https://www.chess.com/"]]);
    fireEvent.click(screen.getByText("Both have a free tier."));
    expect(openLink).toHaveBeenCalledTimes(1);
    expect(around).toHaveBeenCalledTimes(1);
  });

  it("leaves one Card on its own to its link: a page for the whole card is ruling 74's href", async () => {
    const { openLink } = await draw(named("single-card"));
    fireEvent.click(screen.getByText("The strongest engine on most rating lists."));
    expect(openLink).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link", { name: "Official site" }));
    expect(openLink).toHaveBeenCalledTimes(1);
  });

  it("judges each written card on its own links, and keeps a row of buttons and a column of words as they were", async () => {
    const card: Case = {
      id: "written-mixed",
      title: "Engines",
      finalActions: ["yes", "no"],
      components: [
        { id: "root", component: "Column", children: ["cards", "words", "buttons"] },
        { id: "cards", component: "Column", children: ["one", "two"] },
        { id: "one", component: "Card", child: "one-body" },
        { id: "one-body", component: "Column", children: ["one-name", "one-site", "one-code"] },
        { id: "one-name", component: "Text", text: "Stockfish" },
        { id: "one-site", component: "Link", href: "https://stockfishchess.org/", label: "Official site" },
        { id: "one-code", component: "Link", href: "https://github.com/official-stockfish/Stockfish", label: "Source" },
        { id: "two", component: "Card", child: "two-body" },
        { id: "two-body", component: "Column", children: ["two-name", "two-site"] },
        { id: "two-name", component: "Text", text: "Leela Chess Zero" },
        { id: "two-site", component: "Link", href: "https://lczero.org/", label: "Official site" },
        { id: "words", component: "Column", children: ["first-words", "second-words"] },
        { id: "first-words", component: "Text", text: "Both are free." },
        { id: "second-words", component: "Text", text: "Both run in any GUI." },
        { id: "buttons", component: "Row", children: ["yes", "no"] },
        { id: "yes", component: "Button", label: "Yes", action: { event: { name: "yes" } } },
        { id: "no", component: "Button", label: "No", action: { event: { name: "no" } } },
      ] as CardSpec["components"],
    };
    const { openLink, onAction } = await draw(card, { ready: "Stockfish" });
    fireEvent.click(screen.getByText("Stockfish"));
    fireEvent.click(screen.getByText("Both are free."));
    expect(openLink).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Leela Chess Zero"));
    expect(openLink.mock.calls).toEqual([["https://lczero.org/"]]);
    fireEvent.click(screen.getByRole("button", { name: "No" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(openLink).toHaveBeenCalledTimes(1);
  });
});

describe("the recipes' rows (DECISIONS 90 with 67 and 74)", () => {
  it("linked-rows: each result opens its one link; a result given a second link is left as it was", async () => {
    const r = recipe("linked-rows");
    const results = (r.data as { results: Data[] }).results;
    const data = { ...r.data, results: results.map((item, index) => (index === 1 ? { ...item, links: [...(item.links as Data[]), { label: "Reviews", href: "https://reviews.example/mobile-de" }] } : item)) };
    const { openLink, container } = await draw(r, { data, ready: "Autohaus24: new cars at dealer prices" });
    const rows = rowsOf(container);
    fireEvent.click(within(rows[0] as HTMLElement).getByText(results[0]?.description as string));
    fireEvent.click(within(rows[1] as HTMLElement).getByText(results[1]?.description as string));
    fireEvent.click(within(rows[2] as HTMLElement).getByText(results[2]?.title as string));
    expect(openLink.mock.calls).toEqual([[(results[0]?.links as Data[])[0]?.href], [(results[2]?.links as Data[])[0]?.href]]);
  });

  it("rows-that-open: a press on a place picks it and opens nothing; its own link still opens", async () => {
    const r = recipe("rows-that-open");
    const { openLink } = await draw(r, { ready: "Ember & Rye" });
    const rows = screen.getAllByRole("radio");
    fireEvent.click(within(optionOf(rows[1])).getByText("Little Saffron"));
    expect(rows[1]).toHaveAttribute("aria-checked", "true");
    expect(openLink).not.toHaveBeenCalled();
    fireEvent.click(within(optionOf(rows[0])).getByRole("link", { name: /See the restaurant/ }));
    expect(openLink).toHaveBeenCalledTimes(1);
  });

  it("picture-tiles: a press on a stay picks it and opens nothing", async () => {
    const { openLink } = await draw(recipe("picture-tiles"), { ready: "Hotel Isarblick" });
    const tiles = screen.getAllByRole("radio");
    fireEvent.click(within(optionOf(tiles[1])).getByText("Hotel Isarblick"));
    expect(tiles[1]).toHaveAttribute("aria-checked", "true");
    expect(openLink).not.toHaveBeenCalled();
  });

  it("route-rows: a press on a fare picks it; View fare opens that fare, the disclosure its rules, and nothing else opens", async () => {
    const r = recipe("route-rows");
    const { openLink } = await draw(r, { ready: "£142" });
    const fares = screen.getAllByRole("radio");
    fireEvent.click(within(optionOf(fares[2])).getByText("£176"));
    expect(fares[2]).toHaveAttribute("aria-checked", "true");
    expect(openLink).not.toHaveBeenCalled();
    const rules = within(optionOf(fares[0])).getByRole("button", { name: "Fare rules" });
    fireEvent.click(rules);
    expect(rules).toHaveAttribute("aria-expanded", "true");
    expect(openLink).not.toHaveBeenCalled();
    fireEvent.click(within(optionOf(fares[0])).getByRole("link", { name: /View fare/ }));
    expect(openLink.mock.calls).toEqual([[(r.data as { flights: Data[] }).flights[0]?.href]]);
  });

  it("product-tiles: a product opens its page once, through the Card's own page, and its tile is not marked as a row", async () => {
    const r = recipe("product-tiles");
    const { openLink, container } = await draw(r, { ready: "Mac Studio, M5 Ultra" });
    fireEvent.mouseOver(screen.getByText("Mac Studio, M5 Ultra"));
    fireEvent.click(screen.getByText("Mac Studio, M5 Ultra"));
    expect(openLink.mock.calls).toEqual([[(r.data as { products: Data[] }).products[0]?.href]]);
    expect(container.querySelector("[data-opens]")).toBeNull();
  });
});
