import { describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { GatewayRequestContext } from "./types.js";

// T-cbf778d4a8f4: chat.activity carries how the chat's own accounts bill (chat-served-billing.ts, pinned in its own
// test), from the row it read, so the chip's "Pay per use" note follows the account that serves the turn.

const state = vi.hoisted(() => ({ entry: undefined as SessionEntry | undefined, seen: [] as unknown[] }));

vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  loadSessionEntry: (key: string) => ({
    cfg: { session: { mainKey: "main" } },
    storePath: "/tmp/account-billing-activity/sessions.json",
    entry: state.entry ? structuredClone(state.entry) : undefined,
    canonicalKey: key,
  }),
}));

vi.mock("./chat-served-billing.js", () => ({
  chatAccountBilling: (entry: unknown) => {
    state.seen.push(entry);
    return entry ? [{ provider: "anthropic", billing: "pay_per_use" }] : [];
  },
}));

const { resolveChatActivitySnapshot } = await import("./chat.js");

function context(): GatewayRequestContext {
  return {
    chatAbortControllers: new Map(),
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

describe("chat.activity says how the chat's own accounts bill", () => {
  it("reads them from the chat's row", async () => {
    state.entry = {
      sessionId: "session-billing",
      updatedAt: 1,
      sessionFile: "/tmp/account-billing-activity/none.jsonl",
      playerOneSessionVersion: 1,
      authProfileOverride: "anthropic:key",
    } as SessionEntry;
    const snapshot = await resolveChatActivitySnapshot("agent:main:aa:billing", context());
    expect(snapshot.accountBilling).toEqual([{ provider: "anthropic", billing: "pay_per_use" }]);
    expect((state.seen.at(-1) as SessionEntry).authProfileOverride).toBe("anthropic:key");
  });

  it("is empty for a chat with no row", async () => {
    state.entry = undefined;
    const snapshot = await resolveChatActivitySnapshot("agent:main:aa:none", context());
    expect(snapshot.accountBilling).toEqual([]);
  });
});
