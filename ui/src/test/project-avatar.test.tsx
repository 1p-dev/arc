/** @vitest-environment jsdom */

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { PLAYER_ONE_MARK_DATA_URI } from "@/lib/player-one-mark";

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
