import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard job completion", () => {
  it("renders the typed callback as the existing expandable job card", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "job-completion",
          severity: "info",
          data: {
            jobTitle: "Example job",
            summary: "Completed successfully.",
          },
        }}
        text="Internal instruction to brief the operator"
      />,
    );

    expect(screen.getByText("Job complete")).toBeInTheDocument();
    expect(screen.getByText("Example job")).toBeInTheDocument();
    expect(screen.queryByText("Internal instruction to brief the operator")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("Completed successfully.")).toBeInTheDocument();
  });
});
