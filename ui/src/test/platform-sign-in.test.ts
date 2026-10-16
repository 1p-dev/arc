/** @vitest-environment jsdom */

/**
 * The browser's half of "Sign in with Player One" (lib/platform-sign-in.ts):
 * the PKCE pair, the flow kept for the round trip, the start URL, and what is
 * read off `/login`'s own query. The query and the stored flow are both input
 * from outside the page, so the refusals matter as much as the happy path.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PLATFORM_SIGN_IN_FLOW_KEY,
  buildPlatformSignInStartUrl,
  challengeFor,
  clearFlow,
  currentReturnTo,
  endSessionUrlFrom,
  forgetEndSessionLeave,
  generateVerifier,
  isLeavingForEndSession,
  leaveForEndSession,
  navigateTopLevel,
  parsePlatformSignInCallback,
  parsePlatformSignInError,
  preparePlatformSignIn,
  readFlow,
  safeReturnTo,
  storeFlow,
  usesPlatformSignIn,
} from "@/lib/platform-sign-in";
import { watchTopLevelNavigation } from "./helpers/top-level-navigation";

// RFC 7636 appendix B: the verifier and the S256 challenge it gives.
const RFC_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

beforeEach(() => {
  window.sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  forgetEndSessionLeave();
});

describe("the PKCE pair", () => {
  it("mints a 43-character base64url verifier, different each time", () => {
    const a = generateVerifier();
    const b = generateVerifier();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it("derives the S256 challenge the RFC gives for its own example", async () => {
    expect(await challengeFor(RFC_VERIFIER)).toBe(RFC_CHALLENGE);
  });
});

describe("the flow kept for the round trip", () => {
  it("round-trips through sessionStorage and is gone once cleared", () => {
    expect(storeFlow({ verifier: RFC_VERIFIER, returnTo: "/connect-device?state=abc" })).toBe(true);
    expect(readFlow()).toEqual({ verifier: RFC_VERIFIER, returnTo: "/connect-device?state=abc" });
    clearFlow();
    expect(readFlow()).toBeNull();
  });

  it("refuses a record that is not a well-formed flow", () => {
    for (const raw of [
      "not json",
      "null",
      '"a string"',
      "[]",
      "{}",
      JSON.stringify({ verifier: "short", returnTo: "/" }),
      JSON.stringify({ verifier: "x".repeat(129), returnTo: "/" }),
      JSON.stringify({ verifier: "has spaces and * in it, forty three long!!", returnTo: "/" }),
      JSON.stringify({ verifier: 42, returnTo: "/" }),
    ]) {
      window.sessionStorage.setItem(PLATFORM_SIGN_IN_FLOW_KEY, raw);
      expect(readFlow(), raw).toBeNull();
    }
  });

  it("keeps the verifier but tames a return address it would not follow", () => {
    window.sessionStorage.setItem(
      PLATFORM_SIGN_IN_FLOW_KEY,
      JSON.stringify({ verifier: RFC_VERIFIER, returnTo: "https://evil.example/phish" }),
    );
    expect(readFlow()).toEqual({ verifier: RFC_VERIFIER, returnTo: "/" });
  });

  it("answers no start URL when storage refuses the flow", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    expect(storeFlow({ verifier: RFC_VERIFIER, returnTo: "/" })).toBe(false);
    expect(await preparePlatformSignIn({ authBaseUrl: "https://instance.example", returnTo: "/" })).toBeNull();
  });

  it("answers no start URL, and keeps no flow, when the challenge cannot be made", async () => {
    vi.spyOn(crypto.subtle, "digest").mockRejectedValue(new TypeError("no subtle crypto on an insecure origin"));
    expect(await preparePlatformSignIn({ authBaseUrl: "https://instance.example", returnTo: "/" })).toBeNull();
    expect(readFlow()).toBeNull();
  });
});

describe("where to come back to", () => {
  it("takes only an in-app path, and never the login page itself", () => {
    expect(safeReturnTo("/connect-device?state=abc#x")).toBe("/connect-device?state=abc#x");
    expect(safeReturnTo("/")).toBe("/");
    for (const refused of [
      "//evil.example/",
      "/\\evil.example",
      "https://evil.example/",
      "javascript:alert(1)",
      "connect-device",
      "/login",
      "/login?error=access_denied",
      "/login/deeper",
      "/a\u0000b",
      42,
      null,
      undefined,
    ]) {
      expect(safeReturnTo(refused), String(refused)).toBe("/");
    }
  });

  it("reads the window's own path, query and hash", () => {
    expect(currentReturnTo({ pathname: "/chat/main", search: "?x=1", hash: "#y" })).toBe("/chat/main?x=1#y");
    expect(currentReturnTo({ pathname: "/login", search: "?code=abc", hash: "" })).toBe("/");
  });
});

describe("the start URL", () => {
  // jsdom's own page origin, which the start URL names so the gateway can
  // bring the browser back to this host rather than the instance's default.
  const PAGE_ORIGIN = window.location.origin;
  const ORIGIN_PARAM = `origin=${encodeURIComponent(PAGE_ORIGIN)}`;

  it("carries the challenge and the page's origin on the gateway's start route, with prompt only when asked", () => {
    expect(PAGE_ORIGIN).toMatch(/^https?:\/\//);
    expect(buildPlatformSignInStartUrl("https://instance.example", RFC_CHALLENGE)).toBe(
      `https://instance.example/api/auth/oidc/start?code_challenge=${RFC_CHALLENGE}&${ORIGIN_PARAM}`,
    );
    expect(buildPlatformSignInStartUrl("https://instance.example/", RFC_CHALLENGE, { prompt: "login" })).toBe(
      `https://instance.example/api/auth/oidc/start?code_challenge=${RFC_CHALLENGE}&prompt=login&${ORIGIN_PARAM}`,
    );
  });

  it("names the origin it is given, percent-encoded, and sends none for an empty or opaque one", () => {
    expect(buildPlatformSignInStartUrl("https://instance.example", RFC_CHALLENGE, { origin: "https://localhost:3248" })).toBe(
      `https://instance.example/api/auth/oidc/start?code_challenge=${RFC_CHALLENGE}&origin=https%3A%2F%2Flocalhost%3A3248`,
    );
    // Only ever a query value: an origin with query syntax in it cannot add a parameter of its own.
    const hostile = new URL(
      buildPlatformSignInStartUrl("https://instance.example", RFC_CHALLENGE, { origin: "https://a.example&prompt=login#x" }),
    );
    expect(hostile.searchParams.get("origin")).toBe("https://a.example&prompt=login#x");
    expect(hostile.searchParams.get("prompt")).toBeNull();
    for (const none of ["", "null"]) {
      const url = new URL(buildPlatformSignInStartUrl("https://instance.example", RFC_CHALLENGE, { origin: none }));
      expect(url.searchParams.has("origin"), JSON.stringify(none)).toBe(false);
    }
  });

  it("stores the flow and answers the start URL carrying that flow's challenge and this page's origin", async () => {
    const startUrl = await preparePlatformSignIn({
      authBaseUrl: "https://instance.example",
      returnTo: "/connect-device?s=1",
    });
    const flow = readFlow();
    expect(flow?.returnTo).toBe("/connect-device?s=1");
    expect(startUrl).toBe(
      `https://instance.example/api/auth/oidc/start?code_challenge=${await challengeFor(flow!.verifier)}&${ORIGIN_PARAM}`,
    );
    expect(new URL(startUrl!).searchParams.get("origin")).toBe(PAGE_ORIGIN);
  });

  it("asks for the password again only when told to", async () => {
    const startUrl = await preparePlatformSignIn({
      authBaseUrl: "https://instance.example",
      returnTo: "/",
      prompt: "login",
    });
    const url = new URL(startUrl!);
    expect(url.searchParams.get("prompt")).toBe("login");
    expect(url.searchParams.get("origin")).toBe(PAGE_ORIGIN);
    const plain = new URL((await preparePlatformSignIn({ authBaseUrl: "https://instance.example", returnTo: "/" }))!);
    expect(plain.searchParams.has("prompt")).toBe(false);
  });
});

describe("what the login page reads off its query", () => {
  it("takes a well-formed code", () => {
    expect(parsePlatformSignInCallback("?code=abcDEF123_-abcDEF123_-abcDEF123_-abcDEF12345")).toEqual({
      kind: "code",
      code: "abcDEF123_-abcDEF123_-abcDEF123_-abcDEF12345",
    });
  });

  it("reports a malformed code as a failure rather than posting it", () => {
    for (const code of ["", "short", "has spaces", "<script>", "a".repeat(257), "%00"]) {
      expect(parsePlatformSignInCallback(`?code=${encodeURIComponent(code)}`), code).toEqual({
        kind: "error",
        code: "sign_in_failed",
      });
    }
  });

  it("knows the gateway's error codes and folds everything else into the generic one", () => {
    for (const known of ["access_denied", "login_required", "state_invalid", "exchange_failed", "sign_in_failed"]) {
      expect(parsePlatformSignInCallback(`?error=${known}`)).toEqual({ kind: "error", code: known });
      expect(parsePlatformSignInError(known)).toBe(known);
    }
    for (const hostile of ["<script>alert(1)</script>", "Your account was hacked, call 555", "ACCESS_DENIED", " "]) {
      expect(parsePlatformSignInCallback(`?error=${encodeURIComponent(hostile)}`), hostile).toEqual({
        kind: "error",
        code: "sign_in_failed",
      });
    }
    expect(parsePlatformSignInError(null)).toBeNull();
    expect(parsePlatformSignInError("")).toBeNull();
  });

  it("finds nothing in an ordinary visit", () => {
    expect(parsePlatformSignInCallback("")).toBeNull();
    expect(parsePlatformSignInCallback("?state=abc&other=1")).toBeNull();
  });
});

describe("what the runtime says about sign-in", () => {
  it("is the platform only when the runtime lists it", () => {
    expect(usesPlatformSignIn({ methods: ["platform"], platform: { ready: true } })).toBe(true);
    expect(usesPlatformSignIn({ methods: ["password"] })).toBe(false);
    expect(usesPlatformSignIn(undefined)).toBe(false);
    expect(usesPlatformSignIn(null)).toBe(false);
  });

  it("takes an end-session URL only as a web address", () => {
    expect(endSessionUrlFrom({ message: "Logged out", endSessionUrl: "https://auth.example/connect/logout?x=1" })).toBe(
      "https://auth.example/connect/logout?x=1",
    );
    expect(endSessionUrlFrom({ message: "Logged out" })).toBeNull();
    expect(endSessionUrlFrom({ endSessionUrl: "javascript:alert(1)" })).toBeNull();
    expect(endSessionUrlFrom({ endSessionUrl: "/relative" })).toBeNull();
    expect(endSessionUrlFrom({ endSessionUrl: 42 })).toBeNull();
    expect(endSessionUrlFrom(undefined)).toBeNull();
    expect(endSessionUrlFrom("https://auth.example/")).toBeNull();
  });
});

describe("leaving for the auth server's end-session page (#68)", () => {
  const START = "https://instance.example.test/api/auth/oidc/start?code_challenge=c";
  const END_SESSION = "https://auth.example.test/connect/logout?state=s";

  it("is the page's last top-level navigation: any later leave does nothing", () => {
    const assign = watchTopLevelNavigation();
    expect(isLeavingForEndSession()).toBe(false);
    navigateTopLevel(START);
    leaveForEndSession(END_SESSION);
    expect(isLeavingForEndSession()).toBe(true);
    // The login page's sign-in, and a second logout, both arrive too late.
    navigateTopLevel(START);
    leaveForEndSession("https://auth.example.test/connect/logout?state=other");
    expect(assign.mock.calls).toEqual([[START], [END_SESSION]]);
  });

  it("lets go only when forgotten, as a back/forward cache restore does", () => {
    const assign = watchTopLevelNavigation();
    expect(forgetEndSessionLeave()).toBe(false);
    leaveForEndSession(END_SESSION);
    expect(forgetEndSessionLeave()).toBe(true);
    expect(isLeavingForEndSession()).toBe(false);
    navigateTopLevel(START);
    expect(assign.mock.calls).toEqual([[END_SESSION], [START]]);
  });
});
