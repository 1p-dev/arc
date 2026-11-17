import { afterEach, describe, expect, it, vi } from "vitest";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { foldCloudSpaces } from "./spaces.js";

/**
 * Listing the spaces a Fold token reaches, which is also how adding a Fold
 * account proves its address and token. Every way the listing fails says what
 * answered, with its own code, Fold's code and status and the time taken in
 * the details: on mai (17 Nov 2026) four adds failed after 13.5 s each, and
 * the one sentence they got named none of that.
 */

const ADDRESS = "https://query.fold.example";
const ACCOUNT = {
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

async function refusal(): Promise<FoldSourcesError> {
  const error = await foldCloudSpaces.list(ACCOUNT).catch((caught: unknown) => caught);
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

  it("says a gateway's 502 for Fold is no answer from Fold itself, with the status and the seconds it took", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    stubFetch([() => new Response("Internal Server Error", { status: 502 })], 13_437);
    const error = await refusal();
    expect(error.code).toBe("fold_spaces_no_answer");
    expect(error.message).toContain(`Fold's query address, ${ADDRESS}, answered HTTP 502 after 13 s`);
    expect(error.message).toContain("no answer from Fold itself");
    expect(error.details).toEqual({ foldStatus: 502, elapsedMs: 13_437 });
  });

  it("gives Fold's own refusal as Fold said it, after asking once more where Fold names a short wait", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetch = stubFetch(
      [
        json(
          503,
          { error: "access-unavailable", detail: "1p-platform could not answer the access check" },
          { "retry-after": "0" },
        ),
      ],
      5_000,
    );
    const error = await refusal();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(error.code).toBe("fold_spaces_not_listed");
    expect(error.message).toBe(
      "Fold did not list the spaces this token reaches. It answered: 1p-platform could not answer the access check (Fold's code access-unavailable, HTTP 503, after 10 s). That is on Fold's side: try again in a minute.",
    );
    expect(error.details).toEqual({ foldCode: "access-unavailable", foldStatus: 503, elapsedMs: 10_000 });
  });

  it("reads a refused token as the token refused", async () => {
    stubFetch([json(401, { error: "unauthorised", detail: "the credential was refused" })]);
    const error = await refusal();
    expect(error.code).toBe("fold_space_token_refused");
    expect(error.details).toMatchObject({ foldCode: "unauthorised", foldStatus: 401 });
  });

  it("keeps Fold's busy answer as busy", async () => {
    stubFetch([json(429, { error: "rate-limited", detail: "slow down" })]);
    expect((await refusal()).code).toBe("fold_space_busy");
  });

  it("says Fold's web app is not its query address", async () => {
    stubFetch([() => new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html" } })]);
    const error = await refusal();
    expect(error.code).toBe("fold_query_address_wrong");
    expect(error.message).toContain(`${ADDRESS} answered, but not as Fold's query address`);
  });

  it("says a 404 no Fold wrote is the wrong address, with its status", async () => {
    stubFetch([() => new Response("Not Found", { status: 404 })]);
    const error = await refusal();
    expect(error.code).toBe("fold_query_address_wrong");
    expect(error.message).toContain("answered HTTP 404, but not as Fold's query address");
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
    expect(error.message).toBe(`Arc could not reach Fold at ${ADDRESS}: that name does not resolve. Check the query address.`);
    expect(error.details).toMatchObject({ cause: "ENOTFOUND" });
  });

  it("never puts the token in a refusal", async () => {
    stubFetch([() => new Response("Internal Server Error", { status: 502 })]);
    const error = await refusal();
    expect(`${error.message} ${JSON.stringify(error.details)}`).not.toContain("test-token");
  });
});
