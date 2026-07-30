import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { RoutingDiagnostics } from "@/components/settings/RoutingDiagnostics";

describe("RoutingDiagnostics", () => {
  it("renders semantic errors and shadow warnings", () => {
    render(
      <RoutingDiagnostics
        diagnostics={[
          {
            severity: "error",
            code: "impossible_predicate_value",
            message: "Use scope=coding.",
            ruleId: "compile",
            ruleIndex: 0,
          },
          {
            severity: "warning",
            code: "shadowed_rule",
            message: "Move the specific rule above all-jobs.",
            ruleId: "compile",
            ruleIndex: 0,
          },
        ]}
      />,
    );

    expect(screen.getByTestId("routing-diagnostics")).toHaveAttribute("role", "alert");
    expect(screen.getByText("Use scope=coding.")).toBeInTheDocument();
    expect(screen.getByText("Move the specific rule above all-jobs.")).toBeInTheDocument();
    expect(screen.getAllByTestId("routing-diagnostics")[0]).toContainElement(
      screen.getByText("Use scope=coding."),
    );
  });

  it("renders nothing when there are no findings", () => {
    const { container } = render(<RoutingDiagnostics diagnostics={[]} />);

    expect(container).toBeEmptyDOMElement();
  });
});
