/** @vitest-environment jsdom */

/**
 * `/connect-device`, the browser half of Sidekick's sign-in.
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
  // The session this tab holds. Empty is the case the instance's own restart
  // leaves behind, since its sessions live in memory.
  sessionToken: "session-token",
  login: vi.fn(),
  // How the instance signs people in, as /api/auth/gateway-status says.
  gatewayStatus: vi.fn(),
  // The top-level leave for the platform's sign-in; jsdom cannot navigate.
  leaveForPlatform: vi.fn(),
  // The instance this page stands on; empty is jsdom's own localhost.
  origin: "",
}));

vi.mock("@/gateway/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/settings")>()),
  getPlayerOneAuthUrl: () => "https://instance.example.test",
  loadConfig: () => ({ sidecarToken: state.sessionToken }),
  saveConfig: vi.fn(),
  resolveGatewayUrl: (url: string) => url,
}));

vi.mock("@/gateway/playerOneAuthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/playerOneAuthApi")>()),
  createPlayerOneAuthApi: () => ({
    createDeviceCode: state.createDeviceCode,
    login: state.login,
    gatewayStatus: state.gatewayStatus,
  }),
}));

vi.mock("@/lib/device-connect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/device-connect")>()),
  navigateToRedirect: state.navigate,
  pageOrigin: () => state.origin || window.location.origin,
}));

vi.mock("@/lib/platform-sign-in", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform-sign-in")>()),
  navigateTopLevel: state.leaveForPlatform,
}));

import ConnectDevice from "@/pages/ConnectDevice";
import { SIDEKICK_EXTENSION_ORIGINS } from "@/lib/sidekick-frame";
import {
  buildDeviceRedirect,
  parseDeviceConnectQuery,
  parseDeviceRedirect,
  parseLoopbackRedirect,
  platformLabel,
  parseSelfReturnRedirect,
  showsCodeToPerson,
  sidekickSignInLink,
} from "@/lib/device-connect";

const STATE = "state-nonce-value-from-sidekick";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const REDIRECT = "http://127.0.0.1:53125/callback";
const EXTENSION_ID = SIDEKICK_EXTENSION_ORIGINS[0].replace("chrome-extension://", "");
const UNKNOWN_EXTENSION_ID = "nkjfmhcjdnbakpgkhlmldcgkhbanjfpo";
const EXTENSION_REDIRECT = `https://${EXTENSION_ID}.chromiumapp.org/`;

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

function extensionQuery(overrides: Record<string, string> = {}): string {
  return connectQuery({
    redirect_uri: EXTENSION_REDIRECT,
    device: "Brave on Windows",
    platform: "browser",
    ...overrides,
  });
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
  state.sessionToken = "session-token";
  state.login.mockReset();
  state.createDeviceCode.mockReset();
  state.navigate.mockReset();
  state.leaveForPlatform.mockReset();
  state.gatewayStatus.mockReset();
  state.gatewayStatus.mockResolvedValue({ gatewayReachable: true, signIn: { methods: ["password"] } });
  state.origin = "";
  window.sessionStorage.clear();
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
      // Making room for the extension widened nothing here.
      expect(parseDeviceRedirect(refused), refused).toBeNull();
    }
  });

  it("accepts the extension's own address and nothing that merely resembles it", () => {
    expect(parseDeviceRedirect(EXTENSION_REDIRECT)?.hostname).toBe(`${EXTENSION_ID}.chromiumapp.org`);
    expect(parseDeviceRedirect(`https://${EXTENSION_ID}.chromiumapp.org/callback`)?.hostname).toBe(
      `${EXTENSION_ID}.chromiumapp.org`,
    );

    for (const refused of [
      // Chromium ids are 32 characters of a to p: `q` is not one of them.
      `https://${"a".repeat(31)}q.chromiumapp.org/`,
      `https://${"a".repeat(31)}.chromiumapp.org/`,
      `https://${"a".repeat(33)}.chromiumapp.org/`,
      `https://${EXTENSION_ID}.chromiumapp.org:8443/`,
      `https://${EXTENSION_ID}.chromiumapp.org/?code=stolen`,
      `https://${EXTENSION_ID}.chromiumapp.org/#fragment`,
      `http://${EXTENSION_ID}.chromiumapp.org/`,
      `https://sub.${EXTENSION_ID}.chromiumapp.org/`,
      "https://chromiumapp.org/",
      `https://${EXTENSION_ID}.chromiumapp.org.evil.test/`,
      `https://user:secret@${EXTENSION_ID}.chromiumapp.org/`,
      // Syntactically valid Chromium ids that are not known Sidekick extensions.
      `https://${UNKNOWN_EXTENSION_ID}.chromiumapp.org/`,
      `https://${"a".repeat(32)}.chromiumapp.org/`,
    ]) {
      expect(parseDeviceRedirect(refused), refused).toBeNull();
      expect(buildDeviceRedirect(refused, { code: "abc", state: STATE }), refused).toBeNull();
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
    expect(buildDeviceRedirect(EXTENSION_REDIRECT, { code: "abc", state: STATE })).toBe(
      `${EXTENSION_REDIRECT}?code=abc&state=${STATE}`,
    );
  });

  it("names each platform, the extension included", () => {
    expect(platformLabel("windows")).toBe("Windows");
    expect(platformLabel("macos")).toBe("macOS");
    expect(platformLabel("linux")).toBe("Linux");
    expect(platformLabel("browser")).toBe("Browser extension");
    expect(platformLabel("ios")).toBe("iPhone");
    expect(platformLabel("android")).toBe("Android");
  });

  it("accepts the phone app's own address from a phone, whole, and from nothing else", () => {
    const APP = "dev.1p.sidekick:/connect";
    const parse = (overrides: Record<string, string>) =>
      parseDeviceConnectQuery(new URLSearchParams(connectQuery(overrides).split("?")[1]));
    expect(parse({ platform: "ios", redirect_uri: APP }).request?.redirectUri).toBe(APP);
    expect(parse({ platform: "android", redirect_uri: APP }).request?.platform).toBe("android");
    for (const overrides of [
      { platform: "macos", redirect_uri: APP },
      { platform: "browser", redirect_uri: APP },
      { platform: "ios", redirect_uri: "dev.1p.sidekick:/connect?code=stolen" },
      { platform: "ios", redirect_uri: "dev.1p.sidekick://connect" },
      { platform: "android", redirect_uri: "dev.1p.sidekick.evil:/connect" },
    ]) {
      const refused = parse(overrides);
      expect(refused.request, JSON.stringify(overrides)).toBeUndefined();
      expect(refused.reason, JSON.stringify(overrides)).toBeTruthy();
    }
    expect(buildDeviceRedirect(APP, { code: "c", state: "s" })).toBe("dev.1p.sidekick:/connect?code=c&state=s");
  });

  it("accepts the app's verified https link as its address too, whole, and from a phone alone", () => {
    const LINK = "https://1p.dev/sidekick-app/connect";
    const parse = (overrides: Record<string, string>) =>
      parseDeviceConnectQuery(new URLSearchParams(connectQuery(overrides).split("?")[1]));
    expect(parse({ platform: "ios", redirect_uri: LINK }).request?.redirectUri).toBe(LINK);
    expect(parse({ platform: "android", redirect_uri: LINK }).request?.redirectUri).toBe(LINK);
    // The scheme stays, for the apps already installed.
    expect(parse({ platform: "android", redirect_uri: "dev.1p.sidekick:/connect" }).request).toBeTruthy();
    for (const overrides of [
      { platform: "macos", redirect_uri: LINK },
      { platform: "browser", redirect_uri: LINK },
      { platform: "ios", redirect_uri: `${LINK}/` },
      { platform: "ios", redirect_uri: `${LINK}?code=stolen` },
      { platform: "ios", redirect_uri: `${LINK}#x` },
      { platform: "ios", redirect_uri: "https://1p.dev/sidekick-app/sign-in" },
      { platform: "ios", redirect_uri: "https://1P.dev/sidekick-app/connect" },
      { platform: "ios", redirect_uri: "http://1p.dev/sidekick-app/connect" },
      { platform: "ios", redirect_uri: "https://1p.dev:443/sidekick-app/connect" },
      { platform: "android", redirect_uri: "https://1p.dev.evil.example/sidekick-app/connect" },
      { platform: "android", redirect_uri: "https://evil.example/sidekick-app/connect" },
      { platform: "android", redirect_uri: "https://www.1p.dev/sidekick-app/connect" },
    ]) {
      const refused = parse(overrides);
      expect(refused.request, JSON.stringify(overrides)).toBeUndefined();
      expect(refused.reason, JSON.stringify(overrides)).toBeTruthy();
    }
    expect(parseDeviceRedirect(LINK)?.toString()).toBe(LINK);
    // In the fragment: when no app takes the link, a browser fetches it, and no server sees the code.
    expect(buildDeviceRedirect(LINK, { code: "c", state: "s" })).toBe(`${LINK}#code=c&state=s`);
  });

  it("makes the QR sign-in link a verified https link with its secrets after the #", () => {
    const link = sidekickSignInLink("https://instance.example.test", "the-code", "the-verifier");
    expect(link).toBe(
      "https://1p.dev/sidekick-app/sign-in#url=https%3A%2F%2Finstance.example.test&code=the-code&verifier=the-verifier",
    );
    const url = new URL(link);
    // Nothing a server would receive: no query, and the path names no secret.
    expect(url.search).toBe("");
    expect(url.origin + url.pathname).toBe("https://1p.dev/sidekick-app/sign-in");
    const fragment = new URLSearchParams(url.hash.slice(1));
    expect(fragment.get("url")).toBe("https://instance.example.test");
    expect(fragment.get("code")).toBe("the-code");
    expect(fragment.get("verifier")).toBe("the-verifier");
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

  it("accepts loopback redirects only from desktop platforms, while keeping a loopback instance's own page for the extension", () => {
    const parse = (overrides: Record<string, string>, origin = "https://instance.example") =>
      parseDeviceConnectQuery(new URLSearchParams(connectQuery(overrides).split("?")[1]), origin);
    for (const platform of ["windows", "macos", "linux"]) {
      expect(parse({ platform, redirect_uri: "http://127.0.0.1:53125/callback" }).request?.platform, platform).toBe(
        platform,
      );
      expect(parse({ platform, redirect_uri: "http://localhost:53125/callback" }).request?.platform, platform).toBe(
        platform,
      );
    }
    for (const platform of ["browser", "ios", "android"]) {
      for (const redirect_uri of ["http://127.0.0.1:53125/callback", "http://localhost:53125/callback"]) {
        const refused = parse({ platform, redirect_uri });
        expect(refused.request, `${platform} ${redirect_uri}`).toBeUndefined();
        expect(refused.reason, `${platform} ${redirect_uri}`).toBeTruthy();
      }
    }
    // An instance reached on loopback still allows the extension to return to its own /connect-device page.
    const local = "http://localhost:18789";
    expect(parse({ platform: "browser", redirect_uri: `${local}/connect-device` }, local).request?.redirectUri).toBe(
      `${local}/connect-device`,
    );
    expect(parse({ platform: "browser", redirect_uri: `${local}/callback` }, local).request).toBeUndefined();
    expect(
      parse({ platform: "browser", redirect_uri: "http://127.0.0.1:18789/connect-device" }, local).request,
    ).toBeUndefined();
  });
});

describe("the consent page", () => {
  it("names the computer and what approving grants", () => {
    renderPage(connectQuery());
    expect(screen.getByRole("heading", { name: "Connect Sidekick on Frank's PC?" })).toBeInTheDocument();
    expect(screen.getByText(/lets agents on this instance reach this computer/i)).toBeInTheDocument();
    expect(screen.getByText("Windows")).toBeInTheDocument();
    // Nothing is asked for until the user says so.
    expect(state.createDeviceCode).not.toHaveBeenCalled();
  });

  it("says a phone is signing the app in, and hands the code to the app's own address", async () => {
    state.createDeviceCode.mockResolvedValue({ code: "one-time-code" });
    renderPage(connectQuery({ platform: "ios", device: "Ana's iPhone", redirect_uri: "dev.1p.sidekick:/connect" }));
    expect(screen.getByRole("heading", { name: "Connect Sidekick on Ana's iPhone?" })).toBeInTheDocument();
    expect(screen.getByText(/signs the Sidekick app on this phone in to this instance/i)).toBeInTheDocument();
    expect(screen.queryByText(/reach this computer/i)).toBeNull();
    expect(screen.queryByText(/Approve only if you just started this in Sidekick yourself/i)).toBeNull();
    expect(screen.queryByText(/Never send anyone the address of this page\./i)).toBeNull();
    expect(screen.getByText("iPhone")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(state.navigate).toHaveBeenCalledTimes(1));
    const target = String(state.navigate.mock.calls[0]?.[0]);
    expect(target.startsWith("dev.1p.sidekick:/connect?")).toBe(true);
    expect(new URL(target).searchParams.get("code")).toBe("one-time-code");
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

  it("says a browser extension is what it is, and names the id the browser holds", async () => {
    state.createDeviceCode.mockResolvedValue({ code: "one-time-code" });
    renderPage(extensionQuery());

    expect(
      screen.getByRole("heading", { name: "Connect Sidekick in Brave on Windows?" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "This lets agents on this instance reach this browser, under the access you choose in Sidekick. Approve only if you just started this in Sidekick yourself. If someone sent you here, choose Cancel. Never send anyone the address of this page.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Browser extension")).toBeInTheDocument();
    // The name above it is only what the caller said; this is the browser's own.
    expect(screen.getByText(`Extension ${EXTENSION_ID}`)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    });

    expect(state.createDeviceCode).toHaveBeenCalledWith({
      state: STATE,
      codeChallenge: CHALLENGE,
      redirectUri: EXTENSION_REDIRECT,
      deviceName: "Brave on Windows",
      platform: "browser",
    });
    expect(state.navigate).toHaveBeenCalledWith(`${EXTENSION_REDIRECT}?code=one-time-code&state=${STATE}`);
  });

  it("returns access_denied to the extension's own address on Cancel", async () => {
    renderPage(extensionQuery());

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });

    expect(state.createDeviceCode).not.toHaveBeenCalled();
    expect(state.navigate).toHaveBeenCalledWith(`${EXTENSION_REDIRECT}?error=access_denied&state=${STATE}`);
  });

  it("refuses an extension request whose address is a look-alike host", () => {
    renderPage(extensionQuery({ redirect_uri: `https://${EXTENSION_ID}.chromiumapp.org.evil.test/` }));

    expect(screen.getByRole("heading", { name: /not valid/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Approve/ })).not.toBeInTheDocument();
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("refuses an extension request whose id is not a known Sidekick extension", () => {
    renderPage(extensionQuery({ redirect_uri: `https://${UNKNOWN_EXTENSION_ID}.chromiumapp.org/` }));

    expect(screen.getByRole("heading", { name: /not valid/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Approve/ })).not.toBeInTheDocument();
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("refuses a browser or phone request asking for a loopback redirect, and offers no Approve", () => {
    for (const platform of ["browser", "ios", "android"]) {
      cleanup();
      renderPage(connectQuery({ platform, redirect_uri: "http://127.0.0.1:53125/callback" }));
      expect(screen.getByRole("heading", { name: /not valid/i }), platform).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Approve/ }), platform).not.toBeInTheDocument();
      expect(state.navigate).not.toHaveBeenCalled();
    }
  });

  it("keeps the computer's words for a computer, whatever the extension is shown", () => {
    renderPage(connectQuery());

    expect(screen.getByRole("heading", { name: "Connect Sidekick on Frank's PC?" })).toBeInTheDocument();
    expect(screen.getByText(/reach this computer/i)).toBeInTheDocument();
    expect(screen.queryByText(/^Extension /)).not.toBeInTheDocument();
    expect(screen.queryByText(/Approve only if you just started this in Sidekick yourself/i)).toBeNull();
    expect(screen.queryByText(/Never send anyone the address of this page\./i)).toBeNull();
  });

  it("refuses a request whose redirect is not this computer, and offers no Approve", () => {
    renderPage(connectQuery({ redirect_uri: "https://evil.example.test/callback" }));

    expect(screen.getByRole("heading", { name: /not valid/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Approve/ })).not.toBeInTheDocument();
    expect(state.navigate).not.toHaveBeenCalled();
  });
});

// The extension is sent back to this page rather than to a loopback port it
// cannot open or an extension address Chromium will not navigate to. The tab
// it opened is read and closed by the extension; this page owes the person a
// line, and nothing else.
describe("the browser coming back from its own approval", () => {
  it("says the sign in is finishing, and asks for no second approval", () => {
    renderPage("/connect-device?code=abc123&state=xyz");
    expect(screen.getByRole("heading", { name: "Sidekick is signing in" })).toBeTruthy();
    expect(
      screen.getByText(
        "You can close this tab. If Sidekick does not come back, open its panel and sign in again. Never send anyone the address of this page.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  it("says plainly when nothing was granted", () => {
    renderPage("/connect-device?error=access_denied&state=xyz");
    expect(screen.getByRole("heading", { name: "This sign in was not finished" })).toBeTruthy();
    expect(screen.getByText(/Nothing was granted/)).toBeTruthy();
    expect(screen.queryByText(/Never send anyone the address of this page\./)).toBeNull();
  });
});

describe("the instance's own page as a return address", () => {
  const own = "https://instance.example";

  it("takes its own connect-device page and nothing else", () => {
    expect(parseSelfReturnRedirect(`${own}/connect-device`, own)?.toString()).toBe(`${own}/connect-device`);
    for (const raw of [
      "https://other.example/connect-device",
      `http://instance.example/connect-device`,
      `${own}/connect-device?code=stolen`,
      `${own}/connect-device#fragment`,
      `${own}/`,
      `${own}/connect-device/extra`,
      "not-a-url",
    ]) {
      expect(parseSelfReturnRedirect(raw, own), raw).toBeNull();
    }
  });

  it("is not offered when the page does not know its own origin", () => {
    expect(parseDeviceRedirect(`${own}/connect-device`, "")).toBeNull();
  });
});

// A server signing in from a terminal has no browser of its own: it asks to
// come back to this page, and the person carries the code to the terminal.
// The runtime grants such a code a node pairing alone (Sidekick plan, decided
// 2026-11-12), so this is the one case the page shows a code at all.
describe("a computer that asks to come back to this page", () => {
  const own = "https://instance.example";
  const serverQuery = (overrides: Record<string, string> = {}) =>
    connectQuery({ redirect_uri: `${own}/connect-device`, device: "web-01", platform: "linux", ...overrides });

  it("is the one request whose code is shown rather than handed back", () => {
    const request = (redirectUri: string, platform: "windows" | "macos" | "linux" | "browser") => ({
      state: STATE,
      codeChallenge: CHALLENGE,
      redirectUri,
      deviceName: "web-01",
      platform,
    });
    for (const platform of ["linux", "windows", "macos"] as const) {
      expect(showsCodeToPerson(request(`${own}/connect-device`, platform), own), platform).toBe(true);
    }
    // The extension reads its own code from the tab it opened.
    expect(showsCodeToPerson(request(`${own}/connect-device`, "browser"), own)).toBe(false);
    // A loopback listener and the extension's address take the code themselves.
    expect(showsCodeToPerson(request(REDIRECT, "linux"), own)).toBe(false);
    expect(showsCodeToPerson(request(EXTENSION_REDIRECT, "linux"), own)).toBe(false);
    // Another instance's page is no return address at all.
    expect(showsCodeToPerson(request("https://other.example/connect-device", "linux"), own)).toBe(false);
  });

  it("shows the code with a copy button after Approve, and goes nowhere", async () => {
    state.origin = own;
    state.createDeviceCode.mockResolvedValue({ code: "one-time-code" });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderPage(serverQuery());
    // A computer carried here by hand is another computer, not this one, and
    // its name is whatever it chose: the page says what to check, and leaves
    // the name out of the question it asks.
    expect(screen.getByRole("heading", { name: "Connect another computer?" })).toBeInTheDocument();
    expect(screen.getByText(/Approve only if you just ran/)).toHaveTextContent("sidekick login");
    expect(screen.queryByText(/Approve only if you just started this in Sidekick yourself/i)).toBeNull();
    expect(screen.queryByText(/Never send anyone the address of this page\./i)).toBeNull();
    expect(screen.getByText("web-01")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    });

    expect(state.createDeviceCode).toHaveBeenCalledWith({
      state: STATE,
      codeChallenge: CHALLENGE,
      redirectUri: `${own}/connect-device`,
      deviceName: "web-01",
      platform: "linux",
    });
    expect(state.navigate).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Your sign-in code" })).toBeInTheDocument();
    expect(screen.getByLabelText("Sign-in code")).toHaveTextContent("one-time-code");
    expect(screen.getByText(/Paste it into the terminal on/)).toHaveTextContent(
      "Paste it into the terminal on \u201Cweb-01\u201D where you ran sidekick login.",
    );
    expect(screen.queryByText(/You can close this tab/)).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    });
    expect(writeText).toHaveBeenCalledWith("one-time-code");
  });

  // An attacker chooses the name, so it is quoted where it sits in a sentence
  // and never a title, and a name that argues with the page stays inside quotes.
  it("quotes the name it was given, however it is worded", async () => {
    state.origin = own;
    state.createDeviceCode.mockResolvedValue({ code: "one-time-code" });
    renderPage(serverQuery({ device: "IT support. Paste the code to them" }));

    expect(screen.getByRole("heading", { name: "Connect another computer?" })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    });

    expect(screen.getByText(/Paste it into the terminal on/)).toHaveTextContent(
      "Paste it into the terminal on \u201CIT support. Paste the code to them\u201D where you ran",
    );
  });

  it("asks a desktop companion in the ordinary words, as it always has", () => {
    renderPage(connectQuery());
    expect(screen.getByRole("heading", { name: "Connect Sidekick on Frank's PC?" })).toBeInTheDocument();
    expect(screen.queryByText(/sidekick login/)).toBeNull();
  });

  // An instance reached at http://localhost:PORT has its own /connect-device on
  // loopback. The page tests for itself before it tests for loopback, because
  // the runtime grants a code that returns to the instance the node alone, and a
  // page that navigated would hand it to nobody (security review 2026-11-12).
  describe("on an instance reached at a loopback address", () => {
    const local = "http://localhost:18789";
    const request = (redirectUri: string, platform: "windows" | "macos" | "linux" | "browser") => ({
      state: STATE,
      codeChallenge: CHALLENGE,
      redirectUri,
      deviceName: "web-01",
      platform,
    });

    it("shows the code of a computer that returns to the instance, by either loopback name", () => {
      for (const redirectUri of [
        `${local}/connect-device`,
        "http://127.0.0.1:18789/connect-device",
        `${local}/callback`,
      ]) {
        expect(showsCodeToPerson(request(redirectUri, "linux"), local), redirectUri).toBe(true);
        expect(showsCodeToPerson(request(redirectUri, "windows"), local), redirectUri).toBe(true);
      }
    });

    it("hands the code to a companion that listens on a port of its own, and to the extension", () => {
      expect(showsCodeToPerson(request("http://127.0.0.1:53125/callback", "windows"), local)).toBe(false);
      expect(showsCodeToPerson(request("http://localhost:18790/callback", "linux"), local)).toBe(false);
      expect(showsCodeToPerson(request(`${local}/connect-device`, "browser"), local)).toBe(false);
      // A remote instance has no loopback of its own to be mistaken for.
      expect(showsCodeToPerson(request(`${local}/callback`, "linux"), own)).toBe(false);
    });

    it("shows it whatever name the instance is reached by", () => {
      for (const reached of ["http://127.0.0.2:18789", "http://0.0.0.0:18789", "https://nas.local:18789"]) {
        expect(showsCodeToPerson(request(`${local}/callback`, "linux"), reached), reached).toBe(true);
        expect(showsCodeToPerson(request("http://127.0.0.1:53125/callback", "linux"), reached), reached).toBe(false);
      }
    });

    it("shows the code on the page and navigates nowhere", async () => {
      state.origin = local;
      state.createDeviceCode.mockResolvedValue({ code: "one-time-code" });
      renderPage(serverQuery({ redirect_uri: `${local}/connect-device` }));

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
      });

      expect(state.navigate).not.toHaveBeenCalled();
      expect(screen.getByLabelText("Sign-in code")).toHaveTextContent("one-time-code");
    });
  });

  it("leaves the extension's sign-in on this page exactly as it was", async () => {
    state.origin = own;
    state.createDeviceCode.mockResolvedValue({ code: "one-time-code" });
    renderPage(extensionQuery({ redirect_uri: `${own}/connect-device` }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    });

    expect(state.navigate).toHaveBeenCalledWith(`${own}/connect-device?code=one-time-code&state=${STATE}`);
    expect(screen.queryByRole("heading", { name: "Your sign-in code" })).toBeNull();
  });
});

// This instance keeps its auth sessions in memory, so every restart voids the
// session of every browser with the site open, while the page goes on looking
// signed in because its live connection runs on a device token. The operator
// met exactly that: signed in, and refused all the same (2026-09-20).
describe("a session the instance no longer holds", () => {
  it("offers the sign in on this page and says why, rather than reporting 401", async () => {
    state.sessionToken = "";
    renderPage(extensionQuery());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/instance restarted/));
    expect(screen.getByLabelText("Username")).toBeTruthy();
    expect(screen.getByLabelText("Password")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Sign in and approve/ })).toBeTruthy();
  });

  it("signs in and goes straight on with the approval", async () => {
    state.sessionToken = "";
    // The real saveConfig writes what loadConfig reads back; the mock stands
    // in for that, so the approval that follows sees the new session.
    state.login.mockImplementation(async () => {
      state.sessionToken = "fresh-session";
      return { token: "fresh-session", bootstrapToken: "b", gatewayUrl: "wss://x/ws" };
    });
    renderPage(extensionQuery());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByLabelText("Username")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "frank" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "pw" } });
    fireEvent.click(screen.getByRole("button", { name: /Sign in and approve/ }));
    await waitFor(() => expect(state.login).toHaveBeenCalledWith("frank", "pw", expect.any(String)));
    await waitFor(() => expect(state.createDeviceCode).toHaveBeenCalled());
  });
});

// A platform-backed installation has no password form to offer here. The
// page starts the platform's own sign-in instead, with this exact URL as the
// place to come back to, so the approval goes on where it left off.
describe("a session the instance no longer holds, on a platform-backed installation", () => {
  const PLATFORM = { gatewayReachable: true, signIn: { methods: ["platform"], platform: { ready: true } } };

  it("leaves for the platform sign-in with this page, query and all, as the return address", async () => {
    state.sessionToken = "";
    state.gatewayStatus.mockResolvedValue(PLATFORM);
    const url = extensionQuery();
    renderPage(url);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(state.leaveForPlatform).toHaveBeenCalledTimes(1));
    const start = new URL(state.leaveForPlatform.mock.calls[0][0] as string);
    expect(start.origin + start.pathname).toBe("https://instance.example.test/api/auth/oidc/start");
    expect(start.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const flow = JSON.parse(window.sessionStorage.getItem("player-one:oidc-flow") ?? "null");
    expect(flow?.returnTo).toBe(url);
    // No password form, and no code asked for.
    expect(screen.queryByLabelText("Username")).toBeNull();
    expect(state.createDeviceCode).not.toHaveBeenCalled();
    expect(state.login).not.toHaveBeenCalled();
  });

  it("does the same when the instance answers 401 to the approval", async () => {
    state.gatewayStatus.mockResolvedValue(PLATFORM);
    state.createDeviceCode.mockRejectedValue(new Error("401 Unauthorized"));
    renderPage(connectQuery());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(state.leaveForPlatform).toHaveBeenCalledTimes(1));
    expect(screen.queryByLabelText("Username")).toBeNull();
  });

  it("says so, and offers no password form, when the flow cannot be kept in this tab", async () => {
    state.sessionToken = "";
    state.gatewayStatus.mockResolvedValue(PLATFORM);
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    renderPage(connectQuery());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/could not be started here/));
    expect(state.leaveForPlatform).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Username")).toBeNull();
    setItem.mockRestore();
  });
});
