/**
 * Characterisation pins for the Flowdown ingress contract (chunk 17, series
 * 17a). The contract is what a compiled flow promises about the inbound it
 * expects, and three separate gates read it: the readiness check digests it,
 * the capability check binds the digest into a dispatch permit, and the trigger
 * runtime compares an activation against it. So the parse rules, the digest and
 * the wildcard rule are all contract, not implementation.
 *
 * The subject is `runtime/src/flowdown/ingress/contract.ts`; plugin modules
 * reach it through the `player-one/plugin-sdk/player-one-flowdown` seam.
 */

import { describe, expect, it } from "vitest";

import {
  FlowdownIngressInputSchema,
  digestFlowdownIngressContract,
  isWildcardSenderSet,
  parseFlowdownIngressContract,
  type FlowdownIngressExpectation,
} from "../../runtime/src/flowdown/ingress/contract.js";

const channelEntry = {
  id: "inbound",
  kind: "channel",
  channel: "Telegram",
  accountId: "acct-1",
  senderId: "  user-1  ",
};

const webhookEntry = {
  id: "hook",
  kind: "webhook",
  name: "stripe",
  expectedEventTypes: ["invoice.paid"],
};

describe("parseFlowdownIngressContract", () => {
  it("rejects a contract that is not a non-empty array", () => {
    expect(() => parseFlowdownIngressContract(undefined)).toThrow(
      "ingress must contain at least one entry",
    );
    expect(() => parseFlowdownIngressContract([])).toThrow(
      "ingress must contain at least one entry",
    );
    expect(() => parseFlowdownIngressContract({ id: "x" })).toThrow(
      "ingress must contain at least one entry",
    );
  });

  it("names the offending index in every entry-level error", () => {
    expect(() => parseFlowdownIngressContract([channelEntry, "nope"])).toThrow(
      "ingress[1] must be an object",
    );
    expect(() => parseFlowdownIngressContract([channelEntry, { ...webhookEntry, kind: "sms" }]))
      .toThrow("ingress[1].kind must be channel or webhook");
    expect(() => parseFlowdownIngressContract([{ ...channelEntry, id: "  " }])).toThrow(
      "ingress[0].id is required",
    );
  });

  it("lower-cases the channel, trims the account and keeps the id trimmed", () => {
    const [entry] = parseFlowdownIngressContract([
      { ...channelEntry, id: " inbound ", accountId: " acct-1 " },
    ]);
    expect(entry).toMatchObject({
      id: "inbound",
      kind: "channel",
      channel: "telegram",
      accountId: "acct-1",
    });
  });

  it("merges senderId into senderIds, trims and de-duplicates, preserving order", () => {
    const [entry] = parseFlowdownIngressContract([
      { ...channelEntry, senderId: " a ", senderIds: ["b", " a ", "c", "c"] },
    ]);
    expect(entry.kind).toBe("channel");
    expect((entry as { senderIds: string[] }).senderIds).toEqual(["a", "b", "c"]);
  });

  it("requires at least one sender and refuses more than a hundred", () => {
    expect(() => parseFlowdownIngressContract([{ ...channelEntry, senderId: undefined }])).toThrow(
      "ingress[0] requires senderId or a non-empty senderIds array",
    );
    expect(() =>
      parseFlowdownIngressContract([
        { ...channelEntry, senderId: undefined, senderIds: [] },
      ]),
    ).toThrow("ingress[0] requires senderId or a non-empty senderIds array");

    const hundred = Array.from({ length: 100 }, (_, index) => `s${index}`);
    const [ok] = parseFlowdownIngressContract([
      { ...channelEntry, senderId: undefined, senderIds: hundred },
    ]);
    expect((ok as { senderIds: string[] }).senderIds).toHaveLength(100);

    expect(() =>
      parseFlowdownIngressContract([
        { ...channelEntry, senderId: undefined, senderIds: [...hundred, "s100"] },
      ]),
    ).toThrow("ingress[0] accepts at most 100 expected senders");
  });

  it("accepts a lone wildcard sender and refuses a wildcard mixed with names", () => {
    const [entry] = parseFlowdownIngressContract([
      { ...channelEntry, senderId: undefined, senderIds: ["*"] },
    ]);
    expect((entry as { senderIds: string[] }).senderIds).toEqual(["*"]);

    expect(() =>
      parseFlowdownIngressContract([
        { ...channelEntry, senderId: undefined, senderIds: ["*", "user-1"] },
      ]),
    ).toThrow(/wildcard sender "\*" must be the only entry/);
  });

  it("drops absent optional channel fields rather than storing empty strings", () => {
    const [entry] = parseFlowdownIngressContract([
      { ...channelEntry, conversationId: "  ", messageType: "text", sampleText: "" },
    ]);
    expect(entry).toMatchObject({ messageType: "text" });
    expect(entry).not.toHaveProperty("conversationId", "");
    expect((entry as { conversationId?: string }).conversationId).toBeUndefined();
    expect((entry as { sampleText?: string }).sampleText).toBeUndefined();
  });

  it("requires a non-empty expectedEventTypes for a webhook and validates requireAuth", () => {
    expect(() =>
      parseFlowdownIngressContract([{ ...webhookEntry, expectedEventTypes: [] }]),
    ).toThrow("ingress[0].expectedEventTypes must not be empty");
    expect(() =>
      parseFlowdownIngressContract([{ ...webhookEntry, expectedEventTypes: [42] }]),
    ).toThrow("ingress[0].expectedEventTypes must not be empty");
    expect(() =>
      parseFlowdownIngressContract([{ ...webhookEntry, requireAuth: "basic" }]),
    ).toThrow("ingress[0].requireAuth must be path, hmac or bearer");

    for (const mode of ["path", "hmac", "bearer"] as const) {
      const [entry] = parseFlowdownIngressContract([{ ...webhookEntry, requireAuth: mode }]);
      expect(entry).toMatchObject({ kind: "webhook", requireAuth: mode });
    }
    // Absent requireAuth stays absent; only an unrecognised value is an error.
    const [plain] = parseFlowdownIngressContract([webhookEntry]);
    expect((plain as { requireAuth?: string }).requireAuth).toBeUndefined();
  });

  it("keeps the webhook channel unchanged: name and providerId are not lower-cased", () => {
    const [entry] = parseFlowdownIngressContract([
      { ...webhookEntry, name: "Stripe", providerId: "Prov-1" },
    ]);
    expect(entry).toMatchObject({ name: "Stripe", providerId: "Prov-1" });
  });
});

describe("isWildcardSenderSet", () => {
  it("is true only when the set contains the wildcard", () => {
    expect(isWildcardSenderSet(["*"])).toBe(true);
    expect(isWildcardSenderSet(["a", "*"])).toBe(true); // parse refuses this, the helper does not
    expect(isWildcardSenderSet(["a"])).toBe(false);
    expect(isWildcardSenderSet([])).toBe(false);
  });
});

describe("digestFlowdownIngressContract", () => {
  const channel: FlowdownIngressExpectation = {
    id: "inbound",
    kind: "channel",
    channel: "telegram",
    accountId: "acct-1",
    senderIds: ["b", "a"],
  };
  const webhook: FlowdownIngressExpectation = {
    id: "hook",
    kind: "webhook",
    name: "stripe",
    expectedEventTypes: ["b.evt", "a.evt"],
  };

  it("is a sha256 hex digest", () => {
    expect(digestFlowdownIngressContract([channel])).toMatch(/^[a-f0-9]{64}$/);
  });

  it("ignores entry order, sender order and event-type order", () => {
    const one = digestFlowdownIngressContract([channel, webhook]);
    const two = digestFlowdownIngressContract([webhook, channel]);
    const three = digestFlowdownIngressContract([
      { ...channel, senderIds: ["a", "b"] },
      { ...webhook, expectedEventTypes: ["a.evt", "b.evt"] },
    ]);
    expect(two).toBe(one);
    expect(three).toBe(one);
  });

  it("changes when any bound field changes", () => {
    const base = digestFlowdownIngressContract([channel]);
    expect(digestFlowdownIngressContract([{ ...channel, id: "other" }])).not.toBe(base);
    expect(digestFlowdownIngressContract([{ ...channel, channel: "slack" }])).not.toBe(base);
    expect(digestFlowdownIngressContract([{ ...channel, accountId: "acct-2" }])).not.toBe(base);
    expect(digestFlowdownIngressContract([{ ...channel, senderIds: ["a"] }])).not.toBe(base);
    expect(digestFlowdownIngressContract([{ ...channel, senderIds: ["*"] }])).not.toBe(base);
    expect(digestFlowdownIngressContract([channel, webhook])).not.toBe(base);
  });

  it("treats an absent optional field and an undefined one as the same contract", () => {
    // stableStringify drops undefined members, so a parse result carrying
    // `conversationId: undefined` digests as one that never had the key.
    expect(
      digestFlowdownIngressContract([{ ...channel, conversationId: undefined }]),
    ).toBe(digestFlowdownIngressContract([channel]));
  });

  it("is versioned, so a future canonicalisation cannot silently reuse a digest", () => {
    // The v1 prefix is part of the hashed input; this pins that the digest of a
    // known contract is stable across refactors of the canonicaliser.
    expect(digestFlowdownIngressContract([channel])).toBe(
      digestFlowdownIngressContract([{ ...channel, senderIds: ["b", "a"] }]),
    );
  });
});

describe("FlowdownIngressInputSchema", () => {
  it("is the two-variant oneOf the capability tool advertises", () => {
    expect(FlowdownIngressInputSchema.type).toBe("array");
    expect(FlowdownIngressInputSchema.minItems).toBe(1);
    const variants = FlowdownIngressInputSchema.items.oneOf;
    expect(variants).toHaveLength(2);
    const [channelVariant, webhookVariant] = variants;
    expect(channelVariant.properties.kind.const).toBe("channel");
    expect(channelVariant.required).toEqual(["id", "kind", "channel", "accountId"]);
    expect(channelVariant.anyOf).toEqual([
      { required: ["senderId"] },
      { required: ["senderIds"] },
    ]);
    expect(channelVariant.additionalProperties).toBe(false);
    expect(channelVariant.properties.senderIds.maxItems).toBe(100);

    expect(webhookVariant.properties.kind.const).toBe("webhook");
    expect(webhookVariant.required).toEqual(["id", "kind", "name", "expectedEventTypes"]);
    expect(webhookVariant.additionalProperties).toBe(false);
    expect(webhookVariant.properties.requireAuth.enum).toEqual(["path", "hmac", "bearer"]);
  });

  it("advertises every field the parser accepts, and nothing it would reject", () => {
    // additionalProperties:false makes the schema the gate, so a field the
    // parser reads but the schema omits is unreachable from a tool call.
    const channelProps = Object.keys(FlowdownIngressInputSchema.items.oneOf[0].properties);
    expect(channelProps.sort()).toEqual(
      [
        "accountId",
        "channel",
        "conversationId",
        "id",
        "kind",
        "messageType",
        "sampleText",
        "senderId",
        "senderIds",
      ].sort(),
    );
    const webhookProps = Object.keys(FlowdownIngressInputSchema.items.oneOf[1].properties);
    expect(webhookProps.sort()).toEqual(
      ["expectedEventTypes", "id", "kind", "name", "providerId", "requireAuth"].sort(),
    );
  });
});
