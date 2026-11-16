import { readdirSync, readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PROXY_UNSUPPORTED_HEADER } from "../canon/wire-headers.js";
import { setGlobalPluginLogger } from "../logging/tagged-log.js";

/**
 * What the endpoint does when it leaves part of a request out: it says so on
 * the response and in the log, and it does so in one place for every wire.
 */

const logged: string[] = [];

vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

function fakeRes(headersSent = false) {
  const headers = new Map<string, string>();
  const res = { headersSent, setHeader: (name: string, value: string) => headers.set(name, value) };
  return { res: res as unknown as ServerResponse, headers };
}

beforeEach(() => {
  logged.length = 0;
  // A new sink gives the tagged logger a new de-duplication memory.
  setGlobalPluginLogger({ info: (message: string) => logged.push(message), warn: vi.fn(), error: vi.fn() });
});

describe("announcing what a request asked for that was left out", () => {
  it("names the fields on the response and logs them once at info under a stable event name", async () => {
    const { announceDropped } = await import("./protocol-proxy-shared.js");
    const { res, headers } = fakeRes();

    announceDropped(res, ["reasoning-items", "web-search"], "responses", "test-provider/test-model");

    expect(headers.get(PROXY_UNSUPPORTED_HEADER)).toBe("reasoning-items,web-search");
    expect(logged).toEqual([
      "[llm-endpoint] lvl=info evt=llm-endpoint-field-dropped fields=reasoning-items,web-search model=test-provider/test-model wire=responses",
    ]);
  });

  it("logs what a stock Codex turn leaves out once, not once per request", async () => {
    // RED when it logged per call: Codex sends web_search and replays reasoning
    // items on every turn, so a session was one info line a turn.
    const { announceDropped } = await import("./protocol-proxy-shared.js");

    for (let turn = 0; turn < 50; turn++) {
      announceDropped(fakeRes().res, ["reasoning-items", "web-search"], "responses", "test-provider/test-model");
    }
    announceDropped(fakeRes().res, ["web-search"], "responses", "test-provider/test-model");
    announceDropped(fakeRes().res, ["web-search"], "responses", "other-provider/other-model");

    expect(logged).toHaveLength(3);
  });

  it("says nothing when nothing was left out, or when the body has begun", async () => {
    const { announceDropped } = await import("./protocol-proxy-shared.js");
    const none = fakeRes();
    const begun = fakeRes(true);

    announceDropped(none.res, [], "responses", "p/m");
    announceDropped(begun.res, ["web-search"], "responses", "p/m");

    expect(none.headers.size + begun.headers.size).toBe(0);
    expect(logged).toEqual([]);
  });

  it("has one implementation, not one per wire", () => {
    const sources = readdirSync(import.meta.dirname).filter(
      (name) => /^protocol-proxy-.*\.ts$/.test(name) && !name.endsWith(".test.ts"),
    );
    const owners = sources.filter((name) =>
      /function announceDropped\(/.test(readFileSync(`${import.meta.dirname}/${name}`, "utf8")),
    );

    expect(owners).toEqual(["protocol-proxy-shared.ts"]);
  });
});
