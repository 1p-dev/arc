/** @vitest-environment jsdom */

import { FolderKanban } from "lucide-react";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { EntryPicture } from "@/components/entry-picture/EntryPicture";
import { projectPicture } from "@/components/entry-picture/entry-picture";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { faviconFace } from "@/lib/favicon/favicon-face";
import {
  AUTO_INITIALS_PALETTE_COUNT,
  INITIALS_PALETTE,
  formatInitialsAvatarValue,
  getInitialsColors,
  initialsContrastRatio,
} from "@/lib/initials-avatar";
import { PLAYER_ONE_MARK_DATA_URI } from "@/lib/player-one-mark";
import colors from "tailwindcss/colors";

const tailwindColours = colors as unknown as Record<string, Record<string, string>>;

describe("ProjectAvatar", () => {
  it("uses the Player One square mark for the Default Project's default avatar", () => {
    const { container } = render(
      <ProjectAvatar
        project={{
          id: DEFAULT_PROJECT_ID,
          name: "Default Project",
          avatar: { kind: "default" },
        }}
      />,
    );

    expect(container.querySelector("img")?.getAttribute("src")).toBe(PLAYER_ONE_MARK_DATA_URI);
  });

  it("keeps the regular default icon for other projects", () => {
    const { container } = render(
      <ProjectAvatar
        project={{
          id: "project-1",
          name: "Client Launch",
          avatar: { kind: "default" },
        }}
      />,
    );

    expect(container.querySelector("img")?.getAttribute("src")).not.toBe(PLAYER_ONE_MARK_DATA_URI);
    expect(container.querySelector("svg")).toBeInTheDocument();
  });

  it("lets a customised Default Project avatar override the Player One mark", () => {
    const { container } = render(
      <ProjectAvatar
        project={{
          id: DEFAULT_PROJECT_ID,
          name: "Default Project",
          avatar: { kind: "icon", value: "lucide:briefcase" },
        }}
      />,
    );

    expect(container.querySelector("img")?.getAttribute("src")).not.toBe(PLAYER_ONE_MARK_DATA_URI);
    expect(container.querySelector("svg")).toBeInTheDocument();
  });
});

describe("the initials badge's canvas colours", () => {
  // The tab icon draws the badge on a canvas, outside the page's CSS, so the
  // palette carries the light pair as hexes beside its classes. They are
  // Tailwind's own values for the classes' shades.
  it("are the hexes of the classes' own light shades across all twelve pairs", () => {
    expect(INITIALS_PALETTE).toHaveLength(12);
    expect(INITIALS_PALETTE.map((pair) => pair.name)).toEqual([
      "indigo",
      "violet",
      "sky",
      "emerald",
      "amber",
      "rose",
      "blue",
      "teal",
      "lime",
      "orange",
      "fuchsia",
      "stone",
    ]);
    for (const { name, className, fill, ink } of INITIALS_PALETTE) {
      const [, bgHue, bgShade] = /\bbg-([a-z]+)-(\d+)\b/.exec(className)!;
      const [, textHue, textShade] = /\btext-([a-z]+)-(\d+)\b/.exec(className)!;
      expect(fill, className).toBe(tailwindColours[bgHue][bgShade]);
      expect(ink, className).toBe(tailwindColours[textHue][textShade]);
      expect(initialsContrastRatio(fill, ink)!, name).toBeGreaterThanOrEqual(4.5);
    }
    expect(INITIALS_PALETTE.find((pair) => pair.name === "lime")?.ink).toBe("#3f6212");
    expect(INITIALS_PALETTE.find((pair) => pair.name === "orange")?.ink).toBe("#9a3412");
  });

  it("keeps automatic seeded picks inside today's first six pairs", () => {
    const firstSix = new Set(INITIALS_PALETTE.slice(0, AUTO_INITIALS_PALETTE_COUNT).map((pair) => pair.name));
    for (let i = 0; i < 60; i += 1) {
      expect(firstSix.has(getInitialsColors(`project-seed-${i}`).name)).toBe(true);
    }
  });
});

describe("custom letters and colours across ProjectAvatar, EntryPicture and faviconFace", () => {
  it("follows chosen letters, named pair, and custom #rrggbb colours in all three places", () => {
    const pairValue = formatInitialsAvatarValue({ text: "कि", color: { kind: "pair", name: "stone" } })!;
    const pairProject = { id: "p-stone", name: "Atlas Studio", avatar: { kind: "initials" as const, value: pairValue } };

    const avatarRender = render(<ProjectAvatar project={pairProject} />);
    expect(avatarRender.container.textContent).toBe("कि");
    expect(avatarRender.container.querySelector("span")?.className).toContain("bg-stone-200");

    const entryRender = render(
      <EntryPicture source={projectPicture(pairProject)} name={pairProject.name} seed={pairProject.id} fallbackIcon={FolderKanban} />,
    );
    expect(entryRender.container.textContent).toBe("कि");
    expect(entryRender.container.querySelector("[data-entry-picture]")?.className).toContain("bg-stone-200");

    expect(faviconFace({ kind: "project", project: pairProject })).toEqual({
      lead: null,
      initials: { text: "कि", fill: "#e7e5e4", ink: "#44403c" },
    });

    const customValue = formatInitialsAvatarValue({ text: "1p", color: { kind: "custom", bg: "#1e3a5f", fg: "#f0f9ff" } })!;
    const customProject = { id: "p-custom", name: "Atlas Studio", avatar: { kind: "initials" as const, value: customValue } };

    const customAvatar = render(<ProjectAvatar project={customProject} />);
    const customSpan = customAvatar.container.querySelector("span")!;
    expect(customSpan.textContent).toBe("1p");
    expect(customSpan.style.backgroundColor).toBe("rgb(30, 58, 95)");
    expect(customSpan.style.color).toBe("rgb(240, 249, 255)");

    const customEntry = render(
      <EntryPicture source={projectPicture(customProject)} name={customProject.name} seed={customProject.id} fallbackIcon={FolderKanban} />,
    );
    const entrySpan = customEntry.container.querySelector("[data-entry-picture]") as HTMLElement;
    expect(entrySpan.textContent).toBe("1p");
    expect(entrySpan.style.backgroundColor).toBe("rgb(30, 58, 95)");

    expect(faviconFace({ kind: "project", project: customProject })).toEqual({
      lead: null,
      initials: { text: "1p", fill: "#1e3a5f", ink: "#f0f9ff" },
    });
  });

  it("falls back to automatic letters and seeded tint when stored value is malformed or free CSS", () => {
    const badProject = {
      id: "p-bad",
      name: "Atlas Studio",
      avatar: { kind: "initials" as const, value: '{"bg":"url(javascript:alert(1))","fg":"red"}' },
    };
    const auto = getInitialsColors(badProject.id);

    const badAvatar = render(<ProjectAvatar project={badProject} />);
    const span = badAvatar.container.querySelector("span")!;
    expect(span.textContent).toBe("AS");
    expect(span.getAttribute("style")).toBeNull();
    expect(span.className).toContain(auto.className.split(" ")[0]);

    expect(faviconFace({ kind: "project", project: badProject })).toEqual({
      lead: null,
      initials: { text: "AS", fill: auto.fill, ink: auto.ink },
    });
  });
});
