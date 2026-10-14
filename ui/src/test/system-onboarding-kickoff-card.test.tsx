import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard onboarding kickoff", () => {
  it("renders the durable kickoff as the onboarding welcome widget", () => {
    const { container } = render(
      <SystemNoticeCard
        system={{
          type: "onboarding-kickoff",
          severity: "info",
          data: { source: "onboarding", event: "kickoff", attempt: 1 },
        }}
        text="The operator has arrived. Start or resume onboarding now by following BOOTSTRAP.md."
      />,
    );

    expect(screen.getByText("Welcome to Player One onboarding")).toBeInTheDocument();
    expect(container.querySelector('[data-onboarding-kickoff="true"]')).toBeInTheDocument();
    expect(screen.queryByText(/BOOTSTRAP\.md/)).not.toBeInTheDocument();
  });
});
