import { afterEach, describe, expect, it, vi } from "vitest";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import type { AccountAccess } from "../types.js";
import { foldCloudSpaces } from "./spaces.js";

/**
 * Listing the spaces a Fold token reaches, which is also how adding a Fold
 * account proves its address and token. Every way it fails says what
 * answered, with its own code and with Fold's code, the status and the time
 * taken in the details. On mai (17 Nov 2026) four adds failed after 13.5 s
 * each: Fold answered 503 `identity-unavailable`, the client waited Fold's
 * 2 s and asked again into the same wait, and the sentence named none of it.
 */

const ADDRESS = "https://query.fold.example";
const ACCOUNT: AccountAccess = {
  url: ADDRESS,
  key: async <T>(use: (credential: string) => Promise<T>) => use("test-token"),
};

/** Each call takes `tookMs` on the clock, then answers. */
function stubFetch(answers: Array<() => Response>, tookMs = 0) {
  let call = 0;
  const fetch = vi.fn(async () => {
    vi.setSystemTime(Date.now() + tookMs);
    const answer = answers[Math.min(call, answers.length - 1)];
    call += 1;
    return answer();
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function text(status: number, body: string, type = "text/plain") {
  return () => new Response(body, { status, headers: { "content-type": type } });
}

async function refusal(account: AccountAccess = ACCOUNT, options?: { deadlineMs?: number }): Promise<FoldSourcesError> {
  const error = await foldCloudSpaces.list(account, options).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(FoldSourcesError);
  return error as FoldSourcesError;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Listing a Fold token's spaces", () => {
  it("lists the spaces Fold answers with", async () => {
    stubFetch([json(200, { count: 1, spaces: [{ id: "docs-a1b2", title: "Docs", access: "admin", via: "owner" }] })]);
    await expect(foldCloudSpaces.list(ACCOUNT)).resolves.toEqual([
      { id: "docs-a1b2", title: "Docs", summary: "", access: "admin", level: "admin", payer: "you" },
    ]);
  });
});

describe("Fold unavailable just now", () => {
  it("says so on Fold's identity-unavailable, asked once: Fold already waited for the platform twice", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetch = stubFetch(
      [
        json(
          503,
          { error: "identity-unavailable", detail: "the platform could not verify the caller" },
          { "retry-after": "2" },
        ),
      ],
      6_000,
    );
    const error = await refusal();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(error.code).toBe("fold_unavailable");
    expect(error.message).toBe(
      "Fold is unavailable just now, so the spaces this token reaches were not listed. Try again in a minute. (Fold answered identity-unavailable, HTTP 503: the platform could not verify the caller, after 6.0 s.)",
    );
    expect(error.details).toEqual({
      foldCode: "identity-unavailable",
      foldStatus: 503,
      foldDetail: "the platform could not verify the caller",
      elapsedMs: 6_000,
    });
  });

  it.each(["access-unavailable", "store-unavailable"])("says so on Fold's %s", async (foldCode) => {
    stubFetch([json(503, { error: foldCode, detail: "" })]);
    const error = await refusal();
    expect(error.code).toBe("fold_unavailable");
    expect(error.details).toMatchObject({ foldCode, foldStatus: 503 });
  });

  it("says so on CloudFront's 502, which is no answer from Fold itself", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    stubFetch([text(502, "Internal Server Error")], 13_437);
    const error = await refusal();
    expect(error.code).toBe("fold_unavailable");
    expect(error.message).toContain("(HTTP 502, with no answer from Fold itself, after 13 s.)");
    expect(error.details).toEqual({ foldCode: "internal", foldStatus: 502, elapsedMs: 13_437 });
  });

  it("says so on a 504 page and on a 429 from something in front of Fold", async () => {
    stubFetch([text(504, "<html>Gateway Timeout</html>", "text/html")]);
    expect((await refusal()).code).toBe("fold_unavailable");
    stubFetch([text(429, "Too Many Requests")]);
    expect((await refusal()).code).toBe("fold_unavailable");
  });

  it("ends the request itself at the deadline, not only the wait for it", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init.signal as AbortSignal;
            signals.push(signal);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      ),
    );
    const error = await refusal(ACCOUNT, { deadlineMs: 50 });
    expect(error.code).toBe("fold_unavailable");
    expect(error.message).toContain(`(No answer from ${ADDRESS} after`);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  });
});

describe("Fold busy", () => {
  it("asks once more after the short wait Fold names, then says Fold is busy", async () => {
    const fetch = stubFetch([json(503, { error: "busy", detail: "" }, { "retry-after": "0" })]);
    const error = await refusal();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(error.code).toBe("fold_space_busy");
  });
});

describe("The token", () => {
  it("reads Fold's refusal of the token as the token refused", async () => {
    stubFetch([json(401, { error: "unauthorised", detail: "the credential was refused" })]);
    const error = await refusal();
    expect(error.code).toBe("fold_space_token_refused");
    expect(error.details).toMatchObject({ foldCode: "unauthorised", foldStatus: 401 });
  });

  it("reads a key that gave no token as the token refused, never as the address", async () => {
    const fetch = stubFetch([json(200, { spaces: [] })]);
    const error = await refusal({ url: ADDRESS, key: async <T>(use: (credential: string) => Promise<T>) => use("") });
    expect(fetch).not.toHaveBeenCalled();
    expect(error.code).toBe("fold_space_token_refused");
  });

  it("reads Fold's not-permitted as a token that cannot list spaces", async () => {
    stubFetch([json(403, { error: "not-permitted", detail: "the token has no fold area" })]);
    const error = await refusal();
    expect(error.code).toBe("fold_space_not_permitted");
    expect(error.message).toContain("the token has no fold area");
  });

  it("passes a Vault refusal through as it is, not as Fold's answer", async () => {
    const fetch = stubFetch([json(200, { spaces: [] })]);
    const vaultRefusal = new FoldSourcesError(
      "credential_ref_inactive",
      "credentialRef must reference an active vault item.",
    );
    const error = await refusal({
      url: ADDRESS,
      key: <T>(): Promise<T> => Promise.reject(vaultRefusal),
    });
    expect(error).toBe(vaultRefusal);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("never puts the token in a refusal", async () => {
    stubFetch([text(502, "Internal Server Error")]);
    const error = await refusal();
    expect(`${error.message} ${JSON.stringify(error.details)}`).not.toContain("test-token");
  });
});

describe("The address", () => {
  it("says Fold's web app is not its query address", async () => {
    stubFetch([text(200, "<!doctype html><html></html>", "text/html")]);
    const error = await refusal();
    expect(error.code).toBe("fold_query_address_wrong");
    expect(error.message).toContain(`${ADDRESS} answered, but not as Fold's query address`);
  });

  it("says Fold's control address is not its query address, with Fold's own words", async () => {
    stubFetch([json(400, { error: "bad-request", detail: "this call is served by Fold's query address" })]);
    const error = await refusal();
    expect(error.code).toBe("fold_query_address_wrong");
    expect(error.message).toContain("Fold answered bad-request, HTTP 400: this call is served by Fold's query address");
  });

  it("says a 404 no Fold wrote is the wrong address, with its status", async () => {
    stubFetch([text(404, "Not Found")]);
    const error = await refusal();
    expect(error.code).toBe("fold_query_address_wrong");
    expect(error.message).toContain("(HTTP 404, with no answer from Fold itself)");
  });

  it("says why Fold could not be reached, from the network's own code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("getaddrinfo ENOTFOUND query.fold.example"), { code: "ENOTFOUND" }),
        });
      }),
    );
    const error = await refusal();
    expect(error.code).toBe("fold_space_unavailable");
    expect(error.message).toBe(
      `Arc could not reach Fold at ${ADDRESS}: that name does not resolve. Check the query address.`,
    );
    expect(error.details).toMatchObject({ cause: "ENOTFOUND" });
  });
});
