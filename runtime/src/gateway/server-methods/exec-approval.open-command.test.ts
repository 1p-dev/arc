/**
 * A take-on card asks with its whole command open (`openCommand`). The field
 * comes from the request alone: the broadcast, the list and the transcript
 * entry the card reads after a reload all carry it when the request said true,
 * and none of them has it otherwise.
 */

import { describe, expect, it } from "vitest";
import { ExecApprovalManager } from "../exec-approval-manager.js";
import { createExecApprovalHandlers } from "./exec-approval.js";

type Entry = { text: string; data?: Record<string, unknown> };
type Published = { request?: Record<string, unknown> };

async function openApproval(request: Record<string, unknown>) {
  const manager = new ExecApprovalManager();
  const entries: Entry[] = [];
  const broadcasts: Published[] = [];
  const handlers = createExecApprovalHandlers(manager, {
    appendSystemEntry: (async (params: unknown) => {
      entries.push(params as Entry);
      return { ok: true };
    }) as never,
  });
  const context = {
    broadcast: (event: string, payload: unknown) => {
      if (event === "exec.approval.requested") {
        broadcasts.push(payload as Published);
      }
    },
    hasExecApprovalClients: () => true,
    logGateway: { warn: () => {}, error: () => {} },
  };
  const client = { connId: "c1", connect: { client: { id: "test-client" } } };
  const responses: Array<{ ok: boolean; error?: unknown }> = [];

  const requested = handlers["exec.approval.request"]({
    params: {
      command: "Reply to Ada's message in the team chat.\nSay the report is ready.",
      host: "gateway",
      sessionKey: "agent:main:main",
      agentId: "main",
      cwd: "/work",
      alwaysAllowPersists: false,
      twoPhase: true,
      timeoutMs: 5_000,
      ...request,
    },
    respond: (ok: boolean, _payload: unknown, error?: unknown) => responses.push({ ok, error }),
    context,
    client,
  } as never) as Promise<void>;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(responses[0]?.error).toBeUndefined();

  const listed: Array<{ approvals: Published[] }> = [];
  await (handlers["exec.approval.list"]({
    params: {},
    respond: (_ok: boolean, payload: unknown) => listed.push(payload as { approvals: Published[] }),
    context,
    client,
  } as never) as Promise<void>);

  const approvalId = manager.listPending()[0]?.id;
  await (handlers["exec.approval.resolve"]({
    params: { id: approvalId, decision: "deny" },
    respond: () => {},
    context,
    client,
  } as never) as Promise<void>);
  await requested;

  return {
    broadcast: broadcasts[0]?.request ?? {},
    listed: listed[0]?.approvals[0]?.request ?? {},
    requestedEntry: entries.find((entry) => entry.data?.event === "requested")?.data ?? {},
  };
}

describe("openCommand on the approval card", () => {
  it("travels from the request to the broadcast, the list and the transcript entry", async () => {
    const { broadcast, listed, requestedEntry } = await openApproval({ openCommand: true });

    expect(broadcast.openCommand).toBe(true);
    expect(listed.openCommand).toBe(true);
    expect(requestedEntry.openCommand).toBe(true);
  });

  it("is absent when the request does not give it", async () => {
    const { broadcast, listed, requestedEntry } = await openApproval({});

    expect(broadcast).not.toHaveProperty("openCommand");
    expect(listed).not.toHaveProperty("openCommand");
    expect(requestedEntry).not.toHaveProperty("openCommand");
  });

  it("is absent when the request says false", async () => {
    const { broadcast, requestedEntry } = await openApproval({ openCommand: false });

    expect(broadcast).not.toHaveProperty("openCommand");
    expect(requestedEntry).not.toHaveProperty("openCommand");
  });

  it("shows a take-on card's text as written, nothing masked and no command reference, and masks a command's", async () => {
    const text = "Mai asks to send this work:\nRun with OPENAI_API_KEY=sk-1234567890abcdef set."; // secret-scan-ok: test fixture
    const open = await openApproval({ openCommand: true, command: text });
    expect(open.broadcast.command).toBe(text);
    expect(open.listed.command).toBe(text);
    expect(open.requestedEntry.command ?? text).toBe(text);

    const plain = await openApproval({ command: text });
    expect(plain.broadcast.command).not.toContain("sk-1234567890abcdef");
    expect(String(plain.broadcast.command)).toMatch(/ \[#[0-9a-f]+\]$/u);
  });
});
