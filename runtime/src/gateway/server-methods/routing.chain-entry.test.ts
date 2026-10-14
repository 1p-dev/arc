/**
 * The write boundary refuses a chain entry the router would drop: a bracketed
 * token outside the level vocabulary never reaches the store, and the message
 * names the vocabulary. A valid level is stored exactly as written.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeRoutingStore, readRoutingTable, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { ErrorCodes } from "../protocol/index.js";
import { routingHandlers } from "./routing.js";

type RespondError = { code?: string; message?: string; details?: unknown };
type RespondCall = [boolean, unknown?, RespondError?];

function call(method: "routing.set" | "routing.session.set", params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = routingHandlers[method];
  return {
    respond,
    run: async () =>
      await handler({
        params,
        respond: respond as never,
        context: {} as never,
        client: null,
        req: { type: "req", id: "req-1", method },
        isWebchatConnect: () => false,
      }),
  };
}

function response(respond: ReturnType<typeof vi.fn>): RespondCall {
  return respond.mock.calls[0] as RespondCall;
}

const A = "player-one-dev-fake/echo-32k";
const B = "player-one-dev-fake/echo-64k";

describe("routing writes and the chain-entry level", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-chain-entry-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a token outside the vocabulary before anything is written", async () => {
    const { respond, run } = call("routing.set", {
      table: { default: { models: [`${A}[loud]`, B] } },
    });
    await run();
    const [ok, , error] = response(respond);
    expect(ok).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(error?.message).toContain("loud");
    expect(error?.message).toContain("off, minimal, low, medium, high, xhigh, max, adaptive");
    expect(readRoutingTable().default).toBeUndefined();
  });

  it("refuses a level with no model in front of it", async () => {
    const { respond, run } = call("routing.set", { table: { default: { models: ["[high]"] } } });
    await run();
    const [ok, , error] = response(respond);
    expect(ok).toBe(false);
    expect(error?.message).toContain("a model in front of it");
  });

  it("stores valid levels exactly as written, on rules, lists and the default alike", async () => {
    const table = {
      lists: { fast: { models: [`${A}[minimal]`] } },
      rules: [
        { id: "r", when: [{ provider: "agent", value: "main" }], use: { models: [`${A}[high]`, `${B}[medium]`] } },
      ],
      default: { models: [`${B}[off]`, `${A}[default]`] },
    };
    const { respond, run } = call("routing.set", { table });
    await run();
    const [ok] = response(respond);
    expect(ok).toBe(true);
    const stored = readRoutingTable();
    expect(stored.lists?.fast?.models).toEqual([`${A}[minimal]`]);
    expect(stored.rules?.[0]?.use).toEqual({ models: [`${A}[high]`, `${B}[medium]`] });
    expect(stored.default).toEqual({ models: [`${B}[off]`, `${A}[default]`] });
  });

  it("applies the same refusal to a per-chat route", async () => {
    const { respond, run } = call("routing.session.set", {
      sessionKey: "agent:main:chat-1",
      use: { models: [`${A}[loud]`] },
    });
    await run();
    const [ok, , error] = response(respond);
    expect(ok).toBe(false);
    expect(error?.message).toContain("loud");
  });
});
