import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  assertFlowTriggerActivationReady,
  buildChannelMessageTriggerInput,
} from "../../runtime/src/flowdown/ingress/trigger-matching.js";
import type { FlowTriggerSubscription } from "../../runtime/src/flowdown/store/trigger-registry.js";

/**
 * Characterisation pins for the two trigger-runtime exports that had no
 * coverage anywhere when the module was split for the move. Written before the
 * split so the split is measured against them rather than against nothing.
 */

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-trigger-pins-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

function subscription(overrides: Partial<FlowTriggerSubscription> = {}): FlowTriggerSubscription {
  return {
    id: "flow_trigger_test",
    subscriptionId: "flow_trigger_test",
    flowName: "test-flow",
    flowPath: "/workspace/flows/test-flow/FLOW.md",
    workspaceId: "workspace-1",
    type: "event",
    state: "disabled",
    declaration: { eventType: "channel.message" },
    registeredAt: 1,
    fireCount: 0,
    nextFireAt: null,
    ...overrides,
  } as FlowTriggerSubscription;
}

describe("buildChannelMessageTriggerInput", () => {
  it("passes a message with no text through untouched", () => {
    const raw = { channel: "email", senderId: "alice@example.com" };
    expect(buildChannelMessageTriggerInput(raw).message).toEqual(raw);
  });

  it("does not enrich when the first line is not a recognised header", () => {
    const raw = { channel: "email", text: "hello there\n\nSubject: not a header" };
    expect(buildChannelMessageTriggerInput(raw).message).toEqual(raw);
  });

  it("lifts Subject and From out of the body and keeps the original as rawText", () => {
    const text = "Subject: Invoice 42\nFrom: Jane <jane@example.com>\n\nthe body\nsecond line";
    const { message } = buildChannelMessageTriggerInput({ channel: "email", text });
    expect(message.subject).toBe("Invoice 42");
    expect(message.from).toEqual({ name: "Jane", address: "jane@example.com" });
    expect(message.text).toBe("the body\nsecond line");
    expect(message.rawText).toBe(text);
  });

  it("reads a bare From address as an address with no name", () => {
    const { message } = buildChannelMessageTriggerInput({
      channel: "email",
      text: "From: jane@example.com\n\nbody",
    });
    expect(message.from).toEqual({ address: "jane@example.com" });
  });

  it("splits the Auth header into its verdicts", () => {
    const { message } = buildChannelMessageTriggerInput({
      channel: "email",
      text: "Auth: dmarc=pass spf=fail dkim=none\n\nbody",
    });
    expect(message.auth).toEqual({ dmarc: "pass", spf: "fail", dkim: "none" });
  });

  /**
   * Only Subject, From and Auth are recognised. An unrecognised header ends
   * parsing rather than being dropped, so its content stays in the body --
   * the deliberate choice recorded at the regex.
   */
  it("stops at an unrecognised header instead of silently dropping it", () => {
    const raw = { channel: "email", text: "X-Spam: yes\nSubject: hi\n\nbody" };
    expect(buildChannelMessageTriggerInput(raw).message).toEqual(raw);
  });

  it("answers a null contact when the envelope names no channel or sender", () => {
    expect(buildChannelMessageTriggerInput({ text: "hi" }).contactId).toBeNull();
    expect(buildChannelMessageTriggerInput({ channel: "email" }).contactId).toBeNull();
  });
});

describe("assertFlowTriggerActivationReady", () => {
  it("checks nothing for a subscription that is not being activated", () => {
    expect(() =>
      assertFlowTriggerActivationReady({
        subscription: subscription(),
        state: "disabled",
        readinessReportId: undefined,
        ingress: undefined,
      }),
    ).not.toThrow();
  });

  /**
   * Activating a trigger whose flow has no accepted build arms a schedule that
   * fires into the void on every slot, so the refusal names the one next step.
   */
  it("refuses activation when the flow has no accepted build, naming flow_build", () => {
    expect(() =>
      assertFlowTriggerActivationReady({
        subscription: subscription(),
        state: "active",
        readinessReportId: undefined,
        ingress: undefined,
      }),
    ).toThrow(/^no_build: .*flow_build/su);
  });
});
