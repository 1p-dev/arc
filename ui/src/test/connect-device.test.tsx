/** @vitest-environment jsdom */

/**
 * `/connect-device`, the browser half of Easy Rider's sign-in.
 *
 * Two things are load-bearing here and neither is cosmetic. The page hands a
 * one-time code to whatever `redirect_uri` says, so the loopback guard is the
 * difference between a sign-in and an open redirect; and the code is only ever
 * asked for after the user presses Approve, so Cancel must leave without one.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  createDeviceCode: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@/gateway/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/settings")>()),
  getEasyAuthUrl: () => "https://instance.example.test",
  loadConfig: () => ({ sidecarToken: "session-token" }),
}));

vi.mock("@/gateway/easyAuthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/easyAuthApi")>()),
  createEasyAuthApi: () => ({ createDeviceCode: state.createDeviceCode }),
}));

vi.mock("@/lib/device-connect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/device-connect")>()),
  navigateToRedirect: state.navigate,
}));

import ConnectDevice from "@/pages/ConnectDevice";
import { buildDeviceRedirect, parseDeviceConnectQuery, parseLoopbackRedirect } from "@/lib/device-connect";

const STATE = "state-nonce-value-from-rider";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const REDIRECT = "http://127.0.0.1:53125/callback";

function connectQuery(overrides: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    state: STATE,
    code_challenge: CHALLENGE,
    redirect_uri: REDIRECT,
    device: "Frank's PC",
    platform: "windows",
    ...overrides,
  });
  return `/connect-device?${params.toString()}`;
}

function renderPage(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/connect-device" element={<ConnectDevice />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.createDeviceCode.mockReset();
  state.navigate.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("the redirect guard", () => {
  it("accepts only plain http on the companion's own loopback", () => {
    expect(parseLoopbackRedirect("http://127.0.0.1:53125/callback")?.hostname).toBe("127.0.0.1");
    expect(parseLoopbackRedirect("http://localhost:1/callback")?.hostname).toBe("localhost");

    for (const refused of [
      "https://127.0.0.1:53125/callback",
      "http://127.0.0.1.evil.example.test/callback",
      "http://evil.example.test/callback",
      "http://localhost.evil.example.test/callback",
      "file:///tmp/callback",
      "javascript:alert(1)",
      "/callback",
      "",
    ]) {
      expect(parseLoopbackRedirect(refused), refused).toBeNull();
    }
  });

  it("attaches the outcome to the loopback URL and refuses to build anything else", () => {
    expect(buildDeviceRedirect(REDIRECT, { code: "abc", state: STATE })).toBe(
      `http://127.0.0.1:53125/callback?code=abc&state=${STATE}`,
    );
    // An existing query on the listener's URL survives.
    expect(buildDeviceRedirect("http://localhost:53125/callback?keep=1", { error: "access_denied" })).toBe(
      "http://localhost:53125/callback?keep=1&error=access_denied",
    );
    expect(buildDeviceRedirect("https://evil.example.test/callback", { code: "abc" })).toBeNull();
  });

  it("refuses a request that is missing or malformed", () => {
    expect(parseDeviceConnectQuery(new URLSearchParams(connectQuery().split("?")[1])).request).toBeTruthy();
    const cases: Record<string, string>[] = [
      { state: "short" },
      { state: "spaces are not base64url" },
      { code_challenge: CHALLENGE.slice(0, 42) },
      { redirect_uri: "https://evil.example.test/callback" },
      { device: "  " },
      { device: "d".repeat(65) },
      { platform: "freebsd" },
    ];
    for (const overrides of cases) {
      const query = connectQuery(overrides).split("?")[1];
      const refused = parseDeviceConnectQuery(new URLSearchParams(query));
      expect(refused.request, JSON.stringify(overrides)).toBeUndefined();
      expect(refused.reason, JSON.stringify(overrides)).toBeTruthy();
    }
  });
});

describe("the consent page", () => {
  it("names the computer and what approving grants", () => {
    renderPage(connectQuery());
    expect(screen.getByRole("heading", { name: "Connect Easy Rider on Frank's PC?" })).toBeInTheDocument();
    expect(screen.getByText(/lets agents on this instance reach this computer/i)).toBeInTheDocument();
    expect(screen.getByText("Windows")).toBeInTheDocument();
    // Nothing is asked for until the user says so.
    expect(state.createDeviceCode).not.toHaveBeenCalled();
  });

  it("asks for a code on Approve and hands it to the loopback listener with the state", async () => {
    state.createDeviceCode.mockResolvedValue({ code: "one-time-code" });
    renderPage(connectQuery());

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    });

    expect(state.createDeviceCode).toHaveBeenCalledWith({
      state: STATE,
      codeChallenge: CHALLENGE,
      redirectUri: REDIRECT,
      deviceName: "Frank's PC",
      platform: "windows",
    });
    expect(state.navigate).toHaveBeenCalledWith(
      `http://127.0.0.1:53125/callback?code=one-time-code&state=${STATE}`,
    );
  });

  it("returns access_denied on Cancel without minting anything", async () => {
    renderPage(connectQuery());

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });

    expect(state.createDeviceCode).not.toHaveBeenCalled();
    expect(state.navigate).toHaveBeenCalledWith(
      `http://127.0.0.1:53125/callback?error=access_denied&state=${STATE}`,
    );
  });

  it("shows a failure in place and stays put", async () => {
    state.createDeviceCode.mockRejectedValue(new Error("Unauthorized"));
    renderPage(connectQuery());

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    });

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Unauthorized"));
    expect(state.navigate).not.toHaveBeenCalled();
    // Still answerable: the user can try again or cancel.
    expect(screen.getByRole("button", { name: /Approve/ })).toBeEnabled();
  });

  it("refuses a request whose redirect is not this computer, and offers no Approve", () => {
    renderPage(connectQuery({ redirect_uri: "https://evil.example.test/callback" }));

    expect(screen.getByRole("heading", { name: /not valid/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Approve/ })).not.toBeInTheDocument();
    expect(state.navigate).not.toHaveBeenCalled();
  });
});
