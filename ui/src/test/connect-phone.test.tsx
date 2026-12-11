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
  withdrawDeviceCode: vi.fn(),
  sidecarToken: "session-token",
  getToken: null as (() => string) | null,
}));

vi.mock("@/gateway/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/settings")>()),
  getPlayerOneAuthUrl: () => "https://instance.example.test",
  loadConfig: () => ({ sidecarToken: state.sidecarToken }), // secret-scan-ok: test fixture
}));

vi.mock("@/gateway/playerOneAuthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/playerOneAuthApi")>()),
  createPlayerOneAuthApi: (_baseUrl: string, getToken: () => string) => {
    state.getToken = getToken;
    return {
      createDeviceCode: state.createDeviceCode,
      deviceCodeStatus: state.deviceCodeStatus,
      decideDeviceCode: state.decideDeviceCode,
      withdrawDeviceCode: state.withdrawDeviceCode,
    };
  },
}));

// What each QR code drawn on the page holds, read as it is made.
const qrTexts = vi.hoisted(() => [] as string[]);
vi.mock("qrcode-generator", async (importOriginal) => {
  const real = (await importOriginal<{ default: typeof import("qrcode-generator") }>()).default;
  const wrapped = (...args: Parameters<typeof real>) => {
    const qr = real(...args);
    const addData = qr.addData.bind(qr);
    qr.addData = (...data: Parameters<typeof addData>) => {
      qrTexts.push(String(data[0]));
      return addData(...data);
    };
    return qr;
  };
  return { default: wrapped };
});

import { PlayerOneAuthHttpError } from "@/gateway/playerOneAuthApi";
import ConnectPhone from "@/pages/ConnectPhone";

afterEach(async () => {
  cleanup();
  qrTexts.length = 0;
  // The page takes its code back after it unmounts; let that land in this test, not the next.
  await new Promise((resolve) => setTimeout(resolve, 0));
  vi.clearAllMocks();
  state.sidecarToken = "session-token";
});

describe("Sign in a phone", () => {
  it("shows the code as a verified https link on 1p.dev, its secrets after the #", async () => {
    state.createDeviceCode.mockResolvedValue({ code: "the-code" });
    state.deviceCodeStatus.mockResolvedValue({ state: "waiting" });

    render(
      <MemoryRouter>
        <ConnectPhone />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Android" }));
    await waitFor(() => expect(qrTexts.length).toBeGreaterThan(0));
    const link = new URL(qrTexts[qrTexts.length - 1]);
    expect(link.origin + link.pathname).toBe("https://1p.dev/sidekick-app/sign-in");
    // Nothing a web server would receive: no query, and the path names no secret.
    expect(link.search).toBe("");
    const fields = new URLSearchParams(link.hash.slice(1));
    expect(fields.get("url")).toBe(window.location.origin);
    expect(fields.get("code")).toBe("the-code");
    expect(fields.get("verifier")).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    // The code itself still names the app's own way back, which the instance takes from a phone.
    expect(state.createDeviceCode.mock.calls[0][0]).toMatchObject({ platform: "android", redirectUri: "https://1p.dev/sidekick-app/connect" });
  });

  it("asks for a code that waits for approval, then asks about the phone that scanned it", async () => {
    state.createDeviceCode.mockResolvedValue({ code: "the-code" });
    state.deviceCodeStatus
      .mockResolvedValueOnce({ state: "waiting" })
      .mockResolvedValue({ state: "claimed", deviceName: "contributor's iPhone", platform: "ios", confirmationCode: "042917" });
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
    expect(question.textContent).toContain("contributor's iPhone (iPhone or iPad)");
    // The digits the phone shows, for the person to compare before approving.
    expect(question.textContent).toContain("042917");
    state.deviceCodeStatus.mockResolvedValueOnce({ state: "approved" }).mockResolvedValue({ state: "gone" });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(state.decideDeviceCode).toHaveBeenCalledWith("the-code", true));
    expect(await screen.findByText("Approved. The phone is signing in now.")).toBeTruthy();
    // It keeps asking until the phone has used the code, and an approved code is never taken back.
    expect(
      await screen.findByText("The phone used the code. It is in Devices once it has signed in.", {}, { timeout: 5000 }),
    ).toBeTruthy();
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.withdrawDeviceCode).not.toHaveBeenCalled();
  }, 15_000);

  it("takes back the code on New code and when the page is left", async () => {
    state.createDeviceCode.mockResolvedValueOnce({ code: "first" }).mockResolvedValue({ code: "second" });
    state.deviceCodeStatus.mockResolvedValue({ state: "waiting" });
    state.withdrawDeviceCode.mockResolvedValue(undefined);
    render(
      <MemoryRouter>
        <ConnectPhone />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "iPhone or iPad" }));
    await screen.findByRole("img", { name: "QR code to sign in Sidekick on your phone" });
    fireEvent.click(screen.getByRole("button", { name: "New code" }));
    await waitFor(() => expect(state.withdrawDeviceCode).toHaveBeenCalledWith("first"));
    await waitFor(() => expect(state.createDeviceCode).toHaveBeenCalledTimes(2));
    await screen.findByRole("img", { name: "QR code to sign in Sidekick on your phone" });
    cleanup();
    await waitFor(() => expect(state.withdrawDeviceCode).toHaveBeenLastCalledWith("second"));
  });

  it("a phone that is not the person's spends the code", async () => {
    state.createDeviceCode.mockResolvedValue({ code: "the-code" });
    state.deviceCodeStatus.mockResolvedValue({
      state: "claimed",
      deviceName: "Unknown phone",
      platform: "android",
      confirmationCode: "123456",
    });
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

  it("reads the session token at each call, so a refreshed one is used", async () => {
    state.createDeviceCode.mockResolvedValue({ code: "the-code" });
    state.deviceCodeStatus.mockResolvedValue({ state: "waiting" });
    render(
      <MemoryRouter>
        <ConnectPhone />
      </MemoryRouter>,
    );
    expect(state.getToken?.()).toBe("session-token");
    state.sidecarToken = "refreshed-token"; // secret-scan-ok: test fixture
    expect(state.getToken?.()).toBe("refreshed-token");
  });

  it("says the session ended when a poll is refused, and stops asking", async () => {
    state.createDeviceCode.mockResolvedValue({ code: "the-code" });
    state.deviceCodeStatus.mockRejectedValue(new PlayerOneAuthHttpError(401, "Unauthorized", null, "401 Unauthorized"));

    render(
      <MemoryRouter>
        <ConnectPhone />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "iPhone or iPad" }));
    expect(
      await screen.findByText("Your sign in here has ended. Reload the page and sign in again.", {}, { timeout: 5000 }),
    ).toBeTruthy();
    const asked = state.deviceCodeStatus.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(state.deviceCodeStatus.mock.calls.length).toBe(asked);
  }, 10_000);
});
