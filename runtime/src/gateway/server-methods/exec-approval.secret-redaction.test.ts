/**
 * The #682 pins.
 *
 * On 2026-09-03 an agent ran `printf '%s' '<secret>' | ... vault import ...`
 * twice, and the exec approval flow wrote the whole command line, secret in the
 * clear, into three transcript messages: the request, the decision and the
 * completion. This file drives all four writers with a fixture command that
 * carries a quoted secret and an `ek_` token, and asserts that neither string
 * survives into anything durable while the messages still identify the command.
 *
 * These fail at the parent of the fix, which is the point.
 *
 * The second describe block below is the 2026-09-08 ruling on the same card:
 * only a secret-looking literal is redacted, because a card whose command the
 * operator cannot read is not a decision surface. The two blocks are the two
 * halves of the same rule and are meant to be read together.
 */

import { describe, expect, it } from "vitest";
import { buildExecApprovalFollowupPrompt } from "../../agents/bash-tools.exec-approval-followup.js";
import { buildApprovalPendingMessage } from "../../agents/bash-tools.exec-runtime.js";
import { hashCommandText, maskSecretShapes } from "../../infra/redact-command-text.js";
import { ExecApprovalManager } from "../exec-approval-manager.js";
import { createExecApprovalHandlers } from "./exec-approval.js";

const LINE_KEY = "ek_live_9f31c4a7b2e84d5f8c1a6b3d";
const WEBHOOK_SECRET = "wh_s3cr3t_value_that_must_never_appear_at_all";
const COMMAND = `printf '%s' '${WEBHOOK_SECRET}' | /usr/local/bin/player-one-vault import --key ${LINE_KEY}`;
const SESSION_KEY = "agent:main:main";
const COMMAND_HASH = hashCommandText(COMMAND);

type Entry = { text: string; data?: Record<string, unknown> };

function expectNoSecret(subject: string, label: string): void {
  expect(subject, label).not.toContain(WEBHOOK_SECRET);
  expect(subject, label).not.toContain(LINE_KEY);
}

async function driveApproval(
  decision: "allow-once" | "deny",
  command: string = COMMAND,
): Promise<{
  entries: Entry[];
  broadcasts: Array<{ event: string; payload: Record<string, unknown> }>;
}> {
  const manager = new ExecApprovalManager();
  const entries: Entry[] = [];
  const broadcasts: Array<{ event: string; payload: Record<string, unknown> }> = [];
  const handlers = createExecApprovalHandlers(manager, {
    appendSystemEntry: (async (params: unknown) => {
      entries.push(params as Entry);
      return { ok: true };
    }) as never,
  });

  const context = {
    broadcast: (event: string, payload: Record<string, unknown>) => {
      broadcasts.push({ event, payload });
    },
    hasExecApprovalClients: () => true,
    logGateway: { warn: () => {}, error: () => {} },
  };

  const requested = handlers["exec.approval.request"]({
    params: {
      command,
      host: "gateway",
      sessionKey: SESSION_KEY,
      agentId: "main",
      cwd: "/work",
      twoPhase: true,
      timeoutMs: 5_000,
    },
    respond: () => {},
    context,
    client: { connId: "c1", connect: { client: { id: "test-client" } } },
  } as never) as Promise<void>;

  // The request handler queues its system entry without awaiting it.
  await new Promise((resolve) => setTimeout(resolve, 0));

  const pending = manager.listPending();
  expect(pending).toHaveLength(1);
  const approvalId = pending[0].id;

  await (handlers["exec.approval.resolve"]({
    params: { id: approvalId, decision },
    respond: () => {},
    context,
    client: { connId: "c1", connect: { client: { id: "test-client" } } },
  } as never) as Promise<void>);

  await requested;
  await new Promise((resolve) => setTimeout(resolve, 0));

  return { entries, broadcasts };
}

describe("exec approval messages never carry the raw command (#682)", () => {
  it("keeps the secret out of the approval request entry and names the command by hash", async () => {
    const { entries } = await driveApproval("allow-once");
    const requestedEntry = entries.find((entry) => entry.data?.event === "requested");
    expect(requestedEntry).toBeDefined();

    expectNoSecret(requestedEntry!.text, "requested text");
    expectNoSecret(String(requestedEntry!.data?.command), "requested data.command");
    expect(requestedEntry!.text).toContain("Command approval requested:");
    expect(requestedEntry!.text).toContain(`<redacted ${WEBHOOK_SECRET.length} chars>`);
    expect(requestedEntry!.text).toContain(`[#${COMMAND_HASH}]`);
    // The program and the structure survive, so an operator still sees what
    // kind of thing is being asked for.
    expect(requestedEntry!.text).toContain("printf");
    expect(requestedEntry!.text).toContain("/usr/local/bin/player-one-vault import");
  });

  it("keeps the secret out of the approved entry", async () => {
    const { entries } = await driveApproval("allow-once");
    const resolvedEntry = entries.find((entry) => entry.data?.event === "resolved");
    expect(resolvedEntry).toBeDefined();
    expect(resolvedEntry!.text).toContain("Command approved once:");
    expectNoSecret(resolvedEntry!.text, "approved text");
    expectNoSecret(String(resolvedEntry!.data?.command), "approved data.command");
    expect(resolvedEntry!.text).toContain(`[#${COMMAND_HASH}]`);
  });

  it("keeps the secret out of the denied entry", async () => {
    const { entries } = await driveApproval("deny");
    const resolvedEntry = entries.find((entry) => entry.data?.event === "resolved");
    expect(resolvedEntry!.text).toContain("Command denied:");
    expectNoSecret(resolvedEntry!.text, "denied text");
    expect(resolvedEntry!.text).toContain(`[#${COMMAND_HASH}]`);
  });

  it("keeps the secret out of the payload broadcast to operator clients", async () => {
    const { broadcasts } = await driveApproval("allow-once");
    const requested = broadcasts.find((entry) => entry.event === "exec.approval.requested");
    expect(requested).toBeDefined();
    const request = (requested!.payload as { request: { command: string } }).request;
    expectNoSecret(request.command, "broadcast request.command");
  });

  it("still matches the request to its completion, and still says do not run it again", async () => {
    const { entries } = await driveApproval("allow-once");
    const requestedEntry = entries.find((entry) => entry.data?.event === "requested");

    const followup = buildExecApprovalFollowupPrompt({
      command: COMMAND,
      result: { status: "completed", exitCode: 0, output: `{"ref":"vault:{item-a}"}` },
    });

    expectNoSecret(followup, "followup prompt");
    expect(followup).toContain("An approved command has finished. Do not run it again.");
    // The identity that survives redaction: the same hash on both sides.
    expect(followup).toContain(`[#${COMMAND_HASH}]`);
    expect(requestedEntry!.text).toContain(`[#${COMMAND_HASH}]`);
    // And the vault ref the operator actually wanted to read is still there.
    expect(followup).toContain('"ref":"vault:{item-a}"');
  });

  it("gives the output as its sender prepared it", () => {
    // What a reader may see of it is decided where the follow-up is sent (`bash-tools.exec-host-shared.ts`).
    const output = maskSecretShapes(`{"created":"${LINE_KEY}"}`);
    const followup = buildExecApprovalFollowupPrompt({
      command: COMMAND,
      result: { status: "completed", exitCode: 0, output },
    });
    expect(followup).toContain(`Command output:\n${output}`);
  });

  it("keeps the secret out of the pending approval tool result the model reads", () => {
    const pendingMessage = buildApprovalPendingMessage({
      approvalSlug: "ab12cd34",
      approvalId: "ab12cd34-0000-0000-0000-000000000000",
      command: COMMAND,
      cwd: "/work",
      host: "gateway",
    });
    expectNoSecret(pendingMessage, "pending tool result");
    expect(pendingMessage).toContain(`[#${COMMAND_HASH}]`);
    expect(pendingMessage).toContain("Approval required");
  });
});

describe("an approval card the operator can actually read (2026-09-08 ruling)", () => {
  async function cardText(command: string): Promise<string> {
    const { entries } = await driveApproval("allow-once", command);
    const requested = entries.find((entry) => entry.data?.event === "requested");
    expect(requested, "no requested entry").toBeDefined();
    return requested!.text;
  }

  it("shows a literal that is not a secret, which is what the probe found redacted", async () => {
    // mai probe int-2, abnormality 3: the card read `stat -c '<redacted 5
    // chars>'` and the operator was asked to approve a command they could not
    // read. `%U %G` is a stat format string.
    const command = "stat -c '%U %G' /etc/passwd";
    expect(await cardText(command)).toBe(
      `Command approval requested: stat -c '%U %G' /etc/passwd [#${hashCommandText(command)}]`,
    );
  });

  it("still redacts a quoted token by its shape", async () => {
    const token = "sk-abcdefgh1234ijkl";
    const command = `deploy --to prod '${token}'`;
    const text = await cardText(command);
    expect(text).not.toContain(token);
    expect(text).toBe(
      `Command approval requested: deploy --to prod '<redacted ${token.length} chars>' [#${hashCommandText(command)}]`,
    );
  });

  it("still redacts a credential assignment, quoted or not", async () => {
    expect(await cardText("PASSWORD=hunter2 ./login.sh")).toContain("PASSWORD=*** ./login.sh");
    expect(await cardText("env PASSWORD='hunter2' ./login.sh")).toContain(
      "env PASSWORD='<redacted 7 chars>' ./login.sh",
    );
  });

  it("keeps a URL readable and takes only its token out", async () => {
    const text = await cardText(`curl 'https://api.test/hook?limit=10&token=${LINE_KEY}'`);
    expect(text).not.toContain(LINE_KEY);
    expect(text).toContain("https://api.test/hook?limit=10");
    expect(text).toContain("ek_liv");
  });
});
