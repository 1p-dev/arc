/**
 * "Sign in a phone": the QR code a Sidekick phone app scans. A picture can be
 * passed on, so the phone that scans it signs in only after the person
 * approves that phone by name on this page.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  createDeviceCode: vi.fn(),
  deviceCodeStatus: vi.fn(),
  decideDeviceCode: vi.fn(),
}));

vi.mock("@/gateway/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/settings")>()),
  getPlayerOneAuthUrl: () => "https://instance.example.test",
  loadConfig: () => ({ sidecarToken: "session-token" }),
}));

vi.mock("@/gateway/playerOneAuthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/playerOneAuthApi")>()),
  createPlayerOneAuthApi: () => ({
    createDeviceCode: state.createDeviceCode,
    deviceCodeStatus: state.deviceCodeStatus,
    decideDeviceCode: state.decideDeviceCode,
  }),
}));

import ConnectPhone from "@/pages/ConnectPhone";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Sign in a phone", () => {
  it("asks for a code that waits for approval, then asks about the phone that scanned it", async () => {
    state.createDeviceCode.mockResolvedValue({ code: "the-code" });
    state.deviceCodeStatus
      .mockResolvedValueOnce({ state: "waiting" })
      .mockResolvedValue({ state: "claimed", deviceName: "contributor's iPhone", platform: "ios" });
    state.decideDeviceCode.mockResolvedValue(undefined);

    render(
      <MemoryRouter>
        <ConnectPhone />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "iPhone or iPad" }));

    await waitFor(() => expect(state.createDeviceCode).toHaveBeenCalled());
    expect(state.createDeviceCode.mock.calls[0][0]).toMatchObject({ platform: "ios", approveAfterClaim: true });

    const question = await screen.findByRole("alert", {}, { timeout: 5000 });
    expect(question.textContent).toContain("contributor's iPhone");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(state.decideDeviceCode).toHaveBeenCalledWith("the-code", true));
    expect(await screen.findByText("Approved. The phone is signing in now.")).toBeTruthy();
  });

  it("a phone that is not the person's spends the code", async () => {
    state.createDeviceCode.mockResolvedValue({ code: "the-code" });
    state.deviceCodeStatus.mockResolvedValue({ state: "claimed", deviceName: "Unknown phone", platform: "android" });
    state.decideDeviceCode.mockResolvedValue(undefined);

    render(
      <MemoryRouter>
        <ConnectPhone />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Android" }));
    await screen.findByRole("alert", {}, { timeout: 5000 });
    fireEvent.click(screen.getByRole("button", { name: "Not mine" }));
    await waitFor(() => expect(state.decideDeviceCode).toHaveBeenCalledWith("the-code", false));
    expect(await screen.findByText("That code is spent: no phone was signed in with it.")).toBeTruthy();
  });
});
