import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import TaskAssignmentNote from "./TaskAssignmentNote";

// #641: the operator sees why a task went to an agent the job did not name,
// or to the generic worker while a specialist was on the roster.
describe("task assignment note", () => {
  it("names the agents the job named and the reason the claim gave", () => {
    render(
      <TaskAssignmentNote
        assignee="general"
        note={{ reason: "Both named agents are busy.", namedAgents: ["netlify-ops", "seo-writer"] }}
      />,
    );

    const note = screen.getByRole("region", { name: "Assignment" });
    expect(note.textContent).toContain("Assigned to general");
    expect(note.textContent).toContain("This job names netlify-ops, seo-writer for its work, and general is not one of them.");
    expect(note.textContent).toContain("Reason given: Both named agents are busy.");
  });

  it("says so when a flagged assignment came with no reason", () => {
    render(<TaskAssignmentNote assignee="general" note={{ matchingSpecialists: ["site-coder"] }} />);

    const note = screen.getByRole("region", { name: "Assignment" });
    expect(note.textContent).toContain("A specialist for this kind of work was on the roster: site-coder.");
    expect(note.textContent).toContain("No reason was given.");
  });

  it("renders nothing without a note or without an assignee", () => {
    const { container: none } = render(<TaskAssignmentNote assignee="general" />);
    expect(none.innerHTML).toBe("");
    const { container: unassigned } = render(<TaskAssignmentNote note={{ reason: "x" }} />);
    expect(unassigned.innerHTML).toBe("");
  });
});
