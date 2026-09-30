/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import UnresolvedSkillsNotice from "@/components/skills/UnresolvedSkillsNotice";

// The agent's Skills tab lists only skills that exist, so a skill the agent is
// set up with that exists nowhere was invisible there (#899). This notice shows
// the runtime's list of them, says where each is set, and offers removal only
// where the tab can remove it.
describe("UnresolvedSkillsNotice", () => {
  it("shows nothing when every declared skill resolves", () => {
    const { container } = render(<UnresolvedSkillsNotice unresolved={[]} onRemove={vi.fn()} />);

    expect(container).toBeEmptyDOMElement();
  });

  it("names each missing skill, marks it not found and says where it is set", () => {
    render(
      <UnresolvedSkillsNotice
        unresolved={[
          { name: "job-worker-analytics", declaredIn: ["skills", "preloadSkills"] },
          { name: "agent-security", declaredIn: ["force-loaded"] },
        ]}
        onRemove={vi.fn()}
      />,
    );

    expect(screen.getByRole("region", { name: "Not found (2)" })).toBeInTheDocument();
    expect(screen.getByText("job-worker-analytics")).toBeInTheDocument();
    expect(screen.getByText("Allowed skills, Loaded at start")).toBeInTheDocument();
    expect(screen.getByText("Force-loaded")).toBeInTheDocument();
    expect(screen.getAllByText("Not found", { selector: "span" })).toHaveLength(2);
  });

  it("offers Remove only for a force-loaded or hinted name, and removes that name", () => {
    const onRemove = vi.fn();
    render(
      <UnresolvedSkillsNotice
        unresolved={[
          { name: "job-worker-analytics", declaredIn: ["preloadSkills"] },
          { name: "fold-search", declaredIn: ["hinted"] },
        ]}
        onRemove={onRemove}
      />,
    );

    expect(screen.queryByRole("button", { name: "Remove job-worker-analytics" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove fold-search" }));
    expect(onRemove).toHaveBeenCalledWith("fold-search");
  });
});
