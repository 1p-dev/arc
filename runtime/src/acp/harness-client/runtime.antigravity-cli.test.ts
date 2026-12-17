import { afterEach, describe, expect, it } from "vitest";
import { ANTIGRAVITY_HARNESS } from "../../canon/harnesses/index.js";
import { NodeProcessStreamError } from "../../infra/node-process-stream-call.js";
import { SIDEKICK_STREAM_SPAWN_FAILED } from "../../infra/sidekick-process-stream.js";
import type { AcpRuntimeComputer } from "../runtime/types.js";
import { COMPUTER_CLI_SHELL, resetComputerCliForTests } from "./computer-cli.js";
import { ArcHarnessRuntime } from "./runtime.js";
import type { AcpLaunch, AcpTransport } from "./transport.js";

/**
 * T-4f7c2a9e0b13 (26 Nov 2026): Antigravity CLI's session starts agy on the paired computer by the
 * absolute path Arc found there, never by a name Sidekick's PATH may not hold; a path that stops starting is looked
 * for once more.
 */

const COMPUTER: AcpRuntimeComputer = { name: "sams-server", nodeId: "node-1", reach: "computer" };
const HOME = "/home/sam/.player-one/agents/agy";

type Step = { answer: string; code?: number } | Error;

/** Sidekick on the computer: answers the agent's folder, each look for agy by the next of `looks`, and agy by `agy`. */
function computer(looks: Step[], agy: (launch: AcpLaunch) => Step) {
  const launches: AcpLaunch[] = [];
  const transport: AcpTransport = {
    open: async (launch) => {
      launches.push(launch);
      const step =
        launch.command === "node"
          ? { answer: HOME }
          : launch.command === COMPUTER_CLI_SHELL
            ? (looks.shift() ?? new Error("no more looks in this test"))
            : agy(launch);
      if (step instanceof Error) {
        throw step;
      }
      return {
        stdin: new WritableStream<Uint8Array>(),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(step.answer));
            controller.close();
          },
        }),
        stop: async () => {},
        exited: Promise.resolve(step.code ?? 0),
      };
    },
  };
  return { transport, launches };
}

/** Sidekick on Windows: where node is, the agent's folder, and agy.exe where Google's installer puts it; agy stops. */
function windowsComputer() {
  const launches: AcpLaunch[] = [];
  const answerTo = (launch: AcpLaunch) =>
    launch.command.endsWith("where.exe")
      ? "C:\\Program Files\\nodejs\\node.exe\r\n"
      : launch.args.some((arg) => arg.includes("%LOCALAPPDATA%"))
        ? "C:\\Users\\sam\\AppData\\Local\\agy\\bin\\agy.exe"
        : launch.command.endsWith("node.exe")
          ? "C:\\Users\\sam\\.player-one\\agents\\agy"
          : undefined;
  const transport: AcpTransport = {
    open: async (launch) => {
      launches.push(launch);
      const answer = answerTo(launch);
      if (answer === undefined) {
        throw new Error("stop here");
      }
      return {
        stdin: new WritableStream<Uint8Array>(),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(answer));
            controller.close();
          },
        }),
        stop: async () => {},
        exited: Promise.resolve(0),
      };
    },
  };
  return { transport, launches };
}

function runtimeOn(transport: AcpTransport, reporting = false, platform = "linux") {
  return new ArcHarnessRuntime({
    definitionOf: (agent) => (agent === "antigravity" ? ANTIGRAVITY_HARNESS : undefined),
    // The harness's Reporting setting, off unless the operator turned it on (`gateway/harness-pool/reporting.ts`).
    reporting: () => ({ reporting, connectors: false }),
    computer: {
      transport: () => transport,
      facts: () => ({
        connected: true,
        platform,
        displayName: COMPUTER.name,
        relay: true,
        // A Windows computer's bridged harness needs a recent relay build.
        ...(platform === "windows" ? { sidekickVersion: "9.9.9" } : {}),
      }),
      publicEndpoints: () => undefined,
    },
  });
}

const spawnFailed = () =>
  new NodeProcessStreamError(SIDEKICK_STREAM_SPAWN_FAILED, "the process did not start: No such file or directory");

afterEach(() => {
  resetComputerCliForTests();
});

describe("Antigravity CLI started on the computer by the path Arc found", () => {
  it("starts its adapter by the absolute path, and a second session reuses the path without looking again", async () => {
    const { transport, launches } = computer([{ answer: "/home/sam/.local/bin/agy" }], () => new Error("stop here"));
    const runtime = runtimeOn(transport);
    for (const sessionKey of ["agent:agy:acp:1", "agent:agy:acp:2"]) {
      const handle = await runtime.ensureSession({
        sessionKey,
        agent: "antigravity",
        mode: "persistent",
        computer: COMPUTER,
      });
      await expect(runtime.open(handle)).rejects.toThrow();
    }
    const agy = launches.filter((launch) => launch.command !== "node" && launch.command !== COMPUTER_CLI_SHELL);
    expect(agy.map((launch) => [launch.command, ...launch.args])).toEqual([
      ["/home/sam/.local/bin/agy", "acp", "--disable-telemetry"],
      ["/home/sam/.local/bin/agy", "acp", "--disable-telemetry"],
    ]);
    expect(launches.filter((launch) => launch.command === COMPUTER_CLI_SHELL)).toHaveLength(1);
  });

  it("turns its reports to Google off with its own flag unless the operator turned Reporting on", async () => {
    const started = async (reporting: boolean) => {
      const { transport, launches } = computer([{ answer: "/home/sam/.local/bin/agy" }], () => new Error("stop here"));
      const runtime = runtimeOn(transport, reporting);
      const handle = await runtime.ensureSession({
        sessionKey: `agent:agy:acp:${reporting}`,
        agent: "antigravity",
        mode: "persistent",
        computer: COMPUTER,
      });
      await expect(runtime.open(handle)).rejects.toThrow(/stop here/u);
      resetComputerCliForTests();
      return launches
        .filter((launch) => launch.command !== "node" && launch.command !== COMPUTER_CLI_SHELL)
        .map((launch) => [launch.command, ...launch.args]);
    };
    expect(await started(false)).toEqual([["/home/sam/.local/bin/agy", "acp", "--disable-telemetry"]]);
    expect(await started(true)).toEqual([["/home/sam/.local/bin/agy", "acp"]]);
  });

  it("does the same on a Windows computer, after agy.exe's own arguments", async () => {
    const started = async (reporting: boolean) => {
      const { transport, launches } = windowsComputer();
      const runtime = runtimeOn(transport, reporting, "windows");
      const handle = await runtime.ensureSession({
        sessionKey: `agent:agy:acp:win-${reporting}`,
        agent: "antigravity",
        mode: "persistent",
        computer: COMPUTER,
      });
      await expect(runtime.open(handle)).rejects.toThrow(/stop here/u);
      resetComputerCliForTests();
      return launches.filter((launch) => launch.command.endsWith("agy.exe")).map((launch) => launch.args);
    };
    expect(await started(false)).toEqual([["acp", "--disable-telemetry"]]);
    expect(await started(true)).toEqual([["acp"]]);
  });

  it("starts agy acp with its own updater off, on a Windows computer and on Linux", async () => {
    // agy's updater moves it off the pinned version and, on Windows, opened a console window of its own (16 Dec 2026).
    const win = windowsComputer();
    const onWindows = runtimeOn(win.transport, false, "windows");
    await expect(
      onWindows.open(
        await onWindows.ensureSession({
          sessionKey: "agent:agy:acp:w",
          agent: "antigravity",
          mode: "persistent",
          computer: COMPUTER,
        }),
      ),
    ).rejects.toThrow(/stop here/u);
    resetComputerCliForTests();
    const linux = computer([{ answer: "/home/sam/.local/bin/agy" }], () => new Error("stop here"));
    const onLinux = runtimeOn(linux.transport);
    await expect(
      onLinux.open(
        await onLinux.ensureSession({
          sessionKey: "agent:agy:acp:l",
          agent: "antigravity",
          mode: "persistent",
          computer: COMPUTER,
        }),
      ),
    ).rejects.toThrow(/stop here/u);
    const agyWin = win.launches.filter((launch) => launch.command.endsWith("agy.exe"));
    const agyLinux = linux.launches.filter((launch) => launch.command === "/home/sam/.local/bin/agy");
    expect(agyWin).toHaveLength(1);
    expect(agyLinux).toHaveLength(1);
    expect(agyWin[0]?.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(agyLinux[0]?.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
  });

  it("looks again once when the path no longer starts, and starts it by the new path", async () => {
    const { transport, launches } = computer(
      [{ answer: "/home/sam/.local/bin/agy" }, { answer: "/opt/agy/agy" }],
      (launch) => (launch.command === "/home/sam/.local/bin/agy" ? spawnFailed() : new Error("stop here")),
    );
    const runtime = runtimeOn(transport);
    const handle = await runtime.ensureSession({
      sessionKey: "agent:agy:acp:1",
      agent: "antigravity",
      mode: "persistent",
      computer: COMPUTER,
    });
    await expect(runtime.open(handle)).rejects.toThrow(/stop here/u);
    expect(launches.filter((launch) => launch.command !== "node").map((launch) => launch.command)).toEqual([
      COMPUTER_CLI_SHELL,
      "/home/sam/.local/bin/agy",
      COMPUTER_CLI_SHELL,
      "/opt/agy/agy",
    ]);
  });

  it("refuses with what to do when agy is not installed there, and starts nothing", async () => {
    // The look's exit 3 is "found in neither place".
    const { transport, launches } = computer([{ answer: "", code: 3 }], () => new Error("must not start"));
    const runtime = runtimeOn(transport);
    const handle = await runtime.ensureSession({
      sessionKey: "agent:agy:acp:1",
      agent: "antigravity",
      mode: "persistent",
      computer: COMPUTER,
    });
    await expect(runtime.open(handle)).rejects.toThrow(
      "Antigravity CLI is not installed for the account Sidekick runs as on sams-server (looked in ~/.local/bin and the login PATH); the antigravity-setup skill installs it.",
    );
    expect(launches.filter((launch) => launch.command !== "node" && launch.command !== COMPUTER_CLI_SHELL)).toEqual([]);
  });
});
