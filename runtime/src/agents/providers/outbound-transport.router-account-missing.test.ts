import { describe, expect, it, vi } from "vitest";

const storeState = vi.hoisted(() => ({ throws: false, empty: false }));
vi.mock("../auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth-profiles/store.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: (...args: Parameters<typeof actual.ensureAuthProfileStore>) => {
      if (storeState.throws) {
        throw new Error("auth store unreadable");
      }
      if (storeState.empty) {
        return { version: 1, profiles: {} };
      }
      return actual.ensureAuthProfileStore(...args);
    },
  };
});
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { stream } from "../pi-api-registry.js";
import { OutboundTransportError, prepareOutboundStreamCall, resolveOutboundTransport } from "./outbound-transport.js";
import { withStreamAuthProfileId } from "./served-model-capture.js";

const ROUTER_KEY = "fixture-router-client-key"; // secret-scan-ok: inert fixture
const A5 = "anthropic:via:cliproxy:a5";

function storeWith(profiles: Record<string, unknown>): AuthProfileStore {
  return { version: 1, profiles } as unknown as AuthProfileStore;
}

const model = {
  id: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
} as never;

describe("a router account id with no router credential fails closed (T-1206)", () => {
  it("refuses a :via: id missing from the store instead of going direct", () => {
    const resolved = resolveOutboundTransport(storeWith({}), A5, "anthropic/claude-opus-5-5", "chat", {
      clientToken: ROUTER_KEY,
    });
    expect(resolved).toMatchObject({ ok: false, reason: "virtual_account_missing", profileId: A5 });
  });

  it("refuses a :via: id holding a key without its via block", () => {
    const store = storeWith({ [A5]: { type: "api_key", provider: "anthropic", key: ROUTER_KEY } });
    expect(resolveOutboundTransport(store, A5, "anthropic/claude-opus-5-5", "chat").ok).toBe(false);
  });

  it("keeps a direct sign-in stored under a :via: id (an earlier takeover) direct", () => {
    const store = storeWith({ [A5]: { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: 1 } });
    expect(resolveOutboundTransport(store, A5, "anthropic/claude-opus-5-5", "chat")).toEqual({
      ok: true,
      mode: "direct",
    });
  });

  it("keeps an ordinary direct id direct", () => {
    expect(resolveOutboundTransport(storeWith({}), "anthropic:default", "anthropic/claude-opus-5-5", "chat")).toEqual({
      ok: true,
      mode: "direct",
    });
  });

  it("a stream call with the router key resolved for a5, after a5 left the store, is refused before any send", () => {
    expect(() =>
      prepareOutboundStreamCall(model, { apiKey: ROUTER_KEY } as never, { store: storeWith({}), profileId: A5 }),
    ).toThrow(OutboundTransportError);
  });

  it("refuses a :via: id when the auth store cannot be read, instead of going direct", () => {
    storeState.throws = true;
    try {
      expect(() => prepareOutboundStreamCall(model, { apiKey: ROUTER_KEY } as never, { profileId: A5 })).toThrow(
        OutboundTransportError,
      );
      // A non-router id with an unreadable store is still handed back to the direct path, as before.
      expect(
        prepareOutboundStreamCall(model, { apiKey: ROUTER_KEY } as never, { profileId: "anthropic:default" }),
      ).toEqual({ handled: false });
    } finally {
      storeState.throws = false;
    }
  });

  it("a real stream() call pinned to a5 with the router key, after a5 left the store, sends nothing", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchSpy);
    storeState.empty = true;
    try {
      const context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never;
      const options = withStreamAuthProfileId({ apiKey: ROUTER_KEY } as Record<string, unknown>, A5);
      try {
        const events = stream(model, context, options as never);
        for await (const _event of events as AsyncIterable<unknown>) {
          // drain
        }
      } catch {
        // refused: expected at head
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      storeState.empty = false;
      vi.unstubAllGlobals();
    }
  });
});
