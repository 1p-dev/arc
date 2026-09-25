import { readFileSync } from "node:fs";
import path from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppCrashScreen } from "@/components/AppCrashScreen";
import { ErrorBoundary } from "@/components/ErrorBoundary";

/**
 * An uncaught render error used to unmount the whole app to a blank page. An
 * installed PWA has no reload button, so the operator had to restart the app.
 * The root now sits in a boundary whose fallback offers the reload.
 */

function Thrower(): never {
  throw new Error("Failed to fetch dynamically imported module: /assets/Page-deadbeef.js");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("app crash boundary", () => {
  it("shows a reload instead of a blank page when a render error escapes", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const reload = vi.fn();

    render(
      <ErrorBoundary label="app" fallback={<AppCrashScreen onReload={reload} />}>
        <Thrower />
      </ErrorBoundary>,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("wraps the whole app at the root", () => {
    // main.tsx mounts on import, so read it rather than run it. Read by path
    // from the package root: under jsdom, import.meta.url is not a file: URL.
    const source = readFileSync(path.join(process.cwd(), "src/main.tsx"), "utf8");
    expect(source).toMatch(/<ErrorBoundary[^>]*fallback=\{<AppCrashScreen \/>\}[^>]*>\s*<App \/>\s*<\/ErrorBoundary>/);
  });
});
