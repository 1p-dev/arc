import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const operator = vi.hoisted(() => ({ displayName: "Player One" }));
vi.mock("@/contexts/OperatorIdentityContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/OperatorIdentityContext")>()),
  useOperatorIdentity: () => operator,
}));

const renderKickoff = () =>
  render(
    <SystemNoticeCard
      system={{
        type: "onboarding-kickoff",
        severity: "info",
        data: { source: "onboarding", event: "kickoff", attempt: 1 },
      }}
      text="The operator has arrived. This chat is their first-run welcome."
    />,
  );

describe("SystemNoticeCard onboarding kickoff", () => {
  afterEach(() => {
    operator.displayName = "Player One";
  });

  it("renders the durable kickoff as the onboarding welcome widget", () => {
    const { container } = renderKickoff();

    expect(screen.getByText("Welcome Player One!")).toBeInTheDocument();
    expect(container.querySelector('[data-onboarding-kickoff="true"]')).toBeInTheDocument();
    // The kickoff's own text is for the agent.
    expect(screen.queryByText(/first-run welcome/)).not.toBeInTheDocument();
  });

  it("greets them by the name on their card when they have one", () => {
    operator.displayName = "Alice";
    renderKickoff();

    expect(screen.getByText("Welcome Alice!")).toBeInTheDocument();
    expect(screen.queryByText(/Player One/)).not.toBeInTheDocument();
  });
});
