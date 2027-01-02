import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { MsgContext } from "../templating.js";

/**
 * A `!` command exec holds for a confirmation: the reply says it did not run
 * and what it would reach, and its sender runs it with `! confirm`. Exec is
 * doubled; as the real one does, each tool takes only the token it gave.
 */

const exec = vi.hoisted(() => ({
  tools: 0,
  calls: [] as Array<Record<string, unknown>>,
  answer: "confirm",
  localLookupNote: undefined as string | undefined,
  targets: [{ operand: "build", path: "/work/build", exists: true, inWorkspace: true }] as Array<
    Record<string, unknown>
  >,
}));

vi.mock("../../agents/bash-tools.js", () => ({
  createExecTool: () => {
    const issued = `confirm-${++exec.tools}`;
    return {
      execute: async (_id: string, args: Record<string, unknown>) => {
        exec.calls.push(args);
        if (exec.answer === "approval") {
          return {
            content: [{ type: "text", text: "Waiting for approval." }],
            details: { status: "approval-pending" },
          };
        }
        if (args.confirm === issued) {
          return { content: [], details: { status: "completed", exitCode: 0, durationMs: 1, aggregated: "gone" } };
        }
        return {
          content: [{ type: "text", text: "raw facts" }],
          details: {
            status: "confirm-required",
            classLabel: "recursive forced delete",
            ...(exec.localLookupNote ? { localLookupNote: exec.localLookupNote } : {}),
            targets: exec.targets,
            unresolved: [],
            confirm: { token: issued, expiresAtMs: Date.now() + 120_000, expiresInSeconds: 120, how: "" },
          },
        };
      },
    };
  },
}));

const { handleBashChatCommand, resetBashChatCommandForTests } = await import("./bash-command.js");

const CHAT = "agent:main:main";

async function send(body: string, from: { senderId?: string; sessionKey?: string; isGroup?: boolean } = {}) {
  const reply = await handleBashChatCommand({
    ctx: { CommandBody: body, SenderId: from.senderId ?? "owner" } as MsgContext,
    cfg: { commands: { bash: true } } as PlayerOneConfig,
    agentId: "main",
    sessionKey: from.sessionKey ?? CHAT,
    isGroup: from.isGroup ?? false,
    elevated: { enabled: true, allowed: true, failures: [] },
  });
  return reply.text ?? "";
}

beforeEach(() => {
  resetBashChatCommandForTests();
  exec.tools = 0;
  exec.calls = [];
  exec.answer = "confirm";
  exec.localLookupNote = undefined;
  exec.targets = [{ operand: "build", path: "/work/build", exists: true, inWorkspace: true }];
});

describe("a chat shell command that needs a confirmation", () => {
  it("says it did not run and what it would reach, with no exit code", async () => {
    const reply = await send("! rm -rf build");
    expect(reply).toContain("bash did not run: rm -rf build");
    expect(reply).toContain("/work/build");
    expect(reply).toContain("! confirm");
    expect(reply).not.toContain("Exit:");
  });

  it("runs the same command once its sender confirms, and only once", async () => {
    await send("! rm -rf build");
    const reply = await send("! confirm");
    expect(reply).toContain("Exit: 0");
    expect(reply).toContain("gone");
    expect(exec.calls[1]).toMatchObject({ command: "rm -rf build", confirm: "confirm-1" });
    expect(await send("! confirm")).toContain("No command of yours is waiting");
    expect(exec.calls).toHaveLength(2);
  });

  it("is not confirmed by another person or from another chat, and still waits for its sender", async () => {
    await send("! rm -rf build", { isGroup: true });
    expect(await send("! confirm", { senderId: "someone", isGroup: true })).toContain("No command of yours");
    expect(await send("! confirm", { sessionKey: "agent:main:other" })).toContain("No command of yours");
    expect(exec.calls).toHaveLength(1);
    expect(await send("! confirm", { isGroup: true })).toContain("Exit: 0");
  });

  it("is dropped by the next command, and by its token running out", async () => {
    await send("! rm -rf build");
    await send("! rm -rf dist");
    expect(await send("! confirm")).toContain("Exit: 0");
    expect(exec.calls.at(-1)).toMatchObject({ command: "rm -rf dist" });

    await send("! rm -rf build");
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000);
    try {
      expect(await send("! confirm")).toContain("No command of yours");
    } finally {
      later.mockRestore();
    }
  });

  it("shows no exit code for a command that waits for an approval", async () => {
    exec.answer = "approval";
    const reply = await send("! make deploy");
    expect(reply).toContain("bash has not run: make deploy");
    expect(reply).toContain("Waiting for approval.");
    expect(reply).not.toContain("Exit:");
  });

  it("shows the local-lookup notice and avoids (not there) when a remote target was not found locally", async () => {
    exec.localLookupNote =
      "Part of this command may run on another machine or in a container, and what is said about folders below was looked up on Arc's own machine only.";
    exec.targets = [
      {
        operand: "/srv/app/build",
        path: "/srv/app/build",
        localLookup: "not found on Arc's own machine; may exist where the command runs",
        inWorkspace: false,
      },
    ];
    const remoteReply = await send("! ssh deploy@remote-box rm -rf /srv/app/build");
    expect(remoteReply).toContain(exec.localLookupNote);
    expect(remoteReply).toContain(
      "- /srv/app/build (not found on Arc's own machine; may exist where the command runs)",
    );
    expect(remoteReply).not.toContain("(not there)");

    exec.localLookupNote = undefined;
    exec.targets = [{ operand: "missing", path: "/work/missing", exists: false, inWorkspace: true }];
    const localReply = await send("! rm -rf missing");
    expect(localReply).toContain("- /work/missing (not there)");
    expect(localReply).not.toContain("another machine");
  });
});
