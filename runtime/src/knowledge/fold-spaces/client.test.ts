import { describe, expect, it } from "vitest";
import { createFoldSpacesClient, encodeFoldSpacesPath, FoldSpacesError } from "./client.js";
import { isFoldSpaceId } from "./wire.js";

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };

let endpoints = 0;

/** A client over canned answers, on an endpoint of its own so no test shares a gate. */
function clientOver(
  answers: Array<{ status?: number; body?: unknown; headers?: Record<string, string> }>,
  token = "tok-1",
) {
  const calls: Call[] = [];
  const queue = [...answers];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const answer = queue.shift() ?? { status: 500, body: { error: "internal", detail: "no canned answer" } };
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200, headers: answer.headers });
  }) as unknown as typeof fetch;
  const queryUrl = `https://fold-${++endpoints}.test/`;
  const client = createFoldSpacesClient({ queryUrl, token: async () => token, fetch: fetchImpl });
  return { client, calls, base: queryUrl.replace(/\/$/, "") };
}

const hit = {
  path: "managed/ports.md",
  title: "Ports",
  summary: "The gateway listens on 18789.",
  lineStart: 3,
  lineEnd: 9,
  score: 0.61,
};
const part = (text: string, lineEnd: number, truncated: boolean) => ({ text, revision: "41", lineEnd, truncated });

describe("a Fold Spaces search", () => {
  it("asks the space's own route with the supplier's token and reads Fold's camelCase hits", async () => {
    const { client, calls, base } = clientOver([
      {
        body: {
          results: [{ ...hit, created: "2026-11-01T00:00:00Z", related: [{ ...hit, lineStart: 20, lineEnd: 24 }] }],
          indexing: true,
        },
      },
    ]);
    const answer = await client.search("team-notes", { query: "which port", limit: 8 });
    expect(calls).toEqual([
      {
        url: `${base}/v1/spaces/team-notes/search`,
        method: "POST",
        headers: { authorization: "Bearer tok-1", "content-type": "application/json" },
        body: { query: "which port", limit: 8 },
      },
    ]);
    expect(answer.indexing).toBe(true);
    expect(answer.results[0]).toMatchObject({
      path: "managed/ports.md",
      lineStart: 3,
      created: "2026-11-01T00:00:00Z",
    });
    expect(answer.results[0]?.related).toEqual([{ ...hit, lineStart: 20, lineEnd: 24, related: [] }]);
  });

  it("refuses an answer it cannot read instead of reporting no results", async () => {
    const { client } = clientOver([{ body: { results: [{ title: "no path or score" }] } }]);
    await expect(client.search("team-notes", { query: "q", limit: 5 })).rejects.toThrow("does not read");
  });

  it("carries Fold's stable code, never the token, when Fold refuses", async () => {
    const { client } = clientOver(
      [{ status: 403, body: { error: "not-permitted", detail: "this token may not read the space" } }],
      "secret-token-value",
    );
    const error = await client.search("team-notes", { query: "q", limit: 5 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FoldSpacesError);
    expect(error).toMatchObject({ status: 403, code: "not-permitted" });
    expect(String((error as Error).message)).not.toContain("secret-token-value");
  });

  it("sends nothing when no token is stored for the source", async () => {
    const { client, calls } = clientOver([], "");
    await expect(client.search("team-notes", { query: "q", limit: 5 })).rejects.toMatchObject({ code: "unauthorised" });
    expect(calls).toHaveLength(0);
  });
});

describe("a Fold Space's status", () => {
  it("reads the space's own route and its id and title", async () => {
    const { client, calls, base } = clientOver([{ body: { id: "docs-a1b2", title: "Docs", state: "ready" } }]);
    expect(await client.getSpace("docs-a1b2")).toEqual({ id: "docs-a1b2", title: "Docs" });
    expect(calls[0]).toMatchObject({ url: `${base}/v1/spaces/docs-a1b2`, method: "GET" });
  });

  it("refuses a status whose id is not a space id", async () => {
    const { client } = clientOver([{ body: { id: "../other", title: "x" } }]);
    await expect(client.getSpace("docs-a1b2")).rejects.toThrow(/does not read/);
  });

  it("carries not-found, which is also what a space the token cannot see answers", async () => {
    const { client } = clientOver([{ status: 404, body: { error: "not-found", detail: "" } }]);
    await expect(client.getSpace("docs-a1b2")).rejects.toMatchObject({ code: "not-found", status: 404 });
  });
});

describe("a limit or a busy Fold that names a wait", () => {
  it("waits as long as Retry-After says and asks once more", async () => {
    const { client, calls } = clientOver([
      { status: 429, body: { error: "rate-limited", detail: "" }, headers: { "retry-after": "0" } },
      { body: { results: [hit] } },
    ]);
    const answer = await client.search("team-notes", { query: "q", limit: 5 });
    expect(answer.results).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it("does not sit through a long wait: the refusal goes back to the caller with the wait on it", async () => {
    const { client, calls } = clientOver([
      { status: 503, body: { error: "busy", detail: "" }, headers: { "retry-after": "120" } },
    ]);
    await expect(client.search("team-notes", { query: "q", limit: 5 })).rejects.toMatchObject({
      code: "busy",
      retryAfterMs: 120_000,
    });
    expect(calls).toHaveLength(1);
  });

  it.each(["identity-unavailable", "access-unavailable"])(
    "does not ask again on Fold's %s: Fold already waited for the platform twice inside the call",
    async (code) => {
      const { client, calls } = clientOver([
        { status: 503, body: { error: code, detail: "" }, headers: { "retry-after": "0" } },
        { body: { results: [hit] } },
      ]);
      await expect(client.search("team-notes", { query: "q", limit: 5 })).rejects.toMatchObject({
        code,
        status: 503,
        foldAnswered: true,
      });
      expect(calls).toHaveLength(1);
    },
  );

  it("does not repeat a failure that names no wait", async () => {
    const { client, calls } = clientOver([{ status: 503, body: { error: "embedding-unavailable", detail: "" } }]);
    await expect(client.search("team-notes", { query: "q", limit: 5 })).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(1);
  });
});

describe("reading a file from a Fold Space", () => {
  it("answers null for a path the space does not hold", async () => {
    const { client } = clientOver([{ status: 404, body: { error: "file-not-found", detail: "" } }]);
    await expect(client.readFile("team-notes", "managed/gone.md", 1024)).resolves.toBeNull();
  });

  it("does not take a missing space for a missing file", async () => {
    const { client } = clientOver([{ status: 404, body: { error: "not-found", detail: "" } }]);
    await expect(client.readFile("team-notes", "managed/a.md", 1024)).rejects.toMatchObject({ code: "not-found" });
  });

  it("reads a long file in parts at the first part's revision, so two versions are never spliced", async () => {
    const { client, calls, base } = clientOver([
      { body: part("one\ntwo", 2, true) },
      { body: part("three", 3, false) },
    ]);
    await expect(client.readFile("team-notes", "reference/long.md", 1024)).resolves.toBe("one\ntwo\nthree");
    expect(calls.map((call) => call.url)).toEqual([
      `${base}/v1/spaces/team-notes/files/reference/long.md`,
      `${base}/v1/spaces/team-notes/files/reference/long.md?lineStart=3&revision=41`,
    ]);
  });

  it("refuses a file past the ceiling instead of handing back the start of it as the whole", async () => {
    const { client } = clientOver([
      { body: part("x".repeat(600), 1, true) },
      { body: part("y".repeat(600), 2, false) },
    ]);
    await expect(client.readFile("team-notes", "reference/big.md", 1000)).rejects.toThrow("too large");
  });

  it("stops a file that never ends", async () => {
    const endless = Array.from({ length: 80 }, (_, index) => ({ body: part("", index + 1, true) }));
    const { client, calls } = clientOver(endless);
    await expect(client.readFile("team-notes", "reference/loop.md", 1024)).rejects.toThrow("too large");
    expect(calls.length).toBeLessThanOrEqual(64);
  });
});

describe("a path cannot leave its space", () => {
  it.each(["../other-space/files/a.md", "a/../../b.md", "./a.md", "a//b.md", "/etc/passwd", "a/..", ""])(
    "refuses %j before anything is sent",
    async (hostile) => {
      const { client, calls } = clientOver([{ body: part("leak", 1, false) }]);
      await expect(client.readFile("team-notes", hostile, 1024)).rejects.toMatchObject({ code: "bad-request" });
      expect(calls).toHaveLength(0);
    },
  );

  it("sends an encoded traversal, a query mark, a hash and a backslash as plain characters of one name", () => {
    expect(encodeFoldSpacesPath("%2e%2e/a?b#c")).toBe("%252e%252e/a%3Fb%23c");
    expect(encodeFoldSpacesPath("..%2fsecret")).toBe("..%252fsecret");
    expect(encodeFoldSpacesPath("a\\..\\b.md")).toBe("a%5C..%5Cb.md");
  });

  it("takes only ids Fold itself would take for a space", () => {
    expect(isFoldSpaceId("team-notes")).toBe(true);
    expect(isFoldSpaceId("a1b")).toBe(true);
    for (const hostile of [
      "..",
      "ab",
      "Team-Notes",
      "notes/other",
      "-notes",
      "notes-",
      "a".repeat(64),
      "notes?x",
      7,
      null,
    ]) {
      expect(isFoldSpaceId(hostile)).toBe(false);
    }
  });
});

describe("the list of spaces a token can use", () => {
  it("reads each space's id, title, summary, level, owner and how the level was given, and leaves out an entry it cannot read", async () => {
    const { client, calls, base } = clientOver([
      {
        body: {
          count: 3,
          spaces: [
            {
              id: "team-notes",
              title: "Team notes",
              summary: "What the team decided.",
              organization: { id: "org-1", name: "Rose Bakery" },
              access: "contribute",
              via: "team",
              state: "ready",
              revision: "4",
            },
            { id: "Not A Space", title: "Broken" },
            { id: "bare", access: "read" },
          ],
        },
      },
    ]);
    await expect(client.listSpaces()).resolves.toEqual([
      {
        id: "team-notes",
        title: "Team notes",
        summary: "What the team decided.",
        access: "contribute",
        organization: "Rose Bakery",
        organizationId: "org-1",
        via: "team",
      },
      { id: "bare", title: "bare", summary: "", access: "read", organization: "", organizationId: "", via: "" },
    ]);
    expect(calls[0]).toMatchObject({ url: `${base}/v1/spaces`, method: "GET" });
  });
});
