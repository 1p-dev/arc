/** @vitest-environment jsdom */

/**
 * "Sign in with Player One" on the login form (private-repo/1p/plans/platform-sign-in/PLAN.md, "UI").
 *
 * A platform-backed installation has no password form: one button leaves for
 * the gateway's start route with a challenge over a verifier this tab keeps,
 * and `/login?code=` finishes the sign-in exactly as a password login would.
 * Three things are load-bearing. The code is single use on the gateway, so
 * a remount must not spend it twice. The query is another origin's word, so
 * nothing from it is rendered beyond the codes we know. And inside the
 * Sidekick panel the page never leaves: the host signs the frame in.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const connect = vi.fn();
  return {
    gatewayStatus: vi.fn(),
    oidcComplete: vi.fn(),
    login: vi.fn(),
    connect,
    // One stable object, as the real gateway context is.
    gateway: { connect },
    leave: vi.fn(),
    framed: false,
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "disconnected", error: null }),
}));

vi.mock("@/gateway/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/settings")>()),
  getPlayerOneAuthUrl: () => "https://instance.example.test",
}));

vi.mock("@/gateway/playerOneAuthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/playerOneAuthApi")>()),
  createPlayerOneAuthApi: () => ({
    gatewayStatus: state.gatewayStatus,
    oidcComplete: state.oidcComplete,
    login: state.login,
  }),
}));

vi.mock("@/gateway/device-identity", () => ({
  loadOrCreateDeviceIdentity: async () => ({ deviceId: "device-1" }),
}));

vi.mock("@/lib/platform-sign-in", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform-sign-in")>()),
  navigateTopLevel: state.leave,
}));

vi.mock("@/lib/sidekick-frame", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sidekick-frame")>()),
  isFramedSidekickPanel: () => state.framed,
}));

import { SetupForm, resetSignInMemoryForTests } from "@/components/setup/SetupForm";
import { PlayerOneAuthHttpError } from "@/gateway/playerOneAuthApi";
import {
  PLATFORM_SIGN_IN_FLOW_KEY,
  challengeFor,
  forgetEndSessionLeave,
  isLeavingForEndSession,
  leaveForEndSession,
  readFlow,
} from "@/lib/platform-sign-in";
import { watchTopLevelNavigation } from "./helpers/top-level-navigation";

const PLATFORM = { gatewayReachable: true, signIn: { methods: ["platform"], platform: { ready: true } } };
const PASSWORD = { gatewayReachable: true, signIn: { methods: ["password"] } };
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const BUTTON = "Sign in with Player One";
const END_SESSION = "https://auth.example.test/connect/logout?id_token_hint=x&post_logout_redirect_uri=https%3A%2F%2Finstance.example.test%2Flogin&state=s"; // secret-scan-ok: test fixture URL

function loginAnswer() {
  return {
    token: "session-from-platform", // secret-scan-ok: test fixture
    bootstrapToken: "bootstrap-1", // secret-scan-ok: test fixture
    gatewayUrl: "wss://gw.example.test/ws",
    expiresInMs: 3_600_000,
    user: { id: "sub-1", username: "ada@example.test", role: "admin" }, // pii-ok: synthetic fixture
  };
}

function Location() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <SetupForm />
      <Location />
    </MemoryRouter>,
  );
}

function seedFlow(returnTo: string) {
  window.sessionStorage.setItem(PLATFORM_SIGN_IN_FLOW_KEY, JSON.stringify({ verifier: VERIFIER, returnTo }));
}

/** A `pageshow`, as a back/forward cache restore (`persisted`) or a fresh load fires it. */
function pageShow(persisted: boolean): Event {
  const event = new Event("pageshow");
  Object.defineProperty(event, "persisted", { value: persisted });
  return event;
}

function savedConfig(): Record<string, unknown> {
  return JSON.parse(window.localStorage.getItem("oc:gateway") ?? "{}");
}

beforeEach(() => {
  // Each case is a fresh page load: nothing remembered of the last probe,
  // and no logout leaving for the end-session page.
  resetSignInMemoryForTests();
  forgetEndSessionLeave();
  state.gatewayStatus.mockReset();
  state.gatewayStatus.mockResolvedValue(PLATFORM);
  state.oidcComplete.mockReset();
  state.login.mockReset();
  state.connect.mockReset();
  state.leave.mockReset();
  state.framed = false;
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("before the instance has said how it signs people in", () => {
  it("draws no form at all, then the one the instance names", async () => {
    let answer!: (value: typeof PLATFORM) => void;
    state.gatewayStatus.mockReturnValue(
      new Promise<typeof PLATFORM>((resolve) => {
        answer = resolve;
      }),
    );
    renderAt("/");
    // Nothing that the answer might take away: no fields, no button.
    expect(screen.getByRole("status", { name: /Checking how this installation signs you in/ })).toBeInTheDocument();
    expect(screen.queryByLabelText("Username")).toBeNull();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();

    await act(async () => {
      answer(PLATFORM);
    });
    // Platform-backed: the page leaves for the auth server on its own.
    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("status", { name: "Signing you in" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
    expect(screen.queryByLabelText("Username")).toBeNull();
  });

  it("falls back to the password form when the instance could not be asked, and keeps asking", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The client's fail-open answer carries no `signIn`: the runtime did not answer.
    state.gatewayStatus.mockResolvedValueOnce({ gatewayReachable: true }).mockResolvedValue(PLATFORM);
    renderAt("/");
    await screen.findByLabelText("Username");
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();

    // The next probe, ten seconds on, finds the instance back and platform-backed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
    expect(screen.queryByLabelText("Username")).toBeNull();
    expect(state.gatewayStatus).toHaveBeenCalledTimes(2);
  });

  it("draws the password form after a few seconds when the probe hangs, rather than nothing for good", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    state.gatewayStatus.mockReturnValue(new Promise(() => {}));
    renderAt("/");
    expect(screen.queryByLabelText("Username")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(await screen.findByLabelText("Username")).toBeInTheDocument();
  });
});

describe("a platform-backed installation's login page", () => {
  it("leaves for the auth server at once on a plain visit: no login page, no credentials", async () => {
    renderAt("/");
    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
    // While the departure is under way there is only the waiting icon: no
    // heading, no text, no button to blink into place before the page goes.
    expect(screen.getByRole("status", { name: "Signing you in" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
    expect(screen.queryByText("Use your Player One account to open this installation.")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Sign in" })).toBeNull();
    expect(screen.queryByLabelText("Username")).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
    // No login page at all while leaving: no branding panel, no heading.
    expect(screen.queryByText(/Your AI operations/)).toBeNull();
    expect(readFlow()?.returnTo).toBe("/");
  });

  it("leaves once per document, however many times the gate mounts the form", async () => {
    const first = renderAt("/");
    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
    first.unmount();
    renderAt("/");
    await screen.findByRole("button", { name: BUTTON });
    // A remount (the gate flips status around a connect) must not bounce again.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.leave).toHaveBeenCalledTimes(1);
  });

  it("keeps the password form, as it was, for an installation that signs in with one", async () => {
    state.gatewayStatus.mockResolvedValue(PASSWORD);
    renderAt("/");
    const username = await screen.findByLabelText("Username");
    expect(username).toHaveAttribute("name", "username");
    expect(username).toHaveAttribute("autocomplete", "username");
    const password = screen.getByLabelText("Password"); // secret-scan-ok: the password field, not a value
    expect(password).toHaveAttribute("name", "password");
    expect(password).toHaveAttribute("autocomplete", "current-password");
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
    expect(document.querySelector('[data-sign-in="required"]')).not.toBeNull();
  });

  it("leaves for the gateway's start route with a challenge over the verifier it kept, and remembers where it was", async () => {
    window.history.replaceState(null, "", "/connect-device?state=abc&device=Frank#top");
    renderAt("/connect-device?state=abc&device=Frank");

    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
    const flow = readFlow();
    expect(flow?.returnTo).toBe("/connect-device?state=abc&device=Frank#top");
    // The start URL names this page's own origin, so the gateway brings the
    // browser back to this host (the dev server, say) when it is one of the
    // registered redirect URIs, and to its default otherwise.
    expect(state.leave).toHaveBeenCalledWith(
      `https://instance.example.test/api/auth/oidc/start?code_challenge=${await challengeFor(flow!.verifier)}&origin=${encodeURIComponent(window.location.origin)}`,
    );
    expect(new URL(state.leave.mock.calls[0][0] as string).searchParams.get("origin")).toBe(window.location.origin);
    // Nothing was typed, so nothing was posted.
    expect(state.login).not.toHaveBeenCalled();
  });

  it("lets the button go again when the page comes back from the back/forward cache, and does not leave on its own again", async () => {
    renderAt("/");
    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
    // Left for the auth server: only the waiting icon until the page goes.
    expect(screen.getByRole("status", { name: "Signing you in" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();

    // A `pageshow` that is not a restore (a fresh load's) is not the signal.
    act(() => {
      window.dispatchEvent(pageShow(false));
    });
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();

    // Back on the auth server: the page is restored as it was left, and the
    // button must be pressable again.
    act(() => {
      window.dispatchEvent(pageShow(true));
    });
    expect(screen.getByRole("button", { name: BUTTON })).toBeEnabled();
    // A plain page: the notice and the button carry what the Sidekick shells
    // probe for, and none of the password form's split layout.
    expect(document.querySelector('[data-sign-in="required"]')).not.toBeNull();
    expect(screen.queryByText(/Your AI operations/)).toBeNull();
    expect(screen.queryByRole("heading", { name: "Sign in" })).toBeNull();
    // Restored, not bounced: Back must land here, not straight back on the auth server.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.leave).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: BUTTON }));
    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(2));
  });

  it("never leaves from inside the Sidekick panel: one line, no button", async () => {
    state.framed = true;
    renderAt("/");
    await screen.findByText(/Sign in from the Sidekick panel/);
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
    expect(state.leave).not.toHaveBeenCalled();
  });

  it("says sign-in is temporarily unavailable, keeps checking, and leaves on its own once the platform is ready", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    state.gatewayStatus
      .mockResolvedValueOnce({
        gatewayReachable: true,
        signIn: { methods: ["platform"], platform: { ready: false, error: "discovery failed: ENOTFOUND auth.example" } },
      })
      .mockResolvedValue(PLATFORM);
    renderAt("/");

    await screen.findByText("Sign-in is temporarily unavailable");
    expect(screen.getByText("discovery failed: ENOTFOUND auth.example")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: BUTTON })).toBeDisabled();
    expect(state.gatewayStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    await waitFor(() => expect(state.gatewayStatus).toHaveBeenCalledTimes(2));
    // Ready at last: the person was waiting to sign in, so the page leaves for the auth server itself.
    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Sign-in is temporarily unavailable")).toBeNull();
  });
});

describe("while a logout in this page is leaving for the end-session page (#68)", () => {
  it("waits with the bars, and neither leaves for a sign-in nor offers a button", async () => {
    const assign = watchTopLevelNavigation();
    // The logout left first; its local clear then brought this form up.
    leaveForEndSession(END_SESSION);
    renderAt("/chat/main");
    expect(screen.getByRole("status", { name: "Signing you out" })).toBeInTheDocument();

    // The instance answers that it is platform-backed, which on a plain visit
    // is a leave for the auth server's sign-in. That leave would cancel the
    // end-session one and keep the auth server's session alive.
    await waitFor(() => expect(state.gatewayStatus).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(state.leave).not.toHaveBeenCalled();
    expect(assign.mock.calls).toEqual([[END_SESSION]]);
    expect(readFlow()).toBeNull();
    expect(screen.getByRole("status", { name: "Signing you out" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
    expect(screen.queryByLabelText("Username")).toBeNull();
  });

  it("lets go when Back restores the page: the button, and no bounce to the auth server", async () => {
    watchTopLevelNavigation();
    leaveForEndSession(END_SESSION);
    renderAt("/chat/main");
    await waitFor(() => expect(state.gatewayStatus).toHaveBeenCalled());
    expect(screen.getByRole("status", { name: "Signing you out" })).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(pageShow(true));
    });
    expect(await screen.findByRole("button", { name: BUTTON })).toBeEnabled();
    expect(isLeavingForEndSession()).toBe(false);
    // Restored, not bounced: Back must land here, not straight on the auth server.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.leave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: BUTTON }));
    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
  });

  it("is over once the auth server sends the browser back: that /login is an ordinary visit and leaves again", async () => {
    // A new page load: nothing of the logout's leave survives it, and the
    // auth server, whose own session ended, asks for the password.
    renderAt("/login?state=s");
    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
    expect(new URL(state.leave.mock.calls[0][0] as string).pathname).toBe("/api/auth/oidc/start");
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });
});

describe("coming back to /login with a code", () => {
  it("exchanges it with the verifier and this device, stores and connects as a password login would, then goes back", async () => {
    seedFlow("/connect-device?state=abc");
    state.oidcComplete.mockResolvedValue(loginAnswer());
    renderAt("/login?code=code-for-the-happy-path-0001");

    // While the exchange runs there is only the waiting icon, and nothing is typed.
    expect(screen.getByRole("status", { name: "Signing you in" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();

    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));
    expect(state.oidcComplete).toHaveBeenCalledWith({
      code: "code-for-the-happy-path-0001",
      codeVerifier: VERIFIER,
      deviceId: "device-1",
    });
    const config = savedConfig();
    expect(config.url).toBe("wss://gw.example.test/ws");
    expect(config.token).toBe("");
    expect(config.bootstrapToken).toBe("bootstrap-1");
    expect(config.sidecarToken).toBe("session-from-platform");
    // Stored through sessionFrom, or the sliding renewal would never run.
    expect(typeof config.sidecarIssuedAtMs).toBe("number");
    expect(typeof config.sidecarExpiresAtMs).toBe("number");
    expect(state.connect).toHaveBeenCalledWith(expect.objectContaining({ url: "wss://gw.example.test/ws" }));
    // The URL is back where the person was going, and the flow is spent.
    expect(screen.getByTestId("location")).toHaveTextContent("/connect-device?state=abc");
    expect(readFlow()).toBeNull();
  });

  it("spends the code once, however many times the form is mounted around it", async () => {
    seedFlow("/");
    let settle: (answer: ReturnType<typeof loginAnswer>) => void = () => undefined;
    state.oidcComplete.mockImplementation(
      () =>
        new Promise<ReturnType<typeof loginAnswer>>((resolve) => {
          settle = resolve;
        }),
    );
    const first = renderAt("/login?code=code-mounted-twice-00000002");
    await waitFor(() => expect(state.oidcComplete).toHaveBeenCalledTimes(1));
    // The gate remounts the form on a status flip.
    first.unmount();
    renderAt("/login?code=code-mounted-twice-00000002");
    expect(screen.getByRole("status", { name: "Signing you in" })).toBeInTheDocument();

    await act(async () => {
      settle(loginAnswer());
    });
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));
    expect(state.oidcComplete).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("location")).toHaveTextContent("/");
  });

  it("says the sign-in was started elsewhere when this tab kept no flow, and posts nothing", async () => {
    renderAt("/login?code=code-with-no-flow-kept-0003");
    await screen.findByText(/took too long or was started in another browser/);
    expect(state.oidcComplete).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: BUTTON })).toBeEnabled();
  });

  it("says the exchange failed when the gateway refuses the code, without echoing the refusal", async () => {
    seedFlow("/");
    state.oidcComplete.mockRejectedValue(
      new PlayerOneAuthHttpError(400, "Bad Request", { error: "Invalid or expired code" }, "Invalid or expired code"),
    );
    renderAt("/login?code=code-the-gateway-refuses-004");
    await screen.findByText("Sign-in could not be completed");
    expect(document.body.textContent).not.toContain("Invalid or expired code");
    expect(state.connect).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("oc:gateway")).toBeNull();
    // Still answerable: the person can start again.
    expect(screen.getByRole("button", { name: BUTTON })).toBeEnabled();
  });

  it("keeps where the person was going when the exchange fails, so the retry lands there", async () => {
    seedFlow("/connect-device?state=abc");
    state.oidcComplete.mockRejectedValue(
      new PlayerOneAuthHttpError(400, "Bad Request", { error: "Invalid or expired code" }, "Invalid or expired code"),
    );
    renderAt("/login?code=code-the-gateway-refuses-006");
    await screen.findByText("Sign-in could not be completed");
    // The spent flow is gone; its destination is not.
    expect(readFlow()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: BUTTON }));
    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
    expect(readFlow()?.returnTo).toBe("/connect-device?state=abc");
    // A plain retry, not "another account": the code failed, not the person.
    expect(new URL(state.leave.mock.calls[0][0] as string).searchParams.get("prompt")).toBeNull();
  });

  it("leaves a companion's code on /connect-device alone, and signs in first with that page as the return", async () => {
    seedFlow("/");
    // The return is read off the real location, as the other tests set it.
    window.history.replaceState(null, "", "/connect-device?code=device-code-for-sidekick-0005&state=xyz");
    renderAt("/connect-device?code=device-code-for-sidekick-0005&state=xyz");
    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
    expect(state.oidcComplete).not.toHaveBeenCalled();
    expect(readFlow()?.returnTo).toBe("/connect-device?code=device-code-for-sidekick-0005&state=xyz");
  });
});

describe("coming back to /login with an error", () => {
  it("offers another account when this one has no access, asking the auth server for the password again", async () => {
    seedFlow("/chat/main");
    renderAt("/login?error=access_denied");
    await screen.findByText("Your Player One account has no access to this instance");
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign in with another account" }));

    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
    const url = new URL(state.leave.mock.calls[0][0] as string);
    expect(url.pathname).toBe("/api/auth/oidc/start");
    expect(url.searchParams.get("prompt")).toBe("login");
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get("origin")).toBe(window.location.origin);
    // The refused flow still knew where the person was going.
    expect(readFlow()?.returnTo).toBe("/chat/main");
  });

  it("shows the plain button when the auth server asks for a fresh sign-in", async () => {
    renderAt("/login?error=login_required");
    await screen.findByText("Please sign in again");
    expect(screen.getByRole("button", { name: BUTTON })).toBeEnabled();
  });

  it.each([
    ["state_invalid", /took too long or was started in another browser/],
    ["exchange_failed", /Sign-in could not be completed/],
    ["sign_in_failed", /Sign-in could not be completed/],
  ])("explains %s and offers to try again", async (code, copy) => {
    renderAt(`/login?error=${code}`);
    await screen.findByText(copy);
    expect(screen.getByRole("button", { name: BUTTON })).toBeEnabled();
    expect(state.oidcComplete).not.toHaveBeenCalled();
  });

  it.each([
    "<script>alert(1)</script>",
    "Your account was locked. Call 555-0100 to unlock it",
    "ACCESS_DENIED",
  ])("renders nothing from the query for an unknown error (%s)", async (hostile) => {
    renderAt(`/login?error=${encodeURIComponent(hostile)}`);
    await screen.findByText("Sign-in could not be completed");
    // The form's own words only: the location probe beside it prints the URL.
    const words = document.querySelector('[data-sign-in="required"]')?.textContent ?? "";
    expect(words).not.toContain("alert(1)");
    expect(words).not.toContain("555-0100");
    expect(words).not.toContain("ACCESS_DENIED");
    expect(words).not.toContain("<script>");
  });

  it("goes home when a visit to /login carries nothing", async () => {
    renderAt("/login");
    await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(1));
    // Never back to the login page itself.
    expect(readFlow()?.returnTo).toBe("/");
  });
});
