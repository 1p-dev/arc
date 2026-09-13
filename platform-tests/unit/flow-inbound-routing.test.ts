/**
 * A flow may do its own routing (operator ruling, 2026-09-14).
 *
 * The v5 rule made two things mandatory for every `channel.message` flow:
 * read the message through `normaliseInbound`, and route it through an
 * `AgentConversation`. The reading half protects every flow and is unchanged.
 * The routing half assumed there was always a human sentence to route, and on
 * 2026-09-14 it refused a witness flow whose whole point was to own a message
 * deterministically -- record four fields, reply to nothing.
 *
 * These pin the split: what the gate still refuses, what it now accepts, and
 * that a build carrying no `inbound.routing` at all is judged exactly as it
 * was before the field existed.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { validatePrimitiveUsage } from "../../runtime/src/flowdown/runtime/build-security.js";
import {
  DEFAULT_FLOW_INBOUND_ROUTING,
  flowTriggerInboundRouting,
  parseFlowInboundRouting,
  resolveDeclaredInboundRouting,
} from "../../runtime/src/flowdown/store/inbound-routing.js";
import { assertCompiledTriggerRowsAcceptable } from "../../runtime/src/flowdown/store/trigger-registry.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-inbound-routing-"));
});

afterEach(() => {
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

/** An artifact that reads through the normaliser and routes on a model. */
const CONVERSATIONAL_ARTIFACT = [
  'import { normaliseInbound } from "flowdown-runtime/inbound";',
  'import { AgentConversation } from "flowdown-runtime/conversation";',
  "export async function main(rt) {",
  "  const inbound = normaliseInbound(rt);",
  '  const router = new AgentConversation(rt, { id: "router" });',
  '  const route = await router.ask("route", inbound.text, { type: "object" });',
  "  return rt.result({ ok: true, code: route.kind });",
  "}",
].join("\n");

/** An artifact that reads through the normaliser and decides on its fields. */
const DETERMINISTIC_ARTIFACT = [
  'import { normaliseInbound } from "flowdown-runtime/inbound";',
  'import { useState } from "flowdown-runtime/state";',
  "export async function main(rt) {",
  "  const inbound = normaliseInbound(rt);",
  '  useState(rt, "filed").ledger("mail").mark(inbound.senderId, { subject: inbound.subject });',
  '  return rt.result({ ok: true, code: "filed" });',
  "}",
].join("\n");

/** The defect the rule was written for: the payload read by hand. */
const RAW_PAYLOAD_PARSER = [
  "export async function main(rt) {",
  "  const message = rt.input.payload.message;",
  '  const kind = /refund/i.test(message.text) ? "refund" : "other";',
  "  return rt.result({ ok: true, code: kind });",
  "}",
].join("\n");

function writeArtifact(source: string): void {
  nodeFs.writeFileSync(nodePath.join(tmpDir, "artifact.mjs"), source, "utf8");
}

function gate(triggerSubscriptions: unknown[]): void {
  validatePrimitiveUsage({
    flowPath: nodePath.join(tmpDir, "FLOW.md"),
    artifactCwd: tmpDir,
    triggerSubscriptions,
  });
}

const CHANNEL_ROW = {
  type: "event",
  eventType: "channel.message",
  channel: "email",
  filter: { source: "channel", channel: "email", accountId: "support", messageType: "text" },
};
const DETERMINISTIC_ROW = { ...CHANNEL_ROW, inbound: { routing: "deterministic" } };

describe("validatePrimitiveUsage: reading the inbound is not optional", () => {
  it("refuses a raw-payload parser on a conversational flow", () => {
    writeArtifact(RAW_PAYLOAD_PARSER);
    expect(() => gate([CHANNEL_ROW])).toThrow(/never reads the message through normaliseInbound/u);
  });

  /**
   * The half of the rule the ruling kept. A flow that declares it does its own
   * routing is still refused for walking the envelope: shapes differ per
   * channel and move under it, and nothing about a deterministic decision
   * makes a hand-rolled parser safe.
   */
  it("refuses a raw-payload parser on a deterministic flow too", () => {
    writeArtifact(RAW_PAYLOAD_PARSER);
    expect(() => gate([DETERMINISTIC_ROW])).toThrow(/never reads the message through normaliseInbound/u);
  });

  it("says nothing about a flow with no channel.message trigger", () => {
    writeArtifact(RAW_PAYLOAD_PARSER);
    expect(() => gate([{ type: "event", eventType: "webhook.fired", kind: "webhook" }])).not.toThrow();
  });

  it("says nothing when there is no artifact to read -- other gates own that", () => {
    expect(() => gate([CHANNEL_ROW])).not.toThrow();
  });
});

describe("validatePrimitiveUsage: the router is required only of a conversational flow", () => {
  it("still requires AgentConversation when the row says nothing, as every build before this field", () => {
    writeArtifact(DETERMINISTIC_ARTIFACT);
    expect(() => gate([CHANNEL_ROW])).toThrow(/never uses AgentConversation/u);
  });

  it("names the escape hatch in the refusal rather than only the primitive", () => {
    writeArtifact(DETERMINISTIC_ARTIFACT);
    expect(() => gate([CHANNEL_ROW])).toThrow(/"inbound": \{ "routing": "deterministic" \}/u);
  });

  it("requires AgentConversation when the row declares conversation explicitly", () => {
    writeArtifact(DETERMINISTIC_ARTIFACT);
    expect(() => gate([{ ...CHANNEL_ROW, inbound: { routing: "conversation" } }])).toThrow(
      /never uses AgentConversation/u,
    );
  });

  it("accepts a deterministic flow that never touches the router", () => {
    writeArtifact(DETERMINISTIC_ARTIFACT);
    expect(() => gate([DETERMINISTIC_ROW])).not.toThrow();
  });

  it("accepts a deterministic row whose artifact uses the router anyway", () => {
    writeArtifact(CONVERSATIONAL_ARTIFACT);
    expect(() => gate([DETERMINISTIC_ROW])).not.toThrow();
  });

  it("accepts the conversational default when the router is there", () => {
    writeArtifact(CONVERSATIONAL_ARTIFACT);
    expect(() => gate([CHANNEL_ROW])).not.toThrow();
  });

  it("reads the routing off a row wrapped in its own declaration key", () => {
    writeArtifact(DETERMINISTIC_ARTIFACT);
    expect(() =>
      gate([{ ...CHANNEL_ROW, declaration: { ...DETERMINISTIC_ROW, source: "compiled-build" } }]),
    ).not.toThrow();
  });

  /**
   * One conversational row is enough to need the router: that row's messages
   * are human sentences whoever else fires.
   */
  it("relaxes only when every channel.message row is deterministic", () => {
    writeArtifact(DETERMINISTIC_ARTIFACT);
    expect(() => gate([DETERMINISTIC_ROW, CHANNEL_ROW])).toThrow(/never uses AgentConversation/u);
    expect(() => gate([DETERMINISTIC_ROW, { ...DETERMINISTIC_ROW, channel: "telegram" }])).not.toThrow();
  });

  /** A webhook row alongside a deterministic inbound row does not re-arm it. */
  it("ignores non-channel rows when deciding the routing", () => {
    writeArtifact(DETERMINISTIC_ARTIFACT);
    expect(() => gate([DETERMINISTIC_ROW, { type: "event", eventType: "webhook.fired" }])).not.toThrow();
  });

  /**
   * An unrecognised value reads as conversation. The gate is a safety rule, so
   * a typo fails towards asking for the router; acceptance refuses it by name
   * separately.
   */
  it("reads an unrecognised value as conversation", () => {
    writeArtifact(DETERMINISTIC_ARTIFACT);
    expect(() => gate([{ ...CHANNEL_ROW, inbound: { routing: "determinstic" } }])).toThrow(
      /never uses AgentConversation/u,
    );
  });
});

describe("the inbound.routing vocabulary", () => {
  it("defaults to conversation, so an absent field is the behaviour that always was", () => {
    expect(DEFAULT_FLOW_INBOUND_ROUTING).toBe("conversation");
    expect(flowTriggerInboundRouting(CHANNEL_ROW)).toBe("conversation");
    expect(flowTriggerInboundRouting(undefined)).toBe("conversation");
    expect(flowTriggerInboundRouting({ inbound: { routing: "nonsense" } })).toBe("conversation");
    expect(resolveDeclaredInboundRouting([])).toBe("conversation");
  });

  it("takes the two values, case and whitespace insensitively", () => {
    expect(parseFlowInboundRouting("deterministic")).toBe("deterministic");
    expect(parseFlowInboundRouting("  Deterministic ")).toBe("deterministic");
    expect(parseFlowInboundRouting("CONVERSATION")).toBe("conversation");
    expect(parseFlowInboundRouting("determinstic")).toBeUndefined();
    expect(parseFlowInboundRouting(true)).toBeUndefined();
  });
});

describe("assertCompiledTriggerRowsAcceptable: a typo is refused where it can still be fixed", () => {
  it("accepts both values, and a row that declares nothing", () => {
    expect(() => assertCompiledTriggerRowsAcceptable([CHANNEL_ROW])).not.toThrow();
    expect(() => assertCompiledTriggerRowsAcceptable([DETERMINISTIC_ROW])).not.toThrow();
    expect(() =>
      assertCompiledTriggerRowsAcceptable([{ ...CHANNEL_ROW, inbound: { routing: "conversation" } }]),
    ).not.toThrow();
  });

  it("refuses a value that is neither, naming the row and the two it takes", () => {
    expect(() =>
      assertCompiledTriggerRowsAcceptable([{ ...CHANNEL_ROW, inbound: { routing: "none" } }]),
    ).toThrow(/triggerSubscriptions\[0\] has inbound\.routing "none", which is not a value it takes/u);
  });

  it("refuses it inside a wrapped declaration too", () => {
    expect(() =>
      assertCompiledTriggerRowsAcceptable([{ declaration: { ...CHANNEL_ROW, inbound: { routing: 3 } } }]),
    ).toThrow(/inbound\.routing 3, which is not a value it takes/u);
  });

  it("leaves an unrelated `inbound` key alone", () => {
    expect(() =>
      assertCompiledTriggerRowsAcceptable([{ ...CHANNEL_ROW, inbound: { unclaimed: "none" } }]),
    ).not.toThrow();
  });
});
