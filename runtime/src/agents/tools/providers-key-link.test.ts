import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfirmedKeyLink, KeyLinkConfirmFacts } from "../../vault/provider-credential-destination.js";

// T-ed83194ae649: providers action=connect with a stored key the gateway holds for a confirm. The tool runs the confirm
// step, refuses a sandboxed session and an agent that holds no use of the item in its chat's project, and sends the
// gateway the confirmed item and host only once the token and a reason come back.

const recorded = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock("../confirm/record.js", () => ({
  recordConfirmedCall: async (call: Record<string, unknown>) => {
    recorded.calls.push(call);
  },
}));

const { clearConfirmTokensForTest } = await import("../confirm/tokens.js");
const { connectWithKeyLinkConfirm, KeyLinkAnswer, keyLinkFactsOf } = await import("./providers-key-link.js");
const { agentHoldsUse } = await import("../../vault/agent-item-use.js");

const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };
const CALL = {
  action: "connect",
  provider: "player-one-provider",
  credentialRef: { source: "vault", provider: "player-one", id: "item-1" },
};
const FACTS: KeyLinkConfirmFacts = {
  reason: "other-provider",
  itemId: "item-1",
  itemTitle: "1p-provider credential",
  itemVersion: 1,
  originalProvider: "1p-provider",
  provider: "player-one-provider",
  host: "https://providers.1p.dev",
  endpoint: "https://providers.1p.dev",
};

/** A gateway that holds the link until it carries the confirmed item and host, as providers.connect does. */
function gateway(facts: KeyLinkConfirmFacts | undefined = FACTS) {
  const sent: Array<{ confirmedLink?: ConfirmedKeyLink; requestedFrom?: string }> = [];
  const request = async (extra: { confirmedLink?: ConfirmedKeyLink; requestedFrom?: string }) => {
    sent.push(extra);
    if (facts && (extra.confirmedLink?.itemId !== facts.itemId || extra.confirmedLink?.host !== facts.host)) {
      throw Object.assign(new Error("held for a confirm"), { details: { keyLinkConfirm: facts } });
    }
    return { profileId: "player-one-provider:default" };
  };
  return { request, sent };
}

async function answerOf(promise: Promise<unknown>) {
  const caught = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(KeyLinkAnswer);
  return (caught as InstanceType<typeof KeyLinkAnswer>).result;
}

function tokenOf(message: string): string {
  return /confirm: "([^"]+)"/.exec(message)?.[1] ?? "";
}

describe("providers connect: a stored key that links after a confirm", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
    recorded.calls = [];
  });

  it("asks to confirm first, naming the item, the provider it was stored for and the host, and connects nothing", async () => {
    const { request, sent } = gateway();
    const answer = await answerOf(
      connectWithKeyLinkConfirm({ request, toolParams: CALL, ctx: CTX, deps: { holdsUse: async () => true } }),
    );
    expect(answer.error).toBe("confirm_required");
    expect(answer.message).toContain('"1p-provider credential" (item-1)');
    expect(answer.message).toContain("stored for 1p-provider");
    expect(answer.message).toContain("https://providers.1p.dev");
    expect(tokenOf(answer.message)).not.toBe("");
    expect(sent).toEqual([{}]);
    expect(recorded.calls).toEqual([]);
  });

  it("connects with the confirmed item and host once the token and a reason come back, and records it", async () => {
    const { request, sent } = gateway();
    const deps = { holdsUse: async () => true };
    const first = await answerOf(connectWithKeyLinkConfirm({ request, toolParams: CALL, ctx: CTX, deps }));
    const issued = tokenOf(first.message);

    // No reason: asked again, the token not spent.
    const noReason = await answerOf(
      connectWithKeyLinkConfirm({ request, toolParams: { ...CALL, confirm: issued }, ctx: CTX, deps }),
    );
    expect(noReason.error).toBe("confirm_reason_required");

    const result = await connectWithKeyLinkConfirm({
      request,
      toolParams: { ...CALL, confirm: issued, reason: "move to the Player One Provider card" },
      ctx: CTX,
      deps,
    });
    expect(result).toEqual({ profileId: "player-one-provider:default" });
    expect(sent.at(-1)).toEqual({
      confirmedLink: { itemId: "item-1", host: "https://providers.1p.dev" },
      requestedFrom: "agent:main:main",
    });
    expect(recorded.calls).toHaveLength(1);
    expect(recorded.calls[0]).toMatchObject({
      kind: "providers:link-stored-key",
      reason: "move to the Player One Provider card",
      data: { vaultItemId: "item-1", originalProvider: "1p-provider", host: "https://providers.1p.dev" },
    });

    // The token works once.
    const again = await answerOf(
      connectWithKeyLinkConfirm({ request, toolParams: { ...CALL, confirm: issued, reason: "again" }, ctx: CTX, deps }),
    );
    expect(again.error).toBe("confirm_required");
    expect(again.message).toMatch(/already used/);
  });

  it("does not take a token for another call, another chat, or an item replaced since", async () => {
    const deps = { holdsUse: async () => true };
    const { request } = gateway();
    const issued = tokenOf(
      (await answerOf(connectWithKeyLinkConfirm({ request, toolParams: CALL, ctx: CTX, deps }))).message,
    );
    const otherCall = await answerOf(
      connectWithKeyLinkConfirm({
        request,
        toolParams: { ...CALL, label: "second", confirm: issued, reason: "r" },
        ctx: CTX,
        deps,
      }),
    );
    expect(otherCall.message).toMatch(/different call/);

    const issued2 = tokenOf(
      (await answerOf(connectWithKeyLinkConfirm({ request, toolParams: CALL, ctx: CTX, deps }))).message,
    );
    const otherChat = await answerOf(
      connectWithKeyLinkConfirm({
        request,
        toolParams: { ...CALL, confirm: issued2, reason: "r" },
        ctx: { ...CTX, sessionKey: "agent:main:other" },
        deps,
      }),
    );
    expect(otherChat.message).toMatch(/another chat/);

    const issued3 = tokenOf(
      (await answerOf(connectWithKeyLinkConfirm({ request, toolParams: CALL, ctx: CTX, deps }))).message,
    );
    const replaced = gateway({ ...FACTS, itemVersion: 2 });
    const changed = await answerOf(
      connectWithKeyLinkConfirm({
        request: replaced.request,
        toolParams: { ...CALL, confirm: issued3, reason: "r" },
        ctx: CTX,
        deps,
      }),
    );
    expect(changed.message).toMatch(/changed since that token was issued/);
    expect(replaced.sent.every((extra) => extra.confirmedLink === undefined)).toBe(true);

    // The destination moved under the same call (its row's address changed): asks again.
    const issued4 = tokenOf(
      (await answerOf(connectWithKeyLinkConfirm({ request, toolParams: CALL, ctx: CTX, deps }))).message,
    );
    const moved = gateway({
      ...FACTS,
      host: "https://providers.1p.dev:8443",
      endpoint: "https://providers.1p.dev:8443",
    });
    const movedAnswer = await answerOf(
      connectWithKeyLinkConfirm({
        request: moved.request,
        toolParams: { ...CALL, confirm: issued4, reason: "r" },
        ctx: CTX,
        deps,
      }),
    );
    expect(movedAnswer.message).toMatch(/changed since that token was issued/);
    expect(moved.sent.every((extra) => extra.confirmedLink === undefined)).toBe(true);

    // The endpoint's path moved on the same host: asks again too.
    const issued6 = tokenOf(
      (await answerOf(connectWithKeyLinkConfirm({ request, toolParams: CALL, ctx: CTX, deps }))).message,
    );
    const pathMoved = gateway({ ...FACTS, endpoint: "https://providers.1p.dev/v1" });
    const pathAnswer = await answerOf(
      connectWithKeyLinkConfirm({
        request: pathMoved.request,
        toolParams: { ...CALL, confirm: issued6, reason: "r" },
        ctx: CTX,
        deps,
      }),
    );
    expect(pathAnswer.message).toMatch(/changed since that token was issued/);
    expect(pathMoved.sent.every((extra) => extra.confirmedLink === undefined)).toBe(true);

    // Another run of the same chat.
    const issued5 = tokenOf(
      (await answerOf(connectWithKeyLinkConfirm({ request, toolParams: CALL, ctx: CTX, deps }))).message,
    );
    const otherRun = await answerOf(
      connectWithKeyLinkConfirm({
        request,
        toolParams: { ...CALL, confirm: issued5, reason: "r" },
        ctx: { ...CTX, runId: "run-2" },
        deps,
      }),
    );
    expect(otherRun.message).toMatch(/another chat or another run/);
  });

  it("refuses a sandboxed session before anything else", async () => {
    const holdsUse = vi.fn(async () => true);
    const { request, sent } = gateway();
    const answer = await answerOf(
      connectWithKeyLinkConfirm({ request, toolParams: CALL, ctx: { ...CTX, sandboxed: true }, deps: { holdsUse } }),
    );
    expect(answer.error).toBe("sandboxed");
    expect(holdsUse).not.toHaveBeenCalled();
    expect(sent).toEqual([{}]);
  });

  it("refuses an agent that holds no use of the item in its chat's project, and issues no token", async () => {
    const { request, sent } = gateway();
    const answer = await answerOf(
      connectWithKeyLinkConfirm({ request, toolParams: CALL, ctx: CTX, deps: { holdsUse: async () => false } }),
    );
    expect(answer.error).toBe("refused");
    expect(answer.message).toMatch(/don't hold use of the Vault item "1p-provider credential"/);
    expect(answer.message).not.toMatch(/confirm:/);
    expect(sent).toEqual([{}]);
  });

  it("says the agent generated the key when it confirms its own key for a custom endpoint", async () => {
    const own: KeyLinkConfirmFacts = {
      reason: "own-import",
      itemId: "item-9",
      itemTitle: "router client key",
      itemVersion: 1,
      createdBy: "main",
      generated: true,
      provider: "cliproxy",
      host: "https://router.example.test",
      endpoint: "https://router.example.test/v1",
    };
    const { request } = gateway(own);
    const answer = await answerOf(
      connectWithKeyLinkConfirm({ request, toolParams: CALL, ctx: CTX, deps: { holdsUse: async () => true } }),
    );
    expect(answer.message).toContain("a key generated in the Vault by this agent (main)");
    expect(answer.message).toContain("https://router.example.test/v1");
  });

  it("passes on any other refusal from the gateway unchanged", async () => {
    const refusal = new Error("credentialRef provenance belongs to a different provider (1p-provider): ...");
    const request = async () => {
      throw refusal;
    };
    await expect(connectWithKeyLinkConfirm({ request, toolParams: CALL, ctx: CTX })).rejects.toBe(refusal);
    expect(keyLinkFactsOf(Object.assign(new Error("x"), { details: { keyLinkConfirm: { reason: "other" } } }))).toBe(
      undefined,
    );
  });
});

describe("agentHoldsUse: the Vault's own per-project check", () => {
  it("is true in the item's project and in a project the operator shared it with, and false in another", async () => {
    const { VaultStore } = await import("../../vault/store.js");
    const { VaultService } = await import("../../vault/service.js");
    const { StaticVaultKeyProvider } = await import("../../vault/key-provider.js");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "key-link-use-"));
    const store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "k",
        keys: { k: Buffer.alloc(32, 3) },
        protection: "memory",
      }),
    });
    try {
      const service = new VaultService({ store });
      await service.initialize();
      const operator = {
        principalType: "operator" as const,
        principalId: "op",
        projectId: "harness-testing",
        operator: true,
        consumer: "test",
        purpose: "test",
      };
      const item = await service.createItem(operator, {
        metadata: { kind: "api-key", title: "1p-provider credential", tags: [], aliases: [] },
        material: Buffer.from("m", "utf8"),
      });
      const agentIn = (projectId: string) => ({
        principalType: "agent" as const,
        principalId: "main",
        agentId: "main",
        projectId,
        sessionKey: "agent:main:main",
        consumer: "providers",
        purpose: "connect a stored key to a provider",
        mainAgent: true,
        sandboxed: false,
        passthrough: false,
      });
      expect(await agentHoldsUse(service, agentIn("harness-testing"), item.id)).toBe(true);
      expect(await agentHoldsUse(service, agentIn("player-one"), item.id)).toBe(false);
      await service.grantItem(operator, {
        itemId: item.id,
        principalType: "project",
        principalId: "player-one",
        projectId: "player-one",
        actions: ["discover", "use"],
      });
      expect(await agentHoldsUse(service, agentIn("player-one"), item.id)).toBe(true);
      expect(await agentHoldsUse(service, agentIn("player-one"), "no-such-item")).toBe(false);
      expect(await agentHoldsUse(service, { ...agentIn("player-one"), sandboxed: true }, item.id)).toBe(false);
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
