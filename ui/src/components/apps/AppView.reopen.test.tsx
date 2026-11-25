/** @vitest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { AppSessionOptions, AppSessionState } from "./useAppSession";

/**
 * Review of #195, P3: "Open the app again" after a fault or an end opens the view the app last said it showed, not the
 * one the place first opened with (`AppView.tsx`). The session is stood in for; the frame shows its address.
 */

const session = vi.hoisted(() => ({
  state: { status: "loading" } as unknown,
  options: null as unknown as AppSessionOptions,
  reopen: vi.fn(),
}));

vi.mock("./useAppSession", () => ({
  useAppSession: (options: AppSessionOptions) => {
    session.options = options;
    return { state: session.state as AppSessionState, reopen: session.reopen };
  },
}));
vi.mock("./AppFrame", () => ({
  AppFrame: ({ src }: { src: string }) => <div data-testid="app-frame" data-src={src} />,
}));

import { AppView } from "./AppView";

const app = { title: "Live arc" } as never;
const ready = (instanceId: string) => ({ status: "ready", app, session: { src: `/__files__/${instanceId}/`, instanceId }, host: { attachPort: () => {}, dispose: () => {} } });

describe("opening an app again", () => {
  it("opens at the view the app last said it showed", () => {
    const onView = vi.fn();
    session.state = ready("one");
    const view = render(<MemoryRouter><AppView name="arc-live" place="panel" projectId="proj-a" initialQuery="chat=agent%3Amain%3Amain" onOpen={() => {}} onView={onView} /></MemoryRouter>);
    expect(screen.getByTestId("app-frame").getAttribute("data-src")).toBe("/__files__/one/?chat=agent%3Amain%3Amain");
    // The app says what it shows now; the place hears it, and the frame on screen is not touched.
    session.options.onView?.("chat=agent%3Amain%3Amain&tab=organization");
    expect(onView).toHaveBeenCalledWith("chat=agent%3Amain%3Amain&tab=organization");
    view.rerender(<MemoryRouter><AppView name="arc-live" place="panel" projectId="proj-a" initialQuery="chat=agent%3Amain%3Amain" onOpen={() => {}} onView={onView} /></MemoryRouter>);
    expect(screen.getByTestId("app-frame").getAttribute("data-src")).toBe("/__files__/one/?chat=agent%3Amain%3Amain");
    // The session ends; the person opens it again.
    session.state = { status: "ended", app, message: "The app's session ended." };
    view.rerender(<MemoryRouter><AppView name="arc-live" place="panel" projectId="proj-a" initialQuery="chat=agent%3Amain%3Amain" onOpen={() => {}} onView={onView} /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Open the app again" }));
    expect(session.reopen).toHaveBeenCalledTimes(1);
    session.state = ready("two");
    view.rerender(<MemoryRouter><AppView name="arc-live" place="panel" projectId="proj-a" initialQuery="chat=agent%3Amain%3Amain" onOpen={() => {}} onView={onView} /></MemoryRouter>);
    expect(screen.getByTestId("app-frame").getAttribute("data-src")).toBe("/__files__/two/?chat=agent%3Amain%3Amain&tab=organization");
  });

  it("opens at the first view when the app never said one", () => {
    session.state = { status: "ended", app, message: "The app's session ended." };
    const view = render(<MemoryRouter><AppView name="arc-live" place="panel" projectId="proj-a" initialQuery="chat=agent%3Amain%3Amain" onOpen={() => {}} /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Open the app again" }));
    session.state = ready("three");
    view.rerender(<MemoryRouter><AppView name="arc-live" place="panel" projectId="proj-a" initialQuery="chat=agent%3Amain%3Amain" onOpen={() => {}} /></MemoryRouter>);
    expect(screen.getByTestId("app-frame").getAttribute("data-src")).toBe("/__files__/three/?chat=agent%3Amain%3Amain");
  });
});
