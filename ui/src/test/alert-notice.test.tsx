/**
 * shadcn's Alert drawn on the notice surface (private-repo/1p/plans/ui-cards/decisions/2026-oct/01-scope-and-standard.md 65, components/ui/notice.tsx): an alert is a
 * notice that announces itself, and the destructive variant is the danger tone with its accent bar.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

describe("the Alert primitive", () => {
  it("draws shadcn's Alert on the same surface: an alert, danger with its bar when destructive", () => {
    render(
      <>
        <Alert variant="destructive">
          <svg />
          <AlertTitle>Fold source not saved</AlertTitle>
          <AlertDescription>The path is outside the workspace.</AlertDescription>
        </Alert>
        <Alert tone="warning" accent>
          <AlertDescription>Could not refresh.</AlertDescription>
        </Alert>
        <Alert>
          <AlertDescription>Project unavailable.</AlertDescription>
        </Alert>
      </>,
    );
    const [destructive, warning, plain] = screen.getAllByRole("alert");
    expect(destructive).toHaveClass("notice", "notice-danger", "notice-accent");
    expect(screen.getByText("Fold source not saved")).toHaveClass("notice-title");
    expect(screen.getByText("The path is outside the workspace.")).toHaveClass("notice-text");
    expect(warning).toHaveClass("notice", "notice-warning", "notice-accent");
    expect(plain.className).toBe("notice");
  });
});
