/**
 * What the approval card is told about Always allow.
 *
 * On mai on 2026-09-24 an operator answered four cards with Always allow, and
 * the same command asked again each time (#792). The command carried
 * `$(uptime -s)`, which the allowlist cannot read, so an Always allow had
 * nothing to store; the card offered the button anyway, because the gateway
 * judged by the first program alone and an unparsed command has none. The exec
 * host has parsed the whole command and says what the answer would keep, so
 * its word decides.
 */

import { describe, expect, it } from "vitest";
import { ExecApprovalManager } from "../exec-approval-manager.js";
import { createExecApprovalHandlers } from "./exec-approval.js";

type Entry = { text: string; data?: Record<string, unknown> };

async function driveApproval(
  request: Record<string, unknown>,
  decision: "allow-once" | "allow-always" | "deny",
): Promise<Entry[]> {
  const manager = new ExecApprovalManager();
  const entries: Entry[] = [];
  const handlers = createExecApprovalHandlers(manager, {
    appendSystemEntry: (async (params: unknown) => {
      entries.push(params as Entry);
      return { ok: true };
    }) as never,
  });
  const context = {
    broadcast: () => {},
    hasExecApprovalClients: () => true,
    logGateway: { warn: () => {}, error: () => {} },
  };
  const client = { connId: "c1", connect: { client: { id: "test-client" } } };
  const responses: Array<{ ok: boolean; error?: unknown }> = [];

  const requested = handlers["exec.approval.request"]({
    params: {
      command: 'echo "BOOT: $(uptime -s)"; ps -eo pid | head -5',
      host: "gateway",
      sessionKey: "agent:main:main",
      agentId: "main",
      cwd: "/work",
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

  const approvalId = manager.listPending()[0]?.id;
  expect(approvalId).toBeDefined();
  await (handlers["exec.approval.resolve"]({
    params: { id: approvalId, decision },
    respond: () => {},
    context,
    client,
  } as never) as Promise<void>);
  await requested;
  await new Promise((resolve) => setTimeout(resolve, 0));
  return entries;
}

function requestedData(entries: Entry[]) {
  return entries.find((entry) => entry.data?.event === "requested")?.data ?? {};
}

describe("the card's Always allow offer (#792)", () => {
  it("takes the exec host's word that an Always allow would keep nothing", async () => {
    // The mai request: allowlist security, no first program (the command did
    // not parse), and the host's answer that nothing would be kept.
    const entries = await driveApproval({ security: "allowlist", alwaysAllowPersists: false }, "allow-once");

    expect(requestedData(entries).alwaysAllowPersists).toBe(false);
  });

  it("takes the exec host's word that it would", async () => {
    const entries = await driveApproval(
      { security: "allowlist", resolvedPath: "/usr/bin/ps", alwaysAllowPersists: true },
      "allow-once",
    );

    expect(requestedData(entries).alwaysAllowPersists).toBe(true);
  });

  it("falls back to its own rule for a request that does not say", async () => {
    const entries = await driveApproval({ security: "full" }, "allow-once");

    expect(requestedData(entries).alwaysAllowPersists).toBe(false);
  });
});

/**
 * #793. The resolved entry is the first thing the model reads after the
 * operator answers, and "Command approved" did not say which answer it was.
 */
describe("the resolved entry says which answer it was (#793)", () => {
  function resolvedText(entries: Entry[]) {
    return entries.find((entry) => entry.data?.event === "resolved")?.text ?? "";
  }

  it("says an approval was once", async () => {
    const entries = await driveApproval({ security: "allowlist" }, "allow-once");

    expect(resolvedText(entries)).toMatch(/^Command approved once: /);
  });

  it("says an approval was Always allow", async () => {
    const entries = await driveApproval({ security: "allowlist" }, "allow-always");

    expect(resolvedText(entries)).toMatch(/^Command approved with Always allow: /);
  });

  it("keeps a deny as it was", async () => {
    const entries = await driveApproval({ security: "allowlist" }, "deny");

    expect(resolvedText(entries)).toMatch(/^Command denied: /);
  });
});

/**
 * What the card asks (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
 * sections 4 and 5): the exec host names the programs it needs and flags a
 * recursive forced delete, and the gateway puts them on the card's entries,
 * with what the delete would remove read off the rendered command.
 */
describe("the card's question facts", () => {
  function resolvedData(entries: Entry[]) {
    return entries.find((entry) => entry.data?.event === "resolved")?.data ?? {};
  }

  it("carries the programs and the agent's mode to the card", async () => {
    const entries = await driveApproval(
      {
        command: "python3 report.py && rsync -a out/ backup/",
        security: "allowlist",
        programs: ["python3", "rsync"],
        permissionMode: "most-things",
      },
      "allow-always",
    );

    expect(requestedData(entries)).toEqual(
      expect.objectContaining({ programs: ["python3", "rsync"], permissionMode: "most-things" }),
    );
    // And to the answer, which is the entry a reload keeps.
    expect(resolvedData(entries)).toEqual(expect.objectContaining({ programs: ["python3", "rsync"] }));
  });

  it("flags a recursive forced delete and names what it would remove", async () => {
    const entries = await driveApproval(
      {
        command: "cd /work && rm -rf build/ dist/",
        security: "allowlist",
        programs: ["rm"],
        recursiveForceDelete: true,
        alwaysAllowPersists: false,
      },
      "allow-once",
    );

    expect(requestedData(entries)).toEqual(
      expect.objectContaining({
        recursiveForceDelete: true,
        deleteTargets: ["build/", "dist/"],
        alwaysAllowPersists: false,
      }),
    );
  });

  it("adds nothing when the host sent nothing", async () => {
    const entries = await driveApproval({ security: "allowlist" }, "allow-once");
    const data = requestedData(entries);

    expect(data).not.toHaveProperty("programs");
    expect(data).not.toHaveProperty("recursiveForceDelete");
    expect(data).not.toHaveProperty("deleteTargets");
    expect(data).not.toHaveProperty("permissionMode");
  });
});
