import { describe, expect, it } from "vitest";
import type { SessionMeta } from "../../sessions/session-files.js";
import type { RouterUpstream } from "../providers/router-provider.types.js";
import {
  ACCOUNT_NO_LONGER_LISTED,
  ACCOUNT_NOT_REPORTED,
  readWhoamiServedBy,
  type WhoamiServedByDeps,
} from "./whoami-served-by.js";

const META: SessionMeta = { sessionId: "s1", updatedAt: 0 };
const SESSION = "agent:main:direct:x";

const UPSTREAMS: RouterUpstream[] = [
  {
    id: "codex",
    company: "openai",
    kind: "subscription",
    label: "Codex",
    plan: "plus",
    accounts: [
      { ref: "aaaa000000000001", label: "first@example.com", status: "active" },
      { ref: "aaaa000000000002", label: "second@example.com", status: "active" },
    ],
    models: ["gpt-5.5"],
    source: "management",
  },
  {
    id: "claude-code",
    company: "anthropic",
    kind: "subscription",
    label: "Claude Code",
    accounts: [{ ref: "bbbb000000000001", label: "third@example.com", status: "cooling" }],
    models: ["claude-opus-5-5"],
    source: "management",
  },
];

function line(entry: unknown): string {
  return JSON.stringify(entry);
}

function assistant(provider: string, authIndex?: string, stopReason?: string): string {
  return line({
    type: "message",
    id: `m-${authIndex ?? "none"}`,
    message: {
      role: "assistant",
      provider,
      ...(stopReason ? { stopReason } : {}),
      model: "gpt-5.5",
      content: [{ type: "text", text: "hi" }],
      ...(authIndex ? { routerTrace: { authIndex, requestId: "0190aaaa-bbbb-7ccc-8ddd-eeeeffff0000" } } : {}),
    },
  });
}

function user(text: string): string {
  return line({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
}

function deps(tail: string | undefined, upstreams: readonly RouterUpstream[] | undefined = UPSTREAMS) {
  const asked: string[] = [];
  const injected: WhoamiServedByDeps = {
    readTail: async () => tail,
    getUpstreams: (provider) => {
      asked.push(provider);
      return upstreams;
    },
  };
  return { injected, asked };
}

describe("readWhoamiServedBy", () => {
  it("names the account behind the latest routed turn by its label", async () => {
    const tail = [
      assistant("cliproxy", "aaaa000000000001"),
      user("again"),
      assistant("cliproxy", "aaaa000000000002"),
      user("and again"),
      // A later turn with no trace (a wrapper-built error) does not hide the routed one.
      assistant("cliproxy", undefined, "error"),
      "",
    ].join("\n");
    const { injected, asked } = deps(tail);
    const servedBy = await readWhoamiServedBy({ sessionKey: SESSION, meta: META, sandboxed: false }, injected);
    expect(servedBy).toEqual({
      router: "cliproxy",
      ref: "aaaa000000000002",
      account: "second@example.com",
      plan: "plus",
    });
    expect(asked).toEqual(["cliproxy"]);
  });

  it("gives a sandboxed session the plan and number, never the email", async () => {
    const { injected } = deps(assistant("cliproxy", "aaaa000000000002"));
    const servedBy = await readWhoamiServedBy({ sessionKey: SESSION, meta: META, sandboxed: true }, injected);
    expect(servedBy).toEqual({ router: "cliproxy", account: "plus account 2", plan: "plus" });
    expect(JSON.stringify(servedBy)).not.toContain("@");
  });

  it("falls back to the upstream's label when the router names no plan (sandboxed)", async () => {
    const { injected } = deps(assistant("cliproxy", "bbbb000000000001"));
    const servedBy = await readWhoamiServedBy({ sessionKey: SESSION, meta: META, sandboxed: true }, injected);
    expect(servedBy).toEqual({ router: "cliproxy", account: "Claude Code account 1" });
  });

  it("says when the router no longer lists the account, with its ref", async () => {
    const { injected } = deps(assistant("cliproxy", "cccc000000000009"));
    const servedBy = await readWhoamiServedBy({ sessionKey: SESSION, meta: META, sandboxed: false }, injected);
    expect(servedBy).toEqual({ router: "cliproxy", ref: "cccc000000000009", account: ACCOUNT_NO_LONGER_LISTED });
  });

  it("says when the router reports no accounts at all", async () => {
    // An explicit undefined would take the default list: no upstreams is an empty one.
    const { injected } = deps(assistant("cliproxy", "aaaa000000000001"), []);
    const servedBy = await readWhoamiServedBy({ sessionKey: SESSION, meta: META, sandboxed: false }, injected);
    expect(servedBy).toEqual({ router: "cliproxy", ref: "aaaa000000000001", account: ACCOUNT_NOT_REPORTED });
  });

  it("is omitted when no assistant message carries a valid trace", async () => {
    const tail = [
      assistant("anthropic"),
      // Malformed trace: refused by isCliProxyRouterTrace.
      line({
        type: "message",
        message: { role: "assistant", provider: "cliproxy", routerTrace: { authIndex: "NOT-HEX" } },
      }),
      // A user message quoting the field is not a turn.
      line({ type: "message", message: { role: "user", routerTrace: { authIndex: "aaaa", requestId: "r1" } } }),
      '{not json "routerTrace"',
    ].join("\n");
    const { injected, asked } = deps(tail);
    expect(await readWhoamiServedBy({ sessionKey: SESSION, meta: META, sandboxed: false }, injected)).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("is omitted with no transcript, no session row or no session key", async () => {
    const { injected } = deps(undefined);
    expect(await readWhoamiServedBy({ sessionKey: SESSION, meta: META, sandboxed: false }, injected)).toBeUndefined();
    const withTail = deps(assistant("cliproxy", "aaaa000000000001")).injected;
    expect(
      await readWhoamiServedBy({ sessionKey: SESSION, meta: undefined, sandboxed: false }, withTail),
    ).toBeUndefined();
    expect(await readWhoamiServedBy({ sessionKey: "", meta: META, sandboxed: false }, withTail)).toBeUndefined();
  });

  it("is omitted when the reader throws", async () => {
    const injected: WhoamiServedByDeps = {
      readTail: async () => {
        throw new Error("EACCES");
      },
      getUpstreams: () => UPSTREAMS,
    };
    expect(await readWhoamiServedBy({ sessionKey: SESSION, meta: META, sandboxed: false }, injected)).toBeUndefined();
  });

  it("is omitted when the account lookup throws", async () => {
    const injected: WhoamiServedByDeps = {
      readTail: async () => assistant("cliproxy", "aaaa000000000001"),
      getUpstreams: () => {
        throw new Error("boom");
      },
    };
    expect(await readWhoamiServedBy({ sessionKey: SESSION, meta: META, sandboxed: false }, injected)).toBeUndefined();
  });

  // review-768 P2-3: a sandboxed session never gets the ref, which an email can be matched to offline.
  it("gives a sandboxed session no ref", async () => {
    const { injected } = deps(assistant("cliproxy", "aaaa000000000001"));
    const servedBy = await readWhoamiServedBy({ sessionKey: SESSION, meta: META, sandboxed: true }, injected);
    expect(servedBy && "ref" in servedBy).toBe(false);
  });

  // review-768 P3-1: a newer turn served by a direct provider means no router account served the latest turn.
  it("is omitted when a direct provider served a turn after the routed one", async () => {
    const tail = [assistant("cliproxy", "aaaa000000000001"), user("again"), assistant("anthropic"), ""].join("\n");
    const { injected } = deps(tail);
    await expect(
      readWhoamiServedBy({ sessionKey: SESSION, meta: META, sandboxed: false }, injected),
    ).resolves.toBeUndefined();
  });
});
