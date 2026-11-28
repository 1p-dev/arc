import { describe, expect, it, vi } from "vitest";
import {
  describeOAuthRefreshExchangeError,
  isTerminalOAuthRefreshExchangeError,
} from "../../src/agents/auth-profiles/oauth-refresh-failure.js";
import type { ResolvedOAuthCredential } from "../../src/agents/auth-profiles/types.js";
import { textFromUnknown } from "../../src/shared/unknown-text.js";
import { refreshGitHubCopilotTokens } from "./oauth-refresh.js";

// The Copilot token exchange at our own seam (#14): the classifier's evidence
// read off our own response instead of the pi-ai dist patch.

const stored = {
  type: "oauth",
  provider: "github-copilot",
  access: "tid=old;exp=1;proxy-ep=proxy.individual.githubcopilot.com;",
  refresh: "github-oauth-token",
  expires: 1_700_000_000_000,
} satisfies ResolvedOAuthCredential;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function failure(response: Response): Promise<unknown> {
  const fetchFn = vi.fn(async () => response);
  return await refreshGitHubCopilotTokens({ credential: stored, fetchFn: fetchFn as never }).then(
    () => {
      throw new Error("expected the refresh to throw");
    },
    (error: unknown) => error,
  );
}

describe("refreshGitHubCopilotTokens", () => {
  it("trades the GitHub token for a Copilot token with pi's request", async () => {
    const expiresAt = 1_800_000_000;
    const copilotToken = "tid=new;proxy-ep=proxy.individual.githubcopilot.com;"; // secret-scan-ok: synthetic token
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(textFromUnknown(url)).toBe("https://api.github.com/copilot_internal/v2/token");
      expect(init?.method).toBe("GET");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer github-oauth-token");
      expect(headers.get("editor-version")).toBe("vscode/1.107.0");
      expect(headers.get("copilot-integration-id")).toBe("vscode-chat");
      return jsonResponse(200, { token: copilotToken, expires_at: expiresAt }); // secret-scan-ok: variable
    });

    await expect(refreshGitHubCopilotTokens({ credential: stored, fetchFn: fetchFn as never })).resolves.toEqual({
      access: copilotToken,
      // GitHub does not rotate its token here; it is the refresh credential still.
      refresh: "github-oauth-token",
      expires: expiresAt * 1000 - 5 * 60 * 1000,
    });
    // pi's follow-up model-list request is not made.
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("asks an enterprise host for its own token, whichever form the URL was stored in", async () => {
    for (const enterpriseUrl of ["https://octo.ghe.com/", "octo.ghe.com"]) {
      const fetchFn = vi.fn(async (_url: string | URL | Request) => jsonResponse(200, { token: "t", expires_at: 2e9 }));
      await refreshGitHubCopilotTokens({ credential: { ...stored, enterpriseUrl }, fetchFn: fetchFn as never });
      expect(textFromUnknown(fetchFn.mock.calls[0]?.[0])).toBe("https://api.octo.ghe.com/copilot_internal/v2/token");
    }
  });

  it("never stores a past expiry for a token issued close to its end, and refuses one already expired", async () => {
    const now = 1_800_000_000_000;
    const answering = (expiresAt: number) =>
      vi.fn(async () => jsonResponse(200, { token: "t", expires_at: expiresAt })) as unknown as typeof fetch;

    // Two minutes left: inside the five-minute buffer, so half of it is kept.
    const short = await refreshGitHubCopilotTokens({
      credential: stored,
      fetchFn: answering(now / 1000 + 120),
      now: () => now,
    });
    expect(short.expires).toBe(now + 60_000);

    // Already past (a fast local clock): an unusable answer, retried later,
    // never a sign-out, because the GitHub token was not spent.
    const expired = await refreshGitHubCopilotTokens({
      credential: stored,
      fetchFn: answering(now / 1000 - 10),
      now: () => now,
    }).catch((cause: unknown) => cause);
    expect(expired).toMatchObject({ code: "invalid_expires_in", oauthRefreshCredentialConsumed: false });
    expect(isTerminalOAuthRefreshExchangeError(expired)).toBe(false);
  });

  it.each([
    ["an interior newline", "FAKE-GH\nTOKEN"],
    ["a carriage return and header", "FAKE-GH\r\nX-Injected: 1"],
    ["a tab", "FAKE\tGH"],
    ["an interior space", "FAKE GH"],
    ["a non-ASCII letter", "FAKE-GH-T\u00f6KEN"],
    ["a NUL", "FAKE\u0000GH"],
  ])("refuses a stored token with %s before building the header, without echoing it", async (_shape, token) => {
    const fetchFn = vi.fn(async () => jsonResponse(200, { token: "t", expires_at: 2e9 }));
    const error = await refreshGitHubCopilotTokens({
      credential: { ...stored, refresh: token },
      fetchFn: fetchFn as never,
    }).catch((cause: unknown) => cause);

    expect(fetchFn).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(Error);
    expect(JSON.stringify({ message: (error as Error).message, cause: String((error as Error).cause) })).not.toContain(
      "FAKE",
    );
    // A token that cannot be sent never will be: only a new sign-in fixes it.
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
  });

  it("classifies GitHub's 401 Bad credentials as a dead credential", async () => {
    const error = await failure(
      jsonResponse(401, { message: "Bad credentials", documentation_url: "https://docs.github.com/rest" }),
    );
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
    expect(describeOAuthRefreshExchangeError(error)).toEqual({ code: "refresh_credential_rejected", httpStatus: 401 });
    expect((error as Error).message).not.toContain("Bad credentials");
  });

  it("keeps no seat, throttling, server and network failures transient", async () => {
    // 403 is a missing Copilot seat or policy, not a dead GitHub token.
    const noSeat = await failure(jsonResponse(403, { message: "Resource not accessible by integration" }));
    expect(isTerminalOAuthRefreshExchangeError(noSeat)).toBe(false);
    expect(describeOAuthRefreshExchangeError(noSeat)).toEqual({ code: "provider_rejected", httpStatus: 403 });

    const throttled = await failure(new Response("", { status: 429 }));
    expect(isTerminalOAuthRefreshExchangeError(throttled)).toBe(false);

    const unavailable = await failure(new Response("unavailable", { status: 503 }));
    expect(isTerminalOAuthRefreshExchangeError(unavailable)).toBe(false);

    const fetchFn = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const offline = await refreshGitHubCopilotTokens({ credential: stored, fetchFn: fetchFn as never }).catch(
      (cause: unknown) => cause,
    );
    expect(isTerminalOAuthRefreshExchangeError(offline)).toBe(false);
  });

  it("keeps an unusable 2xx transient, because the GitHub token is not spent", async () => {
    for (const response of [
      jsonResponse(200, { expires_at: 2e9 }),
      jsonResponse(200, { token: "t" }),
      new Response("<html>proxy</html>", { status: 200 }),
    ]) {
      const error = await failure(response);
      expect(error).toMatchObject({ oauthRefreshCredentialConsumed: false });
      expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    }
  });
});
