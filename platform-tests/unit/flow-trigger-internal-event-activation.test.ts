import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";

import {
  setOrchestrationDbPathForTests as setDbPathForTests,
  closeOrchestrationDb as closeDb,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { createFlowBuild } from "../../runtime/src/flowdown/builds/registry.js";
import { assertFlowTriggerActivationReady } from "../../runtime/src/flowdown/ingress/trigger-matching.js";
import {
  flowTriggerRequiresStagedActivation,
  type FlowTriggerSubscription,
} from "../../runtime/src/flowdown/store/trigger-registry.js";

/**
 * Issue #655: an internal event-type trigger cannot activate.
 *
 * Staged activation readiness was built to prove EXTERNAL ingress is admitted:
 * a channel account's admission policy, a webhook route's auth. An internal
 * event type -- `workspace.file_written`, or a flow provider's own
 * `zendesk.ticket.created` -- has no such admission to attest, and the ingress
 * contract cannot even describe it: its parser admits `channel | webhook` only.
 * So the activation gate demanded a report that no tool can issue and the
 * trigger was permanently stuck disabled.
 *
 * What legitimately gates an internal trigger is the accepted build: it exists,
 * its artifact is on disk, and it still matches the source. These pins drive
 * `assertFlowTriggerActivationReady` -- the one gate both `flow_triggers_set_state`
 * and the `flowdown.triggers.setState` RPC call -- and keep the external arms as
 * live controls, so a fix that simply opened the gate would fail them.
 */

const WORKSPACE_ID = "workspace-655";
const FLOW_NAME = "verify-draft";

let tmpDir: string;
let flowDir: string;
let flowPath: string;

const FLOW_SOURCE = "# Flow: verify-draft\n\n## Trigger\n\nWhen a matching file is saved.\n\n## Steps\n\n### Start\n\nReturn.\n";

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-trigger-internal-"));
  flowDir = nodePath.join(tmpDir, "flows", FLOW_NAME);
  nodeFs.mkdirSync(flowDir, { recursive: true });
  flowPath = nodePath.join(flowDir, "FLOW.md");
  nodeFs.writeFileSync(flowPath, FLOW_SOURCE);
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

function acceptBuild(): void {
  createFlowBuild({
    workspaceId: WORKSPACE_ID,
    flowName: FLOW_NAME,
    flowPath,
    artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir },
    compileReport: {},
    status: "built",
  });
}

function subscription(declaration: Record<string, unknown>): FlowTriggerSubscription {
  return {
    id: "flow_trigger_93930ae3669da4a07f94123f9299db92",
    subscriptionId: "flow_trigger_93930ae3669da4a07f94123f9299db92",
    flowName: FLOW_NAME,
    flowPath,
    workspaceId: WORKSPACE_ID,
    type: "event",
    state: "disabled",
    declaration,
    registeredAt: 1,
    fireCount: 0,
    nextFireAt: null,
  } as FlowTriggerSubscription;
}

/** The reported trigger: an internal event nothing outside the runtime delivers. */
const INTERNAL_EVENT = {
  type: "event",
  eventType: "workspace.file_written",
  source: "compiled-build",
  filter: { path: "drafts/*.md" },
};

/** The same class, live on mai today: a flow provider's own event type. */
const PROVIDER_EVENT = {
  type: "event",
  eventType: "zendesk.ticket.created",
  provider: "zendesk-draft-replies",
  source: "compiled-build",
  filter: { provider: "zendesk-draft-replies" },
};

const CHANNEL_EVENT = {
  type: "event",
  eventType: "channel.message",
  channel: "email",
  source: "compiled-build",
  filter: { source: "channel", channel: "email", accountId: "support", from: ["*"] },
};

const WEBHOOK_EVENT = {
  type: "event",
  eventType: "webhook.fired",
  name: "lead-intake",
  source: "compiled-build",
  filter: { name: "lead-intake" },
};

/** No eventType at all: a source-derived prose row. It must stay closed. */
const PROSE_EXTERNAL = {
  description: "When an email arrives on the support address.",
  eventText: "When an email arrives on the support address.",
};

function activate(declaration: Record<string, unknown>): void {
  assertFlowTriggerActivationReady({
    subscription: subscription(declaration),
    state: "active",
    readinessReportId: undefined,
    ingress: undefined,
  });
}

describe("internal event-type trigger activation (#655)", () => {
  it("activates a workspace.file_written trigger with no readiness report or ingress contract", () => {
    acceptBuild();
    expect(() => activate(INTERNAL_EVENT)).not.toThrow();
  });

  it("activates a provider-emitted event trigger the readiness tool cannot describe", () => {
    acceptBuild();
    expect(() => activate(PROVIDER_EVENT)).not.toThrow();
  });

  /**
   * The build gates still apply, and they run before the ingress question, so
   * an internal trigger is not a way past them.
   */
  it("still refuses an internal trigger whose flow has no accepted build", () => {
    expect(() => activate(INTERNAL_EVENT)).toThrow(/^no_build: .*flow_build/su);
  });

  /**
   * The freshness the external path demands applies here too -- arming a build
   * that no longer matches the source fires stale code -- but it is refused by
   * its own name, because no readiness report is involved in this arm.
   */
  it("refuses an internal trigger whose accepted build no longer matches the source, by name", () => {
    acceptBuild();
    nodeFs.writeFileSync(flowPath, `${FLOW_SOURCE}\n### Second\n\nReturn.\n`);
    expect(() => activate(INTERNAL_EVENT)).toThrow(
      /^activation_build_stale: .*flow_build/su,
    );
  });

  // --- controls: the external arms are untouched -------------------------

  it("still requires an activation readiness report for a channel.message trigger", () => {
    acceptBuild();
    expect(() => activate(CHANNEL_EVENT)).toThrow(/^activation_readiness_required:/su);
  });

  it("still requires an activation readiness report for a webhook.fired trigger", () => {
    acceptBuild();
    expect(() => activate(WEBHOOK_EVENT)).toThrow(/^activation_readiness_required:/su);
  });

  /**
   * Fail closed on anything that does not positively name an internal event
   * type. A prose-only row whose sentence describes an inbound email is exactly
   * the shape that must not slip through as "internal".
   */
  it("still requires readiness for an external row that names no event type", () => {
    acceptBuild();
    expect(() => activate(PROSE_EXTERNAL)).toThrow(/^activation_readiness_required:/su);
  });

  /**
   * Registration behaviour does not widen: an internal event trigger still
   * registers disabled and still cannot be armed straight from `flow_build`.
   * Only the deliberate `flow_triggers_set_state` path changes.
   */
  it("leaves internal event triggers staged disabled at registration", () => {
    expect(flowTriggerRequiresStagedActivation(subscription(INTERNAL_EVENT))).toBe(true);
    expect(flowTriggerRequiresStagedActivation(subscription(PROVIDER_EVENT))).toBe(true);
  });
});
