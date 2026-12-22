import { afterEach, describe, expect, it } from "vitest";
import { deliverNodeProcessStreamEvent, resetNodeProcessStreamsForTests } from "../../infra/node-process-streams.js";
import {
  SIDEKICK_PROCESS_OPEN_KEYS_CAP,
  SIDEKICK_PROCESS_STREAM_CAP,
  SIDEKICK_PROCESS_STREAM_EXIT_EVENT,
  SIDEKICK_PROCESS_STREAM_RELAY_CAP,
  SIDEKICK_PROCESS_STREAM_RELAY_VERBS,
  SIDEKICK_PROCESS_STREAM_VERBS,
} from "../../infra/sidekick-process-stream.js";
import {
  computerNameForReason,
  describeSidekickStreamEnd,
  SidekickTransport,
  type SidekickTransportDeps,
  type SidekickTransportNode,
} from "./transport-sidekick.js";

const launch = { command: "npx", args: ["adapter"], env: { KEY: "harness-model-key-ENVVALUE" }, cwd: "/home/sam" };

function deps(
  node: SidekickTransportNode | undefined,
  connected = true,
  relayPath = "/home/sam/.cache/sidekick-relay-0123/s",
) {
  const invoked: string[] = [];
  const value: SidekickTransportDeps = {
    node: () => node,
    connected: () => connected,
    renewMs: 60_000,
    invoke: async ({ command, params }) => {
      invoked.push(command);
      const streamId = (params as { streamId: string }).streamId;
      if (command === "process.stream.kill") {
        // As the companion does: the process ends, and its exit follows.
        void deliverNodeProcessStreamEvent("n", SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
          streamId,
          seq: 1,
          exitCode: null,
          reason: "killed",
        });
      }
      const relay = command === "process.stream.open" && (params as { relay?: unknown }).relay !== undefined;
      const openKeys =
        command === "process.stream.open"
          ? ((params as { keys?: Array<{ name: string }> }).keys ?? undefined)
          : undefined;
      return {
        ok: true,
        payload: {
          streamId,
          pid: 1,
          ended: true,
          offset: 0,
          ...(relay ? { relayPath } : {}),
          ...(openKeys && openKeys.length > 0
            ? {
                keyPaths: Object.fromEntries(openKeys.map((k) => [k.name, `/var/lib/sidekick/keys/t/${k.name}`])),
              }
            : {}),
        },
      };
    },
  };
  return { value, invoked };
}

const fullAccess: SidekickTransportNode = {
  displayName: "Sam's Mac",
  caps: ["sidekick.mode:full-access", SIDEKICK_PROCESS_STREAM_CAP],
  commands: ["shell.run", ...SIDEKICK_PROCESS_STREAM_VERBS],
};

afterEach(() => {
  resetNodeProcessStreamsForTests();
});

describe("SidekickTransport", () => {
  it("refuses plainly, before sending anything, a computer that is not connected", async () => {
    const { value, invoked } = deps(fullAccess, false);
    await expect(new SidekickTransport("n", value).open(launch)).rejects.toMatchObject({ code: "NOT_CONNECTED" });
    const missing = deps(undefined);
    await expect(new SidekickTransport("n", missing.value).open(launch)).rejects.toMatchObject({
      code: "NOT_CONNECTED",
    });
    expect([...invoked, ...missing.invoked]).toEqual([]);
  });

  it("refuses a Sidekick older than process streams, by its cap and its commands", async () => {
    for (const node of [
      { ...fullAccess, caps: ["sidekick.mode:full-access"] },
      { ...fullAccess, commands: ["shell.run", "shell.close"] },
    ]) {
      const { value, invoked } = deps(node);
      const refused = new SidekickTransport("n", value).open(launch);
      await expect(refused).rejects.toMatchObject({ code: "NO_PROCESS_STREAMS" });
      await expect(refused).rejects.toThrow(/Sam's Mac is too old/);
      expect(invoked).toEqual([]);
    }
  });

  it("refuses a computer that is not in Full access, Change things with every box ticked included", async () => {
    for (const mode of ["off", "observe", "control"]) {
      const caps = [`sidekick.mode:${mode}`, "sidekick.tool:shell", "sidekick.tool:files", SIDEKICK_PROCESS_STREAM_CAP];
      const { value, invoked } = deps({ ...fullAccess, caps });
      await expect(new SidekickTransport("n", value).open(launch)).rejects.toMatchObject({ code: "NOT_FULL_ACCESS" });
      expect(invoked).toEqual([]);
    }
  });

  it("refuses, before sending anything, a computer the node command policy keeps a stream verb from", async () => {
    const { value, invoked } = deps(fullAccess);
    value.allowed = (_node, command) =>
      command === "process.stream.key.put" ? { ok: false, reason: "command not allowlisted" } : { ok: true };
    const refused = new SidekickTransport("n", value).open(launch);
    await expect(refused).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(invoked).toEqual([]);
  });

  it("opens a process stream on a computer in Full access that carries them", async () => {
    const { value, invoked } = deps(fullAccess);
    const opened = await new SidekickTransport("n", value).open(launch);
    expect(invoked).toEqual(["process.stream.open"]);
    expect(opened.stdin).toBeInstanceOf(WritableStream);
    expect(opened.stdout).toBeInstanceOf(ReadableStream);
    await opened.stop();
    expect(invoked.at(-1)).toBe("process.stream.kill");
  });

  // Lane L: a bridged harness's Arc MCP rides the stream's relay socket, which an older Sidekick does not make.
  const relayLaunch = {
    ...launch,
    relay: {
      env: "PLAYER_ONE_MCP_RELAY",
      greeting: new Uint8Array(),
      sameSession: false,
      serve: () => ({ onData: () => {}, onClosed: () => {} }),
    },
  };
  const withRelay: SidekickTransportNode = {
    ...fullAccess,
    caps: [...(fullAccess.caps ?? []), SIDEKICK_PROCESS_STREAM_RELAY_CAP],
    commands: [...(fullAccess.commands ?? []), ...SIDEKICK_PROCESS_STREAM_RELAY_VERBS],
  };

  it("refuses a relay, before sending anything, to a Sidekick that does not carry one, by its cap and its commands", async () => {
    for (const node of [
      fullAccess,
      { ...withRelay, caps: fullAccess.caps },
      { ...withRelay, commands: fullAccess.commands },
    ]) {
      const { value, invoked } = deps(node);
      const refused = new SidekickTransport("n", value).open(relayLaunch);
      await expect(refused).rejects.toMatchObject({ code: "NO_RELAY" });
      await expect(refused).rejects.toThrow(/Update Sidekick there/);
      expect(invoked).toEqual([]);
    }
  });

  it("refuses a relay the node command policy keeps a relay verb from", async () => {
    const { value, invoked } = deps(withRelay);
    value.allowed = (_node, command) =>
      command === "process.stream.relay.write" ? { ok: false, reason: "command denied" } : { ok: true };
    await expect(new SidekickTransport("n", value).open(relayLaunch)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(invoked).toEqual([]);
    // Without a relay asked for, the relay verbs are not asked about.
    const opened = await new SidekickTransport("n", value).open(launch);
    await opened.stop();
  });

  it("opens a stream with its relay on a Sidekick that carries one, and answers the socket's path there", async () => {
    const { value, invoked } = deps(withRelay);
    const opened = await new SidekickTransport("n", value).open(relayLaunch);
    expect(invoked).toEqual(["process.stream.open"]);
    expect(opened.relayPath).toBe("/home/sam/.cache/sidekick-relay-0123/s");
    await opened.stop();
  });

  it("accepts a named pipe relay on a Windows node, and refuses a POSIX path there (and vice versa)", async () => {
    const pipe = "\\\\.\\pipe\\sidekick-relay-0123456789abcdef0123456789abcdef";
    const winNode: SidekickTransportNode = { ...withRelay, platform: "win32" };
    const okWin = deps(winNode, true, pipe);
    const opened = await new SidekickTransport("n", okWin.value).open(relayLaunch);
    expect(opened.relayPath).toBe(pipe);
    await opened.stop();

    const badWin = deps(winNode, true, "/tmp/sidekick-relay/s");
    await expect(new SidekickTransport("n", badWin.value).open(relayLaunch)).rejects.toMatchObject({
      code: "SIDEKICK_STREAM_RELAY_FAILED",
    });

    const badPosix = deps({ ...withRelay, platform: "linux" }, true, pipe);
    await expect(new SidekickTransport("n", badPosix.value).open(relayLaunch)).rejects.toMatchObject({
      code: "SIDEKICK_STREAM_RELAY_FAILED",
    });
  });

  it("refuses launch.keys before sending anything when the node lacks sidekick.process:open-keys, and zeroes buffers", async () => {
    const { value, invoked } = deps(fullAccess);
    const buf = Buffer.from("secret-no-open-keys", "utf8");
    await expect(
      new SidekickTransport("n", value).open({
        ...launch,
        keys: [{ name: "aaaa1111bbbb.p1_key_file_gh", env: "P1_KEY_FILE_GH", data: buf }],
      }),
    ).rejects.toMatchObject({ code: "NO_OPEN_KEYS" });
    expect(invoked).toEqual([]);
    expect(buf.every((byte) => byte === 0)).toBe(true);
  });

  it("opens with launch.keys when sidekick.process:open-keys is advertised, returns openKeyPaths, and zeroes buffers", async () => {
    const withOpenKeys: SidekickTransportNode = {
      ...fullAccess,
      caps: [...(fullAccess.caps ?? []), SIDEKICK_PROCESS_OPEN_KEYS_CAP],
    };
    const { value, invoked } = deps(withOpenKeys);
    const buf = Buffer.from("secret-open-keys-ok", "utf8");
    const opened = await new SidekickTransport("n", value).open({
      ...launch,
      keys: [{ name: "aaaa1111bbbb.p1_key_file_gh", env: "P1_KEY_FILE_GH", data: buf }],
    });
    expect(invoked).toEqual(["process.stream.open"]);
    expect(opened.openKeyPaths).toEqual({
      "aaaa1111bbbb.p1_key_file_gh": "/var/lib/sidekick/keys/t/aaaa1111bbbb.p1_key_file_gh",
    });
    expect(buf.every((byte) => byte === 0)).toBe(true);
    await opened.stop();
  });
});

describe("why a harness's process stream ended", () => {
  it("names the computer by its display name for a lost link or Sidekick's own end, never an id", async () => {
    for (const [reason, said] of [
      ["lease-expired", "Sidekick on Sam's Mac ended it: its lease expired (the gateway stopped renewing it)"],
      ["access-withdrawn", "Sidekick on Sam's Mac ended it: Full access was withdrawn"],
      ["disowned", "Sidekick on Sam's Mac ended it (disowned)"],
      ["stopped", "Sidekick on Sam's Mac ended it (stopped)"],
    ] as const) {
      const { value } = deps(fullAccess);
      const opened = await new SidekickTransport("node-7f3a", value).open(launch);
      const streamId = opened.stream.streamId;
      await deliverNodeProcessStreamEvent("node-7f3a", SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
        streamId,
        seq: 1,
        exitCode: null,
        reason,
      });
      expect(await opened.exited).toBeNull();
      const text = opened.describeEnd?.();
      expect(text).toBe(said);
      expect(text).not.toContain("node-7f3a");
      expect(text).not.toContain(streamId);
    }
  });

  it("adds nothing to an exit with a code, or to a stop this gateway asked for", async () => {
    const { value } = deps(fullAccess);
    const exited = await new SidekickTransport("n", value).open(launch);
    await deliverNodeProcessStreamEvent("n", SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
      streamId: exited.stream.streamId,
      seq: 1,
      exitCode: 1,
      reason: "exited",
    });
    expect(await exited.exited).toBe(1);
    expect(exited.describeEnd?.()).toBeUndefined();

    const stopped = await new SidekickTransport("n", deps(fullAccess).value).open(launch);
    await stopped.stop();
    expect(stopped.describeEnd?.()).toBeUndefined();
  });

  it("calls a lost or broken stream a lost link, and leaves an unnamed end to the exit code", () => {
    expect(describeSidekickStreamEnd("lost", "Sam's Mac")).toBe("the link to Sidekick on Sam's Mac was lost");
    expect(describeSidekickStreamEnd("stream-unknown", "Sam's Mac")).toBe("the link to Sidekick on Sam's Mac was lost");
    expect(describeSidekickStreamEnd("broken", "Sam's Mac")).toBe(
      "the process stream from Sidekick on Sam's Mac broke",
    );
    for (const reason of [undefined, "exited", "killed", "refused", "unknown", "something-new"]) {
      expect(describeSidekickStreamEnd(reason, "Sam's Mac")).toBeUndefined();
    }
  });

  it("falls back to 'the computer' for a node with no display name", async () => {
    const { value } = deps({ ...fullAccess, displayName: "  " });
    const opened = await new SidekickTransport("n", value).open(launch);
    await deliverNodeProcessStreamEvent("n", SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
      streamId: opened.stream.streamId,
      seq: 1,
      exitCode: null,
      reason: "lease-expired",
    });
    await opened.exited;
    expect(opened.describeEnd?.()).toBe(
      "Sidekick on the computer ended it: its lease expired (the gateway stopped renewing it)",
    );
  });

  it("names a computer whose display name holds a line break on one line", async () => {
    const { value } = deps({ ...fullAccess, displayName: "Sam's\nMac" });
    const opened = await new SidekickTransport("n", value).open(launch);
    await deliverNodeProcessStreamEvent("n", SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
      streamId: opened.stream.streamId,
      seq: 1,
      exitCode: null,
      reason: "access-withdrawn",
    });
    await opened.exited;
    expect(opened.describeEnd?.()).toBe("Sidekick on Sam's Mac ended it: Full access was withdrawn");
  });
});

describe("the computer's name in an end reason", () => {
  it("is one line, at most 80 characters, and 'the computer' when empty", () => {
    expect(computerNameForReason("Sam's\n  Mac\tmini")).toBe("Sam's Mac mini");
    expect(computerNameForReason("   ")).toBe("the computer");
    const long = computerNameForReason("x".repeat(200));
    expect(long).toHaveLength(80);
    expect(long.endsWith("…")).toBe(true);
  });
});
