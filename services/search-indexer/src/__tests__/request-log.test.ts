/** What the service writes to its log about a request: methods, paths, lengths and timings. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeWorkspaceFixtures, createWorkspaceFixture } from "./workspace-fixture.js";

const TYPED = "zebrafinch lullaby";

describe("the request log", () => {
  let lines: string[];
  let close: (() => Promise<void>) | undefined;

  beforeEach(() => {
    lines = [];
    // Every search is timed in the log, however fast.
    vi.stubEnv("SEARCH_INDEXER_PROFILE_SEARCH", "1");
    vi.resetModules();
    for (const level of ["log", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    }
  });

  afterEach(async () => {
    await close?.();
    close = undefined;
    await closeWorkspaceFixtures();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  /** A server loaded after the switch above, which it reads as it loads. */
  async function listen(): Promise<string> {
    const { createServer } = await import("../server.js");
    const { config, db } = createWorkspaceFixture();
    const server = createServer({ config, db });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    close = () => new Promise<void>((resolve) => server.close(() => resolve()));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  it("gives a search's path, lengths and timings", async () => {
    const url = await listen();
    expect((await fetch(`${url}/search?q=${encodeURIComponent(TYPED)}`)).status).toBe(200);
    const posted = await fetch(`${url}/search`, { method: "POST", body: JSON.stringify({ q: TYPED }) });
    expect(posted.status).toBe(200);
    const log = lines.join("\n");
    expect(log).toContain("[http] GET /search queryStringChars=");
    expect(log).toContain("[http] POST /search");
    expect(log.match(new RegExp(`queryChars=${TYPED.length}`, "g"))).toHaveLength(2);
    expect(log).not.toMatch(/zebrafinch|lullaby/);
  });

  it("gives the length of a body it cannot read", async () => {
    const url = await listen();
    const answer = await fetch(`${url}/search`, { method: "POST", body: `{"q": ${TYPED}}` });
    expect(answer.status).toBe(500);
    const log = lines.join("\n");
    expect(log).toContain("request body is not JSON (");
    expect(log).not.toMatch(/zebrafinch|lullaby/);
  });
});
