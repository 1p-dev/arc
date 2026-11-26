/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { AppSessionOptions, AppSessionState } from "./useAppSession";

/**
 * Frank, 26 Nov 2026 09:31: nothing may take a box from the person typing in it. A gateway restart ended the app's
 * session and the page put a notice where the frame was, taking everything typed in it. The frame now stays: the very
 * same element, never mounted again, while the host reconnects and after the runtime refused the app, with what is
 * happening said in a bar over it. The session is stood in for; the frame counts its mounts.
 */

const session = vi.hoisted(() => ({
  state: { status: "loading" } as unknown,
  reconnecting: false,
  reopen: vi.fn(),
}));
const frames = vi.hoisted(() => ({ mounts: 0 }));

vi.mock("./useAppSession", () => ({
  useAppSession: (_options: AppSessionOptions) => ({ state: session.state as AppSessionState, reopen: session.reopen, reconnecting: session.reconnecting }),
}));
vi.mock("./AppFrame", async () => {
  const React = await import("react");
  return {
    AppFrame: ({ src }: { src: string }) => {
      React.useEffect(() => {
        frames.mounts += 1;
      }, []);
      return <div data-testid="app-frame" data-src={src} />;
    },
  };
});

import { AppView } from "./AppView";

const app = { title: "Live arc" } as never;
const SESSION = { src: "/__files__/app_one/", instanceId: "app_one", credential: "x", expiresAt: 0 };
const view = () => (
  <MemoryRouter>
    <AppView name="arc-live" place="panel" projectId="proj-a" initialQuery="chat=agent%3Amain%3Amain" onOpen={() => {}} />
  </MemoryRouter>
);

describe("the app's frame through a gateway restart", () => {
  it("stays the same element, mounted once, while the host reconnects and after the runtime refused the app", () => {
    session.state = { status: "ready", app, session: SESSION, host: { attachPort: () => {}, dispose: () => {} } };
    session.reconnecting = false;
    const page = render(view());
    const frame = screen.getByTestId("app-frame");
    expect([frames.mounts, screen.queryByRole("status")]).toEqual([1, null]);

    // The quick tries did not bring it back: "Reconnecting…" over the frame, which stays.
    session.reconnecting = true;
    page.rerender(view());
    expect(screen.getByRole("status").textContent).toBe("Reconnecting…");
    expect([screen.getByTestId("app-frame") === frame, frames.mounts]).toEqual([true, 1]);

    // Back: the bar goes, the frame is the same.
    session.reconnecting = false;
    page.rerender(view());
    expect([screen.queryByRole("status"), screen.getByTestId("app-frame") === frame, frames.mounts]).toEqual([null, true, 1]);

    // The runtime refused a new session: why, and "Open the app again", over the frame, which still holds what was typed.
    session.state = { status: "ended", app, message: "There is no app with that name.", session: SESSION };
    page.rerender(view());
    expect(screen.getByRole("alert").textContent).toContain("There is no app with that name.");
    expect(screen.getByRole("button", { name: "Open the app again" })).toBeTruthy();
    expect([screen.getByTestId("app-frame") === frame, frames.mounts]).toEqual([true, 1]);
  });
});
