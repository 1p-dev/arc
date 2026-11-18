import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "@/components/ErrorBoundary";

function Boom(): never {
  throw new Error("kaboom");
}

describe("ErrorBoundary", () => {
  it("renders children when they do not throw", () => {
    render(
      <ErrorBoundary>
        <div>ok</div>
      </ErrorBoundary>,
    );
    expect(screen.getByText("ok")).toBeTruthy();
  });

  it("renders nothing by default when a child throws", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(
      <ErrorBoundary label="test">
        <Boom />
      </ErrorBoundary>,
    );
    // The failing subtree is dropped; the rest of the page keeps working.
    expect(container.textContent).toBe("");
    spy.mockRestore();
  });

  it("renders the provided fallback when a child throws", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <ErrorBoundary fallback={<div>fallback shown</div>}>
        <Boom />
      </ErrorBoundary>,
    );
    expect(screen.getByText("fallback shown")).toBeTruthy();
    spy.mockRestore();
  });

  it("tries its children again when resetKey changes, and not before", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const Child = ({ fail }: { fail: boolean }) => (fail ? <Boom /> : <div>drawn</div>);
    const { rerender } = render(
      <ErrorBoundary resetKey="a" fallback={<div>fallback shown</div>}>
        <Child fail />
      </ErrorBoundary>,
    );
    expect(screen.getByText("fallback shown")).toBeTruthy();

    // The children are fine now, but the key has not moved: the fallback holds.
    rerender(
      <ErrorBoundary resetKey="a" fallback={<div>fallback shown</div>}>
        <Child fail={false} />
      </ErrorBoundary>,
    );
    expect(screen.getByText("fallback shown")).toBeTruthy();

    rerender(
      <ErrorBoundary resetKey="b" fallback={<div>fallback shown</div>}>
        <Child fail={false} />
      </ErrorBoundary>,
    );
    expect(screen.getByText("drawn")).toBeTruthy();

    // A key that moves while the children still throw leaves the fallback up, and a key that then holds keeps it.
    rerender(
      <ErrorBoundary resetKey="c" fallback={<div>fallback shown</div>}>
        <Child fail />
      </ErrorBoundary>,
    );
    expect(screen.getByText("fallback shown")).toBeTruthy();
    rerender(
      <ErrorBoundary resetKey="c" fallback={<div>fallback shown</div>}>
        <Child fail={false} />
      </ErrorBoundary>,
    );
    expect(screen.getByText("fallback shown")).toBeTruthy();
    spy.mockRestore();
  });
});
