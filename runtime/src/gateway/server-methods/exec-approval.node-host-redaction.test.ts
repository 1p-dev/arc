/**
 * The #687 pins: nothing raw leaves the gateway on the node-host path.
 *
 * #682 put the redaction where the approval record is built, and every renderer
 * was moved onto `request.command`. What it did not cover is the rest of the
 * record. A node-host approval carries a `systemRunPlan` -- the prepare step's
 * argv, its formatted command text and the shell payload -- and a
 * `systemRunBinding`, and the gateway publishes the record whole: on the
 * `exec.approval.requested` broadcast, on `exec.approval.resolved`, from
 * `exec.approval.list`, and into the channel forwarder, whose per-channel
 * payload builders are handed the request object. `commandArgv` is already
 * withheld for host=node; the two argv arrays inside the plan and the binding
 * were not, and a `sh -lc` wrapper keeps the whole command line in one element.
 *
 * The fixture is the #682 command wrapped the way the node prepare step wraps
 * it, with a quoted literal and a bare `ek_` token, so the pins can assert both
 * halves of the rendering. The strongest assertion here is not on one field: it
 * is that neither secret appears ANYWHERE in the serialised payload.
 *
 * Since the 2026-09-08 ruling ("redact only secret-looking literals") the
 * wrapper is rendered one level down instead of being replaced whole: an
 * `sh -lc "<the command>"` literal is the command the operator is being asked
 * to approve, not a value, so it reads -- and the secret inside it is still
 * caught, which is what these pins hold.
 *
 * These fail at the parent of the fix, which is the point.
 */

import { describe, expect, it } from "vitest";
import { buildExecApprovalFollowupPrompt } from "../../agents/bash-tools.exec-approval-followup.js";
import type { SystemRunApprovalPlan } from "../../infra/exec-approvals.js";
import { hashCommandText } from "../../infra/redact-command-text.js";
import { ExecApprovalManager } from "../exec-approval-manager.js";
import { createExecApprovalHandlers } from "./exec-approval.js";

const LINE_KEY = "ek_live_9f31c4a7b2e84d5f8c1a6b3d";
const WEBHOOK_SECRET = "wh_s3cr3t_value_that_must_never_appear_at_all";
/** What the agent asked for: the shell payload the node echoes back as the preview. */
const SHELL_PAYLOAD = `printf '%s' '${WEBHOOK_SECRET}' | /usr/local/bin/player-one-vault import --key ${LINE_KEY}`;
/** What `system.run.prepare` returns: the hardened argv, formatted. */
const PLAN_ARGV = ["/bin/sh", "-lc", SHELL_PAYLOAD];
const PLAN_COMMAND_TEXT = `/bin/sh -lc "${SHELL_PAYLOAD}"`;
const PLAN_HASH = hashCommandText(PLAN_COMMAND_TEXT);
const SESSION_KEY = "agent:main:main";
const NODE_ID = "node-1";

function nodePlan(): SystemRunApprovalPlan {
  return {
    argv: [...PLAN_ARGV],
    cwd: "/work",
    commandText: PLAN_COMMAND_TEXT,
    commandPreview: SHELL_PAYLOAD,
    agentId: "main",
    sessionKey: SESSION_KEY,
  };
}

type Broadcast = { event: string; payload: Record<string, unknown> };
type Forwarded = { id: string; request: Record<string, unknown> };

function expectNoSecret(subject: string, label: string): void {
  expect(subject, label).not.toContain(WEBHOOK_SECRET);
  expect(subject, label).not.toContain(LINE_KEY);
}

async function driveNodeApproval(decision: "allow-once" | "deny"): Promise<{
  manager: ExecApprovalManager;
  handlers: ReturnType<typeof createExecApprovalHandlers>;
  context: Record<string, unknown>;
  broadcasts: Broadcast[];
  forwarded: Forwarded[];
  listed: Record<string, unknown>[];
  entries: Array<{ text: string; data?: Record<string, unknown> }>;
}> {
  const manager = new ExecApprovalManager();
  const broadcasts: Broadcast[] = [];
  const forwarded: Forwarded[] = [];
  const entries: Array<{ text: string; data?: Record<string, unknown> }> = [];
  const handlers = createExecApprovalHandlers(manager, {
    appendSystemEntry: (async (params: unknown) => {
      entries.push(params as { text: string; data?: Record<string, unknown> });
      return { ok: true };
    }) as never,
    forwarder: {
      handleRequested: async (request: unknown) => {
        forwarded.push(request as Forwarded);
        return true;
      },
      handleResolved: async (resolved: unknown) => {
        forwarded.push(resolved as Forwarded);
      },
      handleExpired: async () => {},
    } as never,
  });

  const context = {
    broadcast: (event: string, payload: Record<string, unknown>) => {
      broadcasts.push({ event, payload });
    },
    hasExecApprovalClients: () => true,
    logGateway: { warn: () => {}, error: () => {} },
  };
  const client = { connId: "c1", connect: { client: { id: "test-client" } } };

  const requested = handlers["exec.approval.request"]({
    params: {
      host: "node",
      nodeId: NODE_ID,
      systemRunPlan: nodePlan(),
      sessionKey: SESSION_KEY,
      agentId: "main",
      cwd: "/work",
      twoPhase: true,
      timeoutMs: 5_000,
    },
    respond: () => {},
    context,
    client,
  } as never) as Promise<void>;

  // The request handler queues its system entry without awaiting it.
  await new Promise((resolve) => setTimeout(resolve, 0));

  const pending = manager.listPending();
  expect(pending).toHaveLength(1);
  const approvalId = pending[0].id;

  const listed: Record<string, unknown>[] = [];
  void handlers["exec.approval.list"]({
    params: {},
    respond: (_ok: boolean, result: { approvals: Record<string, unknown>[] }) => {
      listed.push(...result.approvals);
    },
    context,
    client,
  } as never);

  await (handlers["exec.approval.resolve"]({
    params: { id: approvalId, decision },
    respond: () => {},
    context,
    client,
  } as never) as Promise<void>);

  await requested;
  await new Promise((resolve) => setTimeout(resolve, 0));

  return { manager, handlers, context, broadcasts, forwarded, listed, entries };
}

describe("a node-host approval publishes no raw command (#687)", () => {
  it("renders the plan's command text on the requested broadcast", async () => {
    const { broadcasts } = await driveNodeApproval("allow-once");
    const requested = broadcasts.find((entry) => entry.event === "exec.approval.requested");
    expect(requested).toBeDefined();
    const request = requested!.payload.request as {
      command: string;
      systemRunPlan: SystemRunApprovalPlan;
    };

    // The prepare step's formatting puts the whole payload inside one double
    // quoted literal. Since the 2026-09-08 ruling that literal is not itself a
    // secret -- it is the command the operator is being asked about -- so it is
    // rendered one level down: the wrapper and the pipeline read, the quoted
    // secret is a placeholder, the bare token keeps its shape, and the hash
    // still names the whole command.
    expect(request.command).toBe(
      `/bin/sh -lc "printf '%s' '<redacted ${WEBHOOK_SECRET.length} chars>' ` +
        `| /usr/local/bin/player-one-vault import --key ek_liv…6b3d" [#${PLAN_HASH}]`,
    );
    expectNoSecret(request.command, "broadcast request.command");

    // The field the issue names, through the same renderer, so it agrees with
    // request.command down to the hash rather than becoming a second identity.
    expect(request.systemRunPlan.commandText).toBe(request.command);
    expectNoSecret(request.systemRunPlan.commandText, "broadcast systemRunPlan.commandText");

    // The program and the pipeline still read, which is the decision surface.
    expect(request.command).toContain("/bin/sh -lc");
  });

  it("renders the plan's preview, which is the operator's own command line", async () => {
    const { broadcasts } = await driveNodeApproval("allow-once");
    const requested = broadcasts.find((entry) => entry.event === "exec.approval.requested");
    const plan = (requested!.payload.request as { systemRunPlan: SystemRunApprovalPlan }).systemRunPlan;

    // `request.commandPreview` is withheld for host=node, so the channel cards
    // fall through to this field; unrendered, it is the whole raw command.
    expect(plan.commandPreview).toBeTruthy();
    expectNoSecret(String(plan.commandPreview), "broadcast systemRunPlan.commandPreview");
    // Rendered as the command line it is: the quoted literal becomes a
    // placeholder of the same length, and the bare `ek_` token keeps its shape
    // and loses its value.
    expect(plan.commandPreview).toContain(`<redacted ${WEBHOOK_SECRET.length} chars>`);
    expect(plan.commandPreview).toContain("ek_liv");
    expect(plan.commandPreview).toContain("…");
    expect(plan.commandPreview).toContain(`[#${hashCommandText(SHELL_PAYLOAD)}]`);
  });

  it("renders the argv the wrapper hides the command in", async () => {
    const { broadcasts } = await driveNodeApproval("allow-once");
    const request = (
      broadcasts.find((entry) => entry.event === "exec.approval.requested")!.payload as {
        request: { systemRunPlan: SystemRunApprovalPlan; systemRunBinding: { argv: string[] } };
      }
    ).request;

    // `sh -lc <whole command>` puts the command in one element, in the plan and
    // in the binding. The wrapper itself stays readable.
    expect(request.systemRunPlan.argv[0]).toBe("/bin/sh");
    expect(request.systemRunPlan.argv[1]).toBe("-lc");
    expectNoSecret(request.systemRunPlan.argv.join(" "), "broadcast systemRunPlan.argv");
    expect(request.systemRunPlan.argv[2]).toContain(`<redacted ${WEBHOOK_SECRET.length} chars>`);
    expect(request.systemRunPlan.argv[2]).toContain("ek_liv");
    expectNoSecret(request.systemRunBinding.argv.join(" "), "broadcast systemRunBinding.argv");
  });

  it("keeps both secrets out of every field of every published payload", async () => {
    const { broadcasts, forwarded, listed } = await driveNodeApproval("allow-once");
    expect(broadcasts.map((entry) => entry.event)).toEqual(
      expect.arrayContaining(["exec.approval.requested", "exec.approval.resolved"]),
    );
    expect(forwarded).toHaveLength(2);
    expect(listed).toHaveLength(1);

    for (const [label, value] of [
      ["broadcasts", broadcasts],
      ["forwarder", forwarded],
      ["exec.approval.list", listed],
    ] as const) {
      expectNoSecret(JSON.stringify(value), `${label} payload`);
    }
  });

  it("keeps the raw plan on the record, because the node run is re-bound from it", async () => {
    const manager = new ExecApprovalManager();
    const handlers = createExecApprovalHandlers(manager, {
      appendSystemEntry: (async () => ({ ok: true })) as never,
    });
    const context = {
      broadcast: () => {},
      hasExecApprovalClients: () => true,
      logGateway: { warn: () => {}, error: () => {} },
    };
    const client = { connId: "c1", connect: { client: { id: "test-client" } } };
    void (handlers["exec.approval.request"]({
      params: {
        host: "node",
        nodeId: NODE_ID,
        systemRunPlan: nodePlan(),
        sessionKey: SESSION_KEY,
        agentId: "main",
        cwd: "/work",
        twoPhase: true,
        timeoutMs: 5_000,
      },
      respond: () => {},
      context,
      client,
    } as never) as Promise<void>);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Not a leak: the record never leaves the process. `node-invoke-system-run-
    // approval.ts` reads this back and writes commandText into the invoke params
    // as rawCommand, where the node refuses anything that does not match the
    // argv it was handed (`validateSystemRunCommandConsistency`). Redacting in
    // place would refuse every approved node run, which is why the rendering is
    // done on the way out and not at the record.
    const [pending] = manager.listPending();
    const stored = manager.getSnapshot(pending.id)!.request.systemRunPlan!;
    expect(stored.commandText).toBe(PLAN_COMMAND_TEXT);
    expect(stored.argv).toEqual(PLAN_ARGV);

    manager.resolve(pending.id, "deny", "test");
  });

  it("still writes the redacted form to the transcript entries", async () => {
    const { entries } = await driveNodeApproval("allow-once");
    const requestedEntry = entries.find((entry) => entry.data?.event === "requested");
    const resolvedEntry = entries.find((entry) => entry.data?.event === "resolved");
    expect(requestedEntry).toBeDefined();
    expect(resolvedEntry).toBeDefined();
    expectNoSecret(requestedEntry!.text, "requested entry text");
    expectNoSecret(String(requestedEntry!.data?.command), "requested entry data.command");
    expectNoSecret(resolvedEntry!.text, "resolved entry text");
    expect(requestedEntry!.text).toContain(`[#${PLAN_HASH}]`);
  });
});

describe("the request-to-completion matching aid on the node path (#687)", () => {
  it("agrees with the completion message whenever both sides render the same text", async () => {
    const { broadcasts } = await driveNodeApproval("allow-once");
    const request = broadcasts.find((entry) => entry.event === "exec.approval.requested")!.payload.request as {
      command: string;
    };
    const followup = buildExecApprovalFollowupPrompt({
      command: PLAN_COMMAND_TEXT,
      result: { status: "completed", exitCode: 0 },
    });

    expectNoSecret(followup, "followup prompt");
    expect(followup).toContain(`[#${PLAN_HASH}]`);
    expect(request.command).toContain(`[#${PLAN_HASH}]`);
  });

  it("does not agree today, because the two sides are fed different text (issue note, not the fix)", () => {
    // `bash-tools.exec-host-node.ts` builds the followup target from
    // `params.command` -- the agent's own command line -- while the approval
    // request carries the plan the node's prepare step returned, which is the
    // hardened argv formatted. The hashes therefore name two different strings
    // and the operator's matching aid does not match on this path.
    //
    // #687 says the one-line fix (feed the completion the plan's command text)
    // changes which text the model is shown and wants a live check on a node
    // host before landing, so this pin records the state rather than changing
    // it. Security is unaffected either way: both sides are redacted.
    const completionFromAgentCommand = buildExecApprovalFollowupPrompt({
      command: SHELL_PAYLOAD,
      result: { status: "completed", exitCode: 0 },
    });
    expectNoSecret(completionFromAgentCommand, "followup from the agent's command");
    expect(completionFromAgentCommand).toContain(`[#${hashCommandText(SHELL_PAYLOAD)}]`);
    expect(hashCommandText(SHELL_PAYLOAD)).not.toBe(PLAN_HASH);
  });
});
