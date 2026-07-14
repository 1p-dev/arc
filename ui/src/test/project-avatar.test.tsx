/** @vitest-environment jsdom */

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

describe("ProjectAvatar", () => {
  it("uses the Easy square mark for the Default Project's default avatar", () => {
    const { container } = render(
      <ProjectAvatar
        project={{
          id: DEFAULT_PROJECT_ID,
          name: "Default Project",
          avatar: { kind: "default" },
        }}
      />,
    );

    expect(container.querySelector('img[src="/easy-mark.svg"]')).toBeInTheDocument();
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

    expect(container.querySelector('img[src="/easy-mark.svg"]')).not.toBeInTheDocument();
    expect(container.querySelector("svg")).toBeInTheDocument();
  });

  it("lets a customised Default Project avatar override the Easy mark", () => {
    const { container } = render(
      <ProjectAvatar
        project={{
          id: DEFAULT_PROJECT_ID,
          name: "Default Project",
          avatar: { kind: "icon", value: "lucide:briefcase" },
        }}
      />,
    );

    expect(container.querySelector('img[src="/easy-mark.svg"]')).not.toBeInTheDocument();
    expect(container.querySelector("svg")).toBeInTheDocument();
  });
});
