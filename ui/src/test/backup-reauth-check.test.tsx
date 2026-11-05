/** @vitest-environment jsdom */

/**
 * The backup re-check dialog (pages/backups/ReauthCheck.tsx) and the sign-in
 * window's relay (lib/platform-reauth.ts), #88.
 *
 * Where the installation has passwords the dialog asks for one; where it signs
 * people in through Player One nobody has a password, so it opens a sign-in
 * window and waits for that window's answer, which comes back to `/login` and
 * is handed over a BroadcastChannel. The proof it resolves is the one-time code
 * with this page's own verifier, whose challenge is the one the start carried.
 * An answer for another attempt is passed over, and a hostile query on `/login`
 * is passed on as a failure, never as a code.
 */

import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReauthProof } from "@/gateway/backupContracts";
import { PLATFORM_REAUTH_ERROR_WORDS } from "@/gateway/backupWords";
import { challengeFor } from "@/lib/platform-sign-in";
import {
  PLATFORM_REAUTH_CHANNEL,
  parsePlatformReauthReturn,
  relayPlatformReauth,
  type PlatformReauthAnswer,
} from "@/lib/platform-reauth";
import { resetSignInModeForTests } from "@/lib/sign-in-mode";
import { useReauthCheck } from "@/pages/backups/ReauthCheck";

const state = vi.hoisted(() => ({ gatewayStatus: vi.fn() }));

vi.mock("@/gateway/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/settings")>()),
  getPlayerOneAuthUrl: () => "https://instance.example.test",
}));

vi.mock("@/gateway/playerOneAuthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/playerOneAuthApi")>()),
  createPlayerOneAuthApi: () => ({ gatewayStatus: state.gatewayStatus }),
}));

const CHALLENGE = "c".repeat(43);
const CODE = "one-time-recheck-code-0123456789abcdefghij";

function Harness({ onProof }: { onProof: (proof: ReauthProof | null) => void }) {
  const [dialog, ask] = useReauthCheck();
  const [asked, setAsked] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setAsked(true);
          void ask({ title: "Restore everything", description: "Player One restores the backup.", confirmLabel: "Restore" }).then(onProof);
        }}
      >
        {asked ? "Asked" : "Ask"}
      </button>
      {dialog}
    </>
  );
}

/** A stand-in for the sign-in window: where the page sends it, whether it was closed, and its opener. */
function fakeWindow() {
  return { location: { href: "" }, close: vi.fn(), opener: window as unknown };
}

/** Answer as the sign-in window would, from `/login`. */
function answer(message: PlatformReauthAnswer): void {
  const channel = new BroadcastChannel(PLATFORM_REAUTH_CHANNEL);
  channel.postMessage(message);
  channel.close();
}

beforeEach(() => {
  resetSignInModeForTests();
  state.gatewayStatus.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the re-check dialog", () => {
  it("asks for the password where the installation has passwords", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: true, signIn: { methods: ["password"] } });
    const onProof = vi.fn();
    render(<Harness onProof={onProof} />);
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    const field = await screen.findByLabelText("Your password");
    expect(screen.getByText(/Enter your password to go ahead\./)).toBeTruthy();
    fireEvent.change(field, { target: { value: "hunter2" } });
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(onProof).toHaveBeenCalledWith({ password: "hunter2" }));
  });

  it("opens a sign-in window where the platform signs people in, and resolves its code with this page's verifier", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: true, signIn: { methods: ["platform"] } });
    const signInWindow = fakeWindow();
    const open = vi.spyOn(window, "open").mockReturnValue(signInWindow as unknown as Window);
    const onProof = vi.fn();
    render(<Harness onProof={onProof} />);
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText(/sign in to Player One again in a new window/)).toBeTruthy();
    expect(screen.queryByLabelText("Your password")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    // Opened inside the click, so the browser lets it open, and cut off from this page at once.
    expect(open).toHaveBeenCalledTimes(1);
    expect(signInWindow.opener).toBeNull();
    await waitFor(() => expect(signInWindow.location.href).not.toBe(""));
    const start = new URL(signInWindow.location.href);
    expect(`${start.origin}${start.pathname}`).toBe("https://instance.example.test/api/auth/oidc/start");
    expect(start.searchParams.get("purpose")).toBe("reauth");
    const challenge = start.searchParams.get("code_challenge") ?? "";
    expect(screen.getByRole("button", { name: /Waiting for sign-in/ })).toHaveProperty("disabled", true);

    // An answer for another attempt changes nothing.
    act(() => answer({ challenge: CHALLENGE, result: { kind: "code", code: "someone-elses-code-0123456789" } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onProof).not.toHaveBeenCalled();

    act(() => answer({ challenge, result: { kind: "code", code: CODE } }));
    await waitFor(() => expect(onProof).toHaveBeenCalledTimes(1));
    const proof = onProof.mock.calls[0]?.[0] as { signIn: { code: string; codeVerifier: string } };
    expect(proof.signIn.code).toBe(CODE);
    // The verifier is the one behind the challenge the start carried.
    expect(await challengeFor(proof.signIn.codeVerifier)).toBe(challenge);
  });

  it("says why when the sign-in could not confirm it, and lets the person try again", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: true, signIn: { methods: ["platform"] } });
    const signInWindow = fakeWindow();
    vi.spyOn(window, "open").mockReturnValue(signInWindow as unknown as Window);
    const onProof = vi.fn();
    render(<Harness onProof={onProof} />);
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() => expect(signInWindow.location.href).not.toBe(""));
    const challenge = new URL(signInWindow.location.href).searchParams.get("code_challenge") ?? "";

    act(() => answer({ challenge, result: { kind: "error", error: "reauth_unsupported" } }));
    expect((await screen.findByRole("alert")).textContent).toBe(PLATFORM_REAUTH_ERROR_WORDS.reauth_unsupported);
    expect(onProof).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Restore" })).toHaveProperty("disabled", false);
  });

  it("reads a malformed answer to its own attempt as a failure, never as words looked up by its value", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: true, signIn: { methods: ["platform"] } });
    const signInWindow = fakeWindow();
    vi.spyOn(window, "open").mockReturnValue(signInWindow as unknown as Window);
    const onProof = vi.fn();
    render(<Harness onProof={onProof} />);
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() => expect(signInWindow.location.href).not.toBe(""));
    const challenge = new URL(signInWindow.location.href).searchParams.get("code_challenge") ?? "";
    act(() =>
      answer({ challenge, result: { kind: "error", error: "__proto__" } } as unknown as PlatformReauthAnswer),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(PLATFORM_REAUTH_ERROR_WORDS.sign_in_failed);
    expect(onProof).not.toHaveBeenCalled();
  });

  it("passes on a relayed code that is not one as a failure", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: true, signIn: { methods: ["platform"] } });
    const signInWindow = fakeWindow();
    vi.spyOn(window, "open").mockReturnValue(signInWindow as unknown as Window);
    const onProof = vi.fn();
    render(<Harness onProof={onProof} />);
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() => expect(signInWindow.location.href).not.toBe(""));
    const challenge = new URL(signInWindow.location.href).searchParams.get("code_challenge") ?? "";
    act(() => answer({ challenge, result: { kind: "code", code: "<img src=x>" } }));
    expect((await screen.findByRole("alert")).textContent).toBe(PLATFORM_REAUTH_ERROR_WORDS.sign_in_failed);
    expect(onProof).not.toHaveBeenCalled();
  });

  it("says so when the browser blocks the sign-in window", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: true, signIn: { methods: ["platform"] } });
    vi.spyOn(window, "open").mockReturnValue(null);
    render(<Harness onProof={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/blocked the sign-in window/);
  });

  it("resolves nothing, and stops waiting, when the person cancels", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: true, signIn: { methods: ["platform"] } });
    const signInWindow = fakeWindow();
    vi.spyOn(window, "open").mockReturnValue(signInWindow as unknown as Window);
    const onProof = vi.fn();
    render(<Harness onProof={onProof} />);
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() => expect(signInWindow.location.href).not.toBe(""));
    const challenge = new URL(signInWindow.location.href).searchParams.get("code_challenge") ?? "";
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(onProof).toHaveBeenCalledWith(null));
    // A late answer finds nobody waiting.
    act(() => answer({ challenge, result: { kind: "code", code: CODE } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onProof).toHaveBeenCalledTimes(1);
  });
});

describe("the sign-in window's answer on /login", () => {
  it("reads a code and the challenge it answers", () => {
    expect(parsePlatformReauthReturn(`?reauth=${CODE}&for=${CHALLENGE}`)).toEqual({
      challenge: CHALLENGE,
      result: { kind: "code", code: CODE },
    });
    expect(parsePlatformReauthReturn(`?reauth_error=access_denied&for=${CHALLENGE}`)).toEqual({
      challenge: CHALLENGE,
      result: { kind: "error", error: "access_denied" },
    });
  });

  it("passes a hostile query on as a failure, never as a code", () => {
    for (const code of ["short", `${CODE}/../x`, `${CODE}%2F`, "<script>", "x".repeat(300)]) {
      expect(parsePlatformReauthReturn(`?reauth=${encodeURIComponent(code)}&for=${CHALLENGE}`)?.result, code).toEqual({
        kind: "error",
        error: "sign_in_failed",
      });
    }
    expect(parsePlatformReauthReturn(`?reauth_error=<b>no</b>&for=${CHALLENGE}`)?.result).toEqual({
      kind: "error",
      error: "sign_in_failed",
    });
  });

  it("is not an answer without a well-formed challenge, or without a result", () => {
    expect(parsePlatformReauthReturn(`?reauth=${CODE}`)).toBeNull();
    expect(parsePlatformReauthReturn(`?reauth=${CODE}&for=short`)).toBeNull();
    expect(parsePlatformReauthReturn(`?reauth=${CODE}&for=${encodeURIComponent(`${CHALLENGE.slice(0, 40)}/..`)}`)).toBeNull();
    expect(parsePlatformReauthReturn(`?reauth=${CODE}&for=${CHALLENGE}x`)).toBeNull();
    expect(parsePlatformReauthReturn(`?for=${CHALLENGE}`)).toBeNull();
    // An ordinary sign-in's return is the login page's, not this.
    expect(parsePlatformReauthReturn(`?code=${CODE}`)).toBeNull();
  });

  it("relays only on /login, and then the app does not start in that window", () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => undefined);
    const heard: unknown[] = [];
    const listener = new BroadcastChannel(PLATFORM_REAUTH_CHANNEL);
    listener.onmessage = (event: MessageEvent<unknown>) => heard.push(event.data);

    expect(relayPlatformReauth({ pathname: "/admin/backups", search: `?reauth=${CODE}&for=${CHALLENGE}` })).toBe(false);
    expect(relayPlatformReauth({ pathname: "/login", search: `?code=${CODE}` })).toBe(false);
    expect(close).not.toHaveBeenCalled();

    const replace = vi.spyOn(window.history, "replaceState");
    expect(relayPlatformReauth({ pathname: "/login", search: `?reauth=${CODE}&for=${CHALLENGE}` })).toBe(true);
    // The code is off the address bar and out of the history before the answer goes.
    expect(replace).toHaveBeenCalledWith(null, "", "/login");
    expect(close).toHaveBeenCalledTimes(1);
    return waitFor(() => {
      expect(heard).toEqual([{ challenge: CHALLENGE, result: { kind: "code", code: CODE } }]);
      listener.close();
    });
  });
});
