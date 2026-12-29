/** @vitest-environment jsdom */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { Bot, Folder } from "lucide-react";
import { afterEach, describe, expect, it } from "vitest";
import { PLAYER_ONE_MARK_DATA_URI } from "@/lib/player-one-mark";
import { getProjectInitials, getProjectInitialsColor } from "@/lib/project-avatar";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { EntryPicture, type EntryPictureProps } from "./EntryPicture";
import { entryLetters, projectPicture } from "./entry-picture";

afterEach(cleanup);

function draw(props: Partial<EntryPictureProps>) {
  const full: EntryPictureProps = {
    source: { kind: "letters" },
    name: "Harbour Works",
    seed: "project-1",
    fallbackIcon: Folder,
    ...props,
  };
  const view = render(<EntryPicture {...full} />);
  const picture = () => view.container.firstElementChild as HTMLElement;
  return {
    picture,
    kind: () => picture().getAttribute("data-entry-picture"),
    again: (next: Partial<EntryPictureProps>) => view.rerender(<EntryPicture {...full} {...next} />),
  };
}

describe("entryLetters", () => {
  it.each(["Harbour Works", "ARC 1p", "Home", "Planning the summer fair", "élan vital"])(
    "takes the letters projects take from an ordinary name: %s",
    (name) => {
      expect(entryLetters(name)).toBe(getProjectInitials(name));
    },
  );

  it("reads past a bracket or an emoji instead of drawing it, or half of it", () => {
    expect(entryLetters("Planning (draft)")).toBe("PD");
    expect(entryLetters("🚀 Launch")).toBe("LA");
    expect(entryLetters("Launch 🚀")).toBe("LA");
  });

  it.each(["", "   ", "🚀", "?!"])("has none for a name with no letters: %j", (name) => {
    expect(entryLetters(name)).toBeNull();
  });
});

describe("EntryPicture", () => {
  it("draws letters on the tint of the seed, so a rename keeps the colour", () => {
    const view = draw({ seed: "chat-7" });
    expect(view.kind()).toBe("letters");
    expect(view.picture()).toHaveTextContent("HW");
    const tint = getProjectInitialsColor("chat-7").split(" ");
    expect(view.picture()).toHaveClass(...tint);
    view.again({ seed: "chat-7", name: "Quay Side" });
    expect(view.picture()).toHaveTextContent("QS");
    expect(view.picture()).toHaveClass(...tint);
  });

  it("gives way to the letters when its image does not load, and tries a new image", () => {
    const view = draw({ source: { kind: "image", src: "/one.webp" } });
    expect(view.picture()).toHaveAttribute("src", "/one.webp");
    fireEvent.error(view.picture());
    expect(view.kind()).toBe("letters");
    expect(view.picture()).toHaveTextContent("HW");
    view.again({ source: { kind: "image", src: "/two.webp" } });
    expect(view.picture()).toHaveAttribute("src", "/two.webp");
  });

  it("draws the kind's icon when there are no letters to take", () => {
    const view = draw({ name: "🚀", fallbackIcon: Bot });
    expect(view.kind()).toBe("icon");
    expect(view.picture().querySelector("svg")).toHaveClass("lucide-bot");
  });

  it("draws a stored icon name, and the letters for one that means nothing", () => {
    const view = draw({ source: { kind: "icon-ref", value: "lucide:flask" } });
    expect(view.picture().querySelector("svg")).toHaveClass("lucide-flask-conical");
    view.again({ source: { kind: "icon-ref", value: "mdi:rocket" } });
    expect(view.kind()).toBe("icon");
    expect(view.picture().querySelector("svg")).toBeNull();
    view.again({ source: { kind: "icon-ref", value: "https://example.com/x.svg" } });
    expect(view.kind()).toBe("letters");
  });

  it.each([
    [36, "square", ["h-9", "w-9", "rounded-xl"]],
    [40, "round", ["h-10", "w-10", "rounded-full"]],
    [40, "square", ["h-10", "w-10", "rounded-xl"]],
    [36, "round", ["h-9", "w-9", "rounded-full"]],
    [20, "square", ["h-5", "w-5", "rounded-md"]],
    [20, "round", ["h-5", "w-5", "rounded-full"]],
  ] as const)("is %ipx and %s whatever it draws", (size, shape, classes) => {
    const view = draw({ size, shape });
    expect(view.picture()).toHaveClass(...classes);
    view.again({ size, shape, source: { kind: "icon", icon: Bot } });
    expect(view.picture()).toHaveClass(...classes);
    view.again({ size, shape, source: { kind: "image", src: "/one.webp" } });
    expect(view.picture()).toHaveClass(...classes);
  });

  it("is hidden from screen readers in every kind", () => {
    const view = draw({});
    expect(view.picture()).toHaveAttribute("aria-hidden", "true");
    view.again({ source: { kind: "icon", icon: Bot } });
    expect(view.picture()).toHaveAttribute("aria-hidden", "true");
    view.again({ source: { kind: "image", src: "/one.webp" } });
    expect(view.picture()).toHaveAttribute("aria-hidden", "true");
  });
});

describe("projectPicture", () => {
  it("follows the project's own picture", () => {
    expect(projectPicture({ id: "p1", avatar: { kind: "initials" } })).toEqual({ kind: "letters" });
    expect(projectPicture({ id: "p1", avatar: { kind: "icon", value: "mdi:rocket" } })).toEqual({ kind: "icon-ref", value: "mdi:rocket" });
    expect(projectPicture({ id: "p1", avatar: { kind: "image", value: "v2" } })).toEqual({
      kind: "image",
      src: "/__avatars__/projects/p1.webp?v=v2",
    });
  });

  it("with none chosen, is the Player One mark for the Default Project and the project icon for the others", () => {
    expect(projectPicture({ id: DEFAULT_PROJECT_ID, avatar: { kind: "default" } })).toEqual({
      kind: "image",
      src: PLAYER_ONE_MARK_DATA_URI,
      fit: "contain",
    });
    expect(projectPicture({ id: "p1", avatar: { kind: "default" } })).toEqual({ kind: "icon-ref", value: "lucide:folder-kanban" });
  });
});
